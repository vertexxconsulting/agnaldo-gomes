import { NextResponse } from 'next/server';
import { requireModulePermission } from '@/lib/api-auth';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { METODOS_CAIXA, ehUuid } from '@/lib/estoque-regras';

/**
 * Pagamento de parcela de comissão NO SERVIDOR (auditoria fase 5).
 *
 * Antes: pagarParcela fazia update direto do navegador em
 * salon_commission_installments, sem trava de estado (re-pagar
 * sobrescrevia paid_at), sem autor e sem reflexo no caixa.
 *
 * Agora:
 * - Auth: módulo comissoes=write (sensível; profissional/secretária sem
 *   Edição explícita não pagam).
 * - Estado: só PENDING → PAID, com UPDATE condicional. Já paga devolve
 *   { alreadyPaid: true } sem tocar paid_at/autor e sem duplicar caixa
 *   (mas tenta de novo o lançamento no caixa, que é idempotente —
 *   cobre falha anterior entre pagar e lançar).
 * - Autor: e-mail da sessão em paid_by (migration fase 5; sem a
 *   coluna, trilha em notes).
 * - Caixa: se houver caixa ABERTO e a parcela for positiva, lança
 *   EXPENSE/PAYROLL com o valor DO BANCO e external_ref
 *   `parcela:{id}` (único) — retry não duplica. Sem caixa aberto, a
 *   parcela é paga mesmo assim e a resposta avisa caixaLancado:false
 *   (pagamento pode ter saído do banco/Pix). Método aceito em lista
 *   fechada, padrão DINHEIRO; registrarCaixa:false desliga o lançamento.
 * - Status da comissão recalculado no servidor (PAID/PARTIAL/PENDING).
 */

const ehColunaAusente = (err: any): boolean =>
  ['42703', 'PGRST204'].includes(err?.code) ||
  /paid_by|external_ref|created_by|schema cache/i.test(err?.message ?? '');

async function lancarNoCaixa(params: {
  supabase: any;
  parcelaId: string;
  amount: number;
  descricao: string;
  paymentMethod: string;
  autor: string;
  /** Retry de parcela já paga: só relança se der p/ dedupar por external_ref. */
  jaEstavaPaga: boolean;
}): Promise<{ lancado: boolean; duplicate?: boolean; aviso?: string }> {
  if (!(params.amount > 0)) {
    return { lancado: false, aviso: 'Parcela sem valor positivo (vale/estorno): sem lançamento no caixa.' };
  }
  const { data: caixas, error } = await params.supabase
    .from('caixa_diario')
    .select('id, status')
    .eq('status', 'OPEN')
    .order('opened_at', { ascending: false })
    .limit(1);
  if (error) return { lancado: false, aviso: `Erro ao buscar caixa aberto: ${error.message}` };
  const caixa = caixas && caixas.length > 0 ? caixas[0] : null;
  if (!caixa) {
    return { lancado: false, aviso: 'Sem caixa aberto: parcela paga sem lançamento no caixa.' };
  }

  const externalRef = `parcela:${params.parcelaId}`;
  const { data: existente, error: existErr } = await params.supabase
    .from('financial_transactions')
    .select('id')
    .eq('external_ref', externalRef)
    .maybeSingle();
  if (!existErr && existente) return { lancado: true, duplicate: true };
  if (existErr && !ehColunaAusente(existErr)) {
    return { lancado: false, aviso: `Erro ao conferir lançamento no caixa: ${existErr.message}` };
  }
  if (existErr && ehColunaAusente(existErr) && params.jaEstavaPaga) {
    // Sem external_ref não há dedupe: não relança no retry.
    return { lancado: false, aviso: 'Parcela já estava paga; lançamento no caixa não repetido (migration fase 5 pendente).' };
  }

  const row: Record<string, unknown> = {
    caixa_id: caixa.id,
    type: 'EXPENSE',
    category: 'PAYROLL',
    description: params.descricao,
    amount: params.amount,
    payment_method: params.paymentMethod,
    status: 'PAID',
    transaction_date: new Date().toISOString(),
    created_by: params.autor,
    external_ref: externalRef,
  };
  let insert = await params.supabase.from('financial_transactions').insert([row]).select('id').single();
  if (insert.error && ehColunaAusente(insert.error)) {
    // Migration pendente: sem external_ref a dedupe é pelo estado da
    // parcela (só quem transiciona PENDING→PAID chega aqui, exceto o
    // retry alreadyPaid — nesse caso não relança sem a coluna).
    delete row.created_by;
    delete row.external_ref;
    insert = await params.supabase.from('financial_transactions').insert([row]).select('id').single();
  }
  if (insert.error) {
    if (insert.error.code === '23505') return { lancado: true, duplicate: true };
    return { lancado: false, aviso: `Parcela paga, mas o lançamento no caixa falhou: ${insert.error.message}` };
  }
  return { lancado: true, duplicate: false };
}

