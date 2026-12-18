import { NextResponse } from 'next/server';
import { requireModulePermission } from '@/lib/api-auth';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { ehUuid, validarTransacaoCaixa } from '@/lib/estoque-regras';

/**
 * Lançamentos do caixa (auditoria fase 5, frente B).
 *
 * - Enums fechados (type/category/payment_method/status), valor finito
 *   > 0 sem NaN/negativo, descrição obrigatória — validação em
 *   lib/estoque-regras.validarTransacaoCaixa.
 * - Lançamento só em caixa ABERTO: caixa fechado/inexistente = 409/404,
 *   nunca grava em caixa encerrado (antes aceitava qualquer caixa_id).
 * - Autor da sessão em created_by (migration fase 5; sem a coluna,
 *   trilha na descrição não é forçada p/ não poluir a tela — o autor
 *   fica no log do servidor).
 * - Idempotência opcional: idempotency_key/referencia do chamador
 *   (ex.: `agendamento:{id}` no recebimento em dinheiro) grava em
 *   external_ref único; repetição devolve o lançamento existente sem
 *   duplicar o caixa. Sem chave, cada chamada é um lançamento novo
 *   (despesa manual repetida pode ser intencional).
 */

const ehColunaAusente = (err: any): boolean =>
  ['42703', 'PGRST204'].includes(err?.code) ||
  /external_ref|created_by|schema cache/i.test(err?.message ?? '');

export async function GET(req: Request) {
  const auth = await requireModulePermission('pagamentos', 'read');
  if (auth.error) return auth.error;

  try {
    const { searchParams } = new URL(req.url);
    const caixaId = searchParams.get('caixa_id');
    if (!caixaId || !ehUuid(caixaId)) {
      return NextResponse.json({ error: 'caixa_id é obrigatório.' }, { status: 400 });
    }

    const supabase = await getSupabaseServiceClient();
    const { data: transacoes, error } = await supabase
      .from('financial_transactions')
      .select('*')
      .eq('caixa_id', caixaId)
      .order('transaction_date', { ascending: false });

    if (error) {
      console.error('[api/admin/caixa/transacoes] Erro ao buscar transações:', error);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ transacoes: transacoes || [] });
  } catch (err: any) {
    console.error('[api/admin/caixa/transacoes] Erro no GET:', err);
    return NextResponse.json({ error: err.message || 'Erro interno' }, { status: 500 });
  }
}

export async function POST(req: Request) {
  const auth = await requireModulePermission('pagamentos', 'write');
  if (auth.error) return auth.error;

  try {
    const body = await req.json().catch(() => null);
    const validado = validarTransacaoCaixa(body);
    if (!validado.ok) {
      return NextResponse.json(
        { error: validado.erro, code: validado.code },
        { status: validado.status }
      );
    }
    const tx = validado.valor;
    const supabase = await getSupabaseServiceClient();

    // Caixa precisa existir e estar ABERTO.
    const { data: caixa, error: caixaErr } = await supabase
      .from('caixa_diario')
      .select('id, status')
      .eq('id', tx.caixaId)
      .maybeSingle();
    if (caixaErr) return NextResponse.json({ error: caixaErr.message }, { status: 500 });
    if (!caixa) return NextResponse.json({ error: 'Caixa não encontrado.' }, { status: 404 });
    if (caixa.status !== 'OPEN') {
      return NextResponse.json(
        { error: 'Caixa já fechado: lançamento não permitido. Abra um novo caixa.', code: 'CAIXA_FECHADO' },
        { status: 409 }
      );
    }

    // Idempotência por referência do chamador.
    if (tx.idempotencyKey) {
      const { data: existente, error: existErr } = await supabase
        .from('financial_transactions')
        .select('*')
        .eq('external_ref', tx.idempotencyKey)
        .maybeSingle();
      if (!existErr && existente) {
        return NextResponse.json({ success: true, duplicate: true, transacao: existente });
      }
      if (existErr && !ehColunaAusente(existErr)) {
        return NextResponse.json({ error: existErr.message }, { status: 500 });
      }
    }

    const row: Record<string, unknown> = {
      caixa_id: tx.caixaId,
      type: tx.type,
      category: tx.category,
      description: tx.description,
      amount: tx.amount,
      payment_method: tx.paymentMethod,
      status: tx.status,
      transaction_date: new Date().toISOString(),
      created_by: auth.user?.email || 'Administrador',
    };
    if (tx.idempotencyKey) row.external_ref = tx.idempotencyKey;

    let insert = await supabase
      .from('financial_transactions')
      .insert([row])
      .select()
      .single();
    if (insert.error && ehColunaAusente(insert.error)) {
      // Migration fase 5 pendente: grava sem as colunas novas.
      delete row.created_by;
      delete row.external_ref;
      insert = await supabase
        .from('financial_transactions')
        .insert([row])
        .select()
        .single();
    }
    if (insert.error) {
      if (insert.error.code === '23505' && tx.idempotencyKey) {
        const { data: existente } = await supabase
          .from('financial_transactions')
          .select('*')
          .eq('external_ref', tx.idempotencyKey)
          .maybeSingle();
        return NextResponse.json({ success: true, duplicate: true, transacao: existente });
      }
      console.error('[api/admin/caixa/transacoes] Erro ao lançar transação:', insert.error);
      return NextResponse.json({ error: insert.error.message }, { status: 500 });
    }

    return NextResponse.json({ success: true, duplicate: false, transacao: insert.data });
  } catch (err: any) {
    console.error('[api/admin/caixa/transacoes] Erro no POST:', err);
    return NextResponse.json({ error: err.message || 'Erro interno' }, { status: 500 });
  }
}
