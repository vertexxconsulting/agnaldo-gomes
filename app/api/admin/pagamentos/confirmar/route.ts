import { NextResponse } from 'next/server';
import { requireModulePermission } from '@/lib/api-auth';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { creditarPontosAtendimento } from '@/lib/fidelidade-server';

/**
 * Confirmação/contabilização de pagamento pela gestão (auditoria fase 4).
 *
 * Auth: módulo 'pagamentos' write. É módulo sensível no helper, então
 * secretária só confirma com Edição explícita na grade (sem grade, nega);
 * profissional/auxiliar nunca. ADMIN/studio_admin confirmam.
 *
 * Trava de estado/idempotência: só confirma agendamento já concluído
 * (pré-fechado) e ainda não confirmado, com UPDATE condicional
 * (status=COMPLETED e financial_status <> CONFIRMED) — em corrida, um
 * pedido vence e o outro recebe já-confirmado. Reconfirmar retorna
 * { success: true, alreadyConfirmed: true } SEM tocar valor/método,
 * SEM zerar comanda de novo e sem duplicar caixa/comissão no front
 * (quem chama deve respeitar alreadyConfirmed; o front atual só chama
 * para pré-fechados pendentes).
 *
 * Valor/método conferidos contra a comanda gravada: o modal da gestão
 * permite ajustar valor final e método (diferença de caixa, desconto,
 * cortesia/pacote), então não é igualdade cega. Limites no servidor:
 * método em lista fechada; valor finito >= 0 e, quando a comanda tem
 * valor esperado > 0, no máximo 2x o esperado + R$ 100 (acréscimo
 * legítimo passa, valor arbitrário absurdo não). Desconto até zero é
 * permitido (cortesia/pacote), mas a divergência fica registrada no
 * _meta (valor_esperado/valor_confirmado/divergencia_valor) com o
 * confirmed_by da sessão, não do body.
 *
 * Comanda unificada: só zera secundários registrados na comanda do
 * próprio agendamento principal (meta.comanda_unificada.
 * agendamentos_unificados_ids); ids do body fora dessa lista são
 * ignorados, e secundário já confirmado nunca é zerado de novo.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const METODOS_ACEITOS = new Set([
  'DINHEIRO', 'PIX', 'CARTAO_CREDITO', 'CARTAO_DEBITO', 'CREDITO', 'DEBITO',
  'CARTAO', 'PACOTE', 'BOLETO', 'TRANSFERENCIA', 'OUTRO', 'UNIFICADO',
]);

function metaDe(subServices: unknown): Record<string, any> {
  const subs = Array.isArray(subServices) ? subServices : [];
  return subs.find((s: any) => s && s._meta) || { _meta: true };
}

function subsComMeta(subServices: unknown, meta: Record<string, any>): any[] {
  const subs = Array.isArray(subServices) ? subServices : [];
  return [...subs.filter((s: any) => !s || !s._meta), meta];
}

function jaConfirmado(row: any): boolean {
  return row?.financial_status === 'CONFIRMED' || metaDe(row?.sub_services).financial_status === 'CONFIRMED';
}

/** Valor esperado pela comanda gravada (procedimentos + produtos), ou total_amount. */
function valorEsperado(row: any): number | null {
  const meta = metaDe(row?.sub_services);
  const comanda = meta.comanda_unificada;
  if (comanda && typeof comanda === 'object') {
    const procs = Array.isArray(comanda.procedimentos) ? comanda.procedimentos : [];
    const totalProcs = procs.reduce((acc: number, p: any) => {
      const v = p?.valor_final != null ? Number(p.valor_final) : Number(p?.preco_tabela || 0) - Number(p?.desconto_valor || 0);
      return acc + (Number.isFinite(v) ? Math.max(0, v) : 0);
    }, 0);
    const prods = Array.isArray(comanda.produtos_venda) && comanda.produtos_venda.length > 0
      ? comanda.produtos_venda
      : (Array.isArray(comanda.produtos_comprados) ? comanda.produtos_comprados : []);
    const totalProds = prods.reduce((acc: number, pr: any) => {
      const v = Number(pr?.preco_unitario ?? pr?.preco ?? 0) * Number(pr?.quantidade ?? pr?.qty ?? 1);
      return acc + (Number.isFinite(v) ? Math.max(0, v) : 0);
    }, 0);
    const total = Number((totalProcs + totalProds).toFixed(2));
    if (total > 0) return total;
  }
  const totalAmount = row?.total_amount != null ? Number(row.total_amount) : NaN;
  return Number.isFinite(totalAmount) && totalAmount > 0 ? totalAmount : null;
}