export async function POST(req: Request) {
  const auth = await requireModulePermission('comissoes', 'write');
  if (auth.error) return auth.error;
  const autor = auth.user?.email || 'Gestão do Salão';

  try {
    const body = await req.json().catch(() => ({}));
    const parcelaId = body?.parcelaId ?? body?.parcela_id ?? body?.id;
    if (!ehUuid(parcelaId)) {
      return NextResponse.json({ error: 'ID da parcela é obrigatório.' }, { status: 400 });
    }
    const paymentMethod = String(body?.paymentMethod ?? body?.payment_method ?? 'DINHEIRO')
      .trim()
      .toUpperCase();
    if (!(METODOS_CAIXA as readonly string[]).includes(paymentMethod)) {
      return NextResponse.json({ error: 'Forma de pagamento inválida.' }, { status: 400 });
    }
    const registrarCaixa = body?.registrarCaixa !== false && body?.registrar_caixa !== false;

    const supabase = await getSupabaseServiceClient();
    const { data: parcela, error: parcErr } = await supabase
      .from('salon_commission_installments')
      .select('id, commission_id, installment_number, amount, status, paid_at, notes')
      .eq('id', parcelaId)
      .maybeSingle();
    if (parcErr) return NextResponse.json({ error: parcErr.message }, { status: 500 });
    if (!parcela) return NextResponse.json({ error: 'Parcela não encontrada.' }, { status: 404 });

    const amount = Number(parcela.amount ?? 0);
    // Nome do profissional p/ descrição do caixa (best-effort).
    let descricao = `Pagamento de comissão - parcela ${parcela.installment_number ?? ''}`.trim();
    if (parcela.commission_id) {
      const { data: comissao } = await supabase
        .from('salon_commissions')
        .select('professional_id')
        .eq('id', parcela.commission_id)
        .maybeSingle();
      if (comissao?.professional_id) {
        const { data: prof } = await supabase
          .from('salon_professionals')
          .select('name')
          .eq('id', comissao.professional_id)
          .maybeSingle();
        if (prof?.name) descricao = `Pagamento de comissão - ${prof.name} (parcela ${parcela.installment_number ?? ''})`.trim();
      }
    }

    let alreadyPaid = parcela.status === 'PAID';
    let paidAt = parcela.paid_at ?? null;

    if (!alreadyPaid) {
      if (parcela.status !== 'PENDING') {
        return NextResponse.json(
          { error: `Parcela em estado ${parcela.status} não pode ser paga.` },
          { status: 409 }
        );
      }
      paidAt = new Date().toISOString();
      const patch: Record<string, unknown> = {
        status: 'PAID',
        paid_at: paidAt,
        paid_by: autor,
      };
      let update = await supabase
        .from('salon_commission_installments')
        .update(patch)
        .eq('id', parcelaId)
        .eq('status', 'PENDING')
        .select('id, paid_at')
        .maybeSingle();
      if (update.error && ehColunaAusente(update.error)) {
        delete patch.paid_by;
        patch.notes = [parcela.notes, `[Pago por ${autor} em ${paidAt}]`]
          .filter(Boolean)
          .join(' ');
        update = await supabase
          .from('salon_commission_installments')
          .update(patch)
          .eq('id', parcelaId)
          .eq('status', 'PENDING')
          .select('id, paid_at')
          .maybeSingle();
      }
      if (update.error) {
        console.error('[api/admin/pagamentos/parcela] Erro ao pagar:', update.error);
        return NextResponse.json({ error: update.error.message }, { status: 500 });
      }
      if (!update.data) {
        // Corrida: outra execução pagou primeiro.
        alreadyPaid = true;
        const { data: depois } = await supabase
          .from('salon_commission_installments')
          .select('paid_at')
          .eq('id', parcelaId)
          .maybeSingle();
        paidAt = depois?.paid_at ?? paidAt;
      }
    }

    // Status da comissão recalculado a partir das parcelas.
    let commissionStatus: string | null = null;
    if (parcela.commission_id) {
      const { data: todas, error: todasErr } = await supabase
        .from('salon_commission_installments')
        .select('status')
        .eq('commission_id', parcela.commission_id);
      if (todasErr) {
        console.error('[api/admin/pagamentos/parcela] Erro ao reler parcelas:', todasErr);
      } else if (todas && todas.length > 0) {
        const todasPagas = todas.every((p: any) => p.status === 'PAID');
        const algumaPaga = todas.some((p: any) => p.status === 'PAID');
        commissionStatus = todasPagas ? 'PAID' : algumaPaga ? 'PARTIAL' : 'PENDING';
        const { error: comErr } = await supabase
          .from('salon_commissions')
          .update({ status: commissionStatus, updated_at: new Date().toISOString() })
          .eq('id', parcela.commission_id);
        if (comErr) {
          console.error('[api/admin/pagamentos/parcela] Erro ao atualizar comissão:', comErr);
        }
      }
    }

    const caixa = registrarCaixa
      ? await lancarNoCaixa({
          supabase,
          parcelaId,
          amount,
          descricao,
          paymentMethod,
          autor,
          jaEstavaPaga: alreadyPaid,
        })
      : { lancado: false, aviso: 'Lançamento no caixa desligado pelo chamador.' };

    return NextResponse.json({
      ok: true,
      success: true,
      alreadyPaid,
      parcelaId,
      paid_at: paidAt,
      paid_by: autor,
      amount,
      commission_status: commissionStatus,
      caixaLancado: caixa.lancado,
      caixaDuplicate: caixa.duplicate ?? false,
      caixaAviso: caixa.aviso ?? null,
    });
  } catch (err: any) {
    console.error('[api/admin/pagamentos/parcela]', err);
    return NextResponse.json({ error: err.message || 'Erro interno' }, { status: 500 });
  }
}