export async function POST(req: Request) {
  const auth = await requireModulePermission('pagamentos', 'write');
  if (auth.error) return auth.error;

  try {
    const body = await req.json().catch(() => ({}));
    const { id, paymentMethod, totalAmount, agendamentosUnificadosIds } = body ?? {};

    if (typeof id !== 'string' || !UUID_RE.test(id)) {
      return NextResponse.json({ error: 'ID do agendamento é obrigatório.' }, { status: 400 });
    }

    const supabase = await getSupabaseServiceClient();
    const { data: current, error: fetchErr } = await supabase
      .from('salon_appointments')
      .select('id, customer_id, status, financial_status, sub_services, payment_method, total_amount, confirmed_at, confirmed_by')
      .eq('id', id)
      .maybeSingle();

    if (fetchErr) {
      console.error('[api/admin/pagamentos/confirmar] Erro ao buscar:', fetchErr.message);
      return NextResponse.json({ error: 'Erro ao buscar o agendamento.' }, { status: 500 });
    }
    if (!current) {
      return NextResponse.json({ error: 'Agendamento não encontrado' }, { status: 404 });
    }

    const metaAtual = metaDe(current.sub_services);

    // Já confirmado: idempotente. Só cura a coluna se a confirmação
    // antiga ficou só no _meta; valor/método/comanda não são tocados.
    if (jaConfirmado(current)) {
      if (current.financial_status !== 'CONFIRMED') {
        await supabase
          .from('salon_appointments')
          .update({
            financial_status: 'CONFIRMED',
            confirmed_at: metaAtual.confirmed_at || current.confirmed_at || new Date().toISOString(),
            confirmed_by: metaAtual.confirmed_by || current.confirmed_by || auth.user?.email || 'Gestão do Salão',
          })
          .eq('id', id)
          .or('financial_status.is.null,financial_status.neq.CONFIRMED');
      }
      // Fidelidade (fase 6): reconfirmar tenta creditar de novo — a
      // idempotência (índice único/marcador) impede crédito em dobro e
      // cura uma falha de crédito da confirmação original.
      const fidelidade = await creditarPontosAtendimento(supabase, {
        appointmentId: id,
        customerId: current.customer_id,
        valorPago: Number(current.total_amount || 0),
        createdBy: auth.user?.email || undefined,
      });
      return NextResponse.json({
        success: true,
        alreadyConfirmed: true,
        id,
        financial_status: 'CONFIRMED',
        confirmed_at: metaAtual.confirmed_at || current.confirmed_at || null,
        confirmed_by: metaAtual.confirmed_by || current.confirmed_by || null,
        fidelidade,
      });
    }

    if (current.status !== 'COMPLETED') {
      return NextResponse.json(
        { error: 'Agendamento ainda não foi concluído/pré-fechado; não há pagamento para confirmar.' },
        { status: 409 }
      );
    }

    // Método: lista fechada; sem body, vale o gravado no pré-fechamento.
    const metodo = String(paymentMethod || current.payment_method || 'DINHEIRO').trim().toUpperCase();
    if (!METODOS_ACEITOS.has(metodo)) {
      return NextResponse.json({ error: 'Forma de pagamento inválida.' }, { status: 400 });
    }

    // Valor: body conferido contra a comanda (limites no cabeçalho).
    const esperado = valorEsperado(current);
    const valorBruto = totalAmount != null ? Number(totalAmount) : (current.total_amount != null ? Number(current.total_amount) : esperado);
    if (valorBruto == null || !Number.isFinite(valorBruto) || valorBruto < 0) {
      return NextResponse.json({ error: 'Valor de confirmação inválido.' }, { status: 400 });
    }
    const valor = Number(valorBruto.toFixed(2));
    if (esperado != null && esperado > 0 && valor > esperado * 2 + 100) {
      return NextResponse.json(
        { error: 'Valor muito acima do total da comanda. Confira o valor antes de confirmar.' },
        { status: 422 }
      );
    }

    const nowIso = new Date().toISOString();
    const confirmedByStr = auth.user?.email || 'Gestão do Salão';
    const metaObj = { ...metaAtual };
    metaObj.financial_status = 'CONFIRMED';
    metaObj.confirmed_at = nowIso;
    metaObj.confirmed_by = confirmedByStr;
    metaObj.valor_esperado = esperado;
    metaObj.valor_confirmado = valor;
    if (esperado != null && Math.abs(valor - esperado) > 0.01) {
      metaObj.divergencia_valor = Number((valor - esperado).toFixed(2));
    } else {
      delete metaObj.divergencia_valor;
    }

    // UPDATE condicional: a trava real contra confirmação duplicada.
    const { data: updated, error: updateErr } = await supabase
      .from('salon_appointments')
      .update({
        status: 'COMPLETED',
        financial_status: 'CONFIRMED',
        confirmed_at: nowIso,
        confirmed_by: confirmedByStr,
        payment_method: metodo,
        total_amount: valor,
        sub_services: subsComMeta(current.sub_services, metaObj),
        updated_at: nowIso,
      })
      .eq('id', id)
      .eq('status', 'COMPLETED')
      .or('financial_status.is.null,financial_status.neq.CONFIRMED')
      .select('id');

    if (updateErr) {
      console.error('[api/admin/pagamentos/confirmar] Erro update:', updateErr.message);
      return NextResponse.json({ error: 'Erro ao confirmar o fechamento.' }, { status: 500 });
    }
    if (!updated || updated.length === 0) {
      // Perdeu a corrida ou o estado mudou entre leitura e escrita.
      const { data: depois } = await supabase
        .from('salon_appointments')
        .select('id, financial_status, sub_services, confirmed_at, confirmed_by')
        .eq('id', id)
        .maybeSingle();
      if (depois && jaConfirmado(depois)) {
        const metaDepois = metaDe(depois.sub_services);
        return NextResponse.json({
          success: true,
          alreadyConfirmed: true,
          id,
          financial_status: 'CONFIRMED',
          confirmed_at: metaDepois.confirmed_at || depois.confirmed_at || null,
          confirmed_by: metaDepois.confirmed_by || depois.confirmed_by || null,
        });
      }
      return NextResponse.json({ error: 'O agendamento mudou de estado; recarregue e confira antes de confirmar.' }, { status: 409 });
    }

    // Secundários unificados: só os registrados na comanda deste principal.
    const registrados: string[] = Array.isArray(metaAtual.comanda_unificada?.agendamentos_unificados_ids)
      ? metaAtual.comanda_unificada.agendamentos_unificados_ids.filter((x: any) => typeof x === 'string' && UUID_RE.test(x))
      : [];
    const pedidos: string[] | null = Array.isArray(agendamentosUnificadosIds)
      ? agendamentosUnificadosIds.filter((x: any) => typeof x === 'string')
      : null;
    const secundarios = [...new Set(registrados)]
      .filter((secId) => secId !== id && (pedidos === null || pedidos.includes(secId)))
      .slice(0, 50);

    for (const secId of secundarios) {
      try {
        const { data: secCurrent } = await supabase
          .from('salon_appointments')
          .select('id, status, financial_status, sub_services')
          .eq('id', secId)
          .maybeSingle();
        if (!secCurrent || jaConfirmado(secCurrent)) continue;
        const secMetaAtual = metaDe(secCurrent.sub_services);
        // Secundário de outra comanda não é zerado aqui.
        if (secMetaAtual.unificado_em_id && secMetaAtual.unificado_em_id !== id) continue;

        const secMeta = { ...secMetaAtual };
        secMeta.financial_status = 'CONFIRMED';
        secMeta.confirmed_at = nowIso;
        secMeta.confirmed_by = confirmedByStr;

        await supabase
          .from('salon_appointments')
          .update({
            status: 'COMPLETED',
            financial_status: 'CONFIRMED',
            confirmed_at: nowIso,
            confirmed_by: confirmedByStr,
            total_amount: 0,
            payment_method: metodo,
            sub_services: subsComMeta(secCurrent.sub_services, secMeta),
            updated_at: nowIso,
          })
          .eq('id', secId)
          .or('financial_status.is.null,financial_status.neq.CONFIRMED');
      } catch (secErr) {
        console.warn('[api/admin/pagamentos/confirmar] Aviso ao sincronizar unificado secundário:', secId, secErr instanceof Error ? secErr.message : secErr);
      }
    }

    // Fidelidade (fase 6): atendimento concluído/pago credita pontos ao
    // cliente pelo valor confirmado. Nunca derruba a confirmação; toggle
    // desligado ou valor zero simplesmente não credita.
    const fidelidade = await creditarPontosAtendimento(supabase, {
      appointmentId: id,
      customerId: current.customer_id,
      valorPago: valor,
      createdBy: auth.user?.email || undefined,
    });

    return NextResponse.json({
      success: true,
      alreadyConfirmed: false,
      id,
      financial_status: 'CONFIRMED',
      confirmed_at: nowIso,
      confirmed_by: confirmedByStr,
      total_amount: valor,
      payment_method: metodo,
      fidelidade,
    });
  } catch (err) {
    console.error('[api/admin/pagamentos/confirmar]', err instanceof Error ? err.message : err);
    return NextResponse.json({ error: 'Erro interno ao confirmar fechamento' }, { status: 500 });
  }
}
