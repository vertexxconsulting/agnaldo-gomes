import { NextResponse } from 'next/server';
import { requireModulePermission } from '@/lib/api-auth';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import {
  ehUuid,
  round2,
  saldoEsperadoCaixa,
  validarValorCaixa,
} from '@/lib/estoque-regras';

/**
 * Caixa diário (auditoria fase 5, frente B).
 *
 * - Abertura: valor finito >= 0 (sem NaN/negativo); um único caixa
 *   OPEN — checagem + índice único parcial da migration fase 5
 *   (corrida vira 409, não dois caixas abertos).
 * - Fechamento: UPDATE condicional status='OPEN' — re-fechar NÃO
 *   sobrescreve saldo/data de um caixa já fechado; devolve
 *   { alreadyClosed: true } com o registro original. Valor de
 *   fechamento validado (finito, >= 0) e conferido contra o saldo
 *   físico esperado (abertura + DINHEIRO PAID): divergência é
 *   devolvida/registrada, não escondida nem corrigida em silêncio.
 * - Autor do fechamento em closed_by (migration fase 5; sem a coluna,
 *   cai para trilha nas notes).
 */

const ehColunaAusente = (err: any): boolean =>
  ['42703', 'PGRST204'].includes(err?.code) ||
  /closed_by|schema cache/i.test(err?.message ?? '');

export async function GET(req: Request) {
  const auth = await requireModulePermission('pagamentos', 'read');
  if (auth.error) return auth.error;

  try {
    const supabase = await getSupabaseServiceClient();
    const { data: caixas, error } = await supabase
      .from('caixa_diario')
      .select('*')
      .eq('status', 'OPEN')
      .order('opened_at', { ascending: false })
      .limit(1);

    if (error) {
      console.error('[api/admin/caixa] Erro ao buscar caixa aberto:', error);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const caixaAberto = caixas && caixas.length > 0 ? caixas[0] : null;
    return NextResponse.json({ caixa: caixaAberto });
  } catch (err: any) {
    console.error('[api/admin/caixa] Erro inesperado no GET:', err);
    return NextResponse.json({ error: err.message || 'Erro interno' }, { status: 500 });
  }
}

export async function POST(req: Request) {
  const auth = await requireModulePermission('pagamentos', 'write');
  if (auth.error) return auth.error;

  try {
    const body = await req.json().catch(() => ({}));
    const abertura = validarValorCaixa(body?.opening_balance ?? 0, {
      permitirZero: true,
      rotulo: 'Valor de abertura',
    });
    if (!abertura.ok) {
      return NextResponse.json({ error: abertura.erro }, { status: abertura.status });
    }
    const notes =
      typeof body?.notes === 'string' ? body.notes.trim().slice(0, 1000) || null : null;

    const supabase = await getSupabaseServiceClient();
    const { data: caixasAbertos, error: abertosErr } = await supabase
      .from('caixa_diario')
      .select('id')
      .eq('status', 'OPEN')
      .limit(1);
    if (abertosErr) {
      return NextResponse.json({ error: abertosErr.message }, { status: 500 });
    }
    if (caixasAbertos && caixasAbertos.length > 0) {
      return NextResponse.json(
        { error: 'Já existe um caixa aberto no momento. Feche-o antes de abrir um novo.', code: 'CAIXA_JA_ABERTO' },
        { status: 409 }
      );
    }

    const { data, error } = await supabase
      .from('caixa_diario')
      .insert([
        {
          opening_balance: abertura.valor,
          status: 'OPEN',
          opened_by: auth.user?.email || 'Administrador',
          notes,
        },
      ])
      .select()
      .single();

    if (error) {
      if (error.code === '23505') {
        return NextResponse.json(
          { error: 'Já existe um caixa aberto no momento. Feche-o antes de abrir um novo.', code: 'CAIXA_JA_ABERTO' },
          { status: 409 }
        );
      }
      console.error('[api/admin/caixa] Erro ao abrir caixa:', error);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ success: true, caixa: data });
  } catch (err: any) {
    console.error('[api/admin/caixa] Erro inesperado no POST:', err);
    return NextResponse.json({ error: err.message || 'Erro interno' }, { status: 500 });
  }
}

export async function PUT(req: Request) {
  const auth = await requireModulePermission('pagamentos', 'write');
  if (auth.error) return auth.error;

  try {
    const body = await req.json().catch(() => ({}));
    const { id } = body ?? {};
    if (!ehUuid(id)) {
      return NextResponse.json({ error: 'ID do caixa é obrigatório.' }, { status: 400 });
    }
    const fechamento = validarValorCaixa(body?.closing_balance, {
      permitirZero: true,
      rotulo: 'Saldo de fechamento',
    });
    if (!fechamento.ok) {
      return NextResponse.json({ error: fechamento.erro }, { status: fechamento.status });
    }
    const notesBody =
      typeof body?.notes === 'string' ? body.notes.trim().slice(0, 1000) : '';

    const supabase = await getSupabaseServiceClient();
    const { data: atual, error: atualErr } = await supabase
      .from('caixa_diario')
      .select('*')
      .eq('id', id)
      .maybeSingle();
    if (atualErr) return NextResponse.json({ error: atualErr.message }, { status: 500 });
    if (!atual) return NextResponse.json({ error: 'Caixa não encontrado.' }, { status: 404 });

    // Já fechado: idempotente, NUNCA sobrescreve saldo/data/autor.
    if (atual.status !== 'OPEN') {
      return NextResponse.json({
        success: true,
        alreadyClosed: true,
        caixa: atual,
      });
    }

    // Saldo físico esperado p/ conferência (divergência registrada).
    const { data: transacoes, error: txErr } = await supabase
      .from('financial_transactions')
      .select('type, amount, payment_method, status')
      .eq('caixa_id', id);
    if (txErr) return NextResponse.json({ error: txErr.message }, { status: 500 });
    const esperado = saldoEsperadoCaixa(Number(atual.opening_balance ?? 0), transacoes ?? []);
    const divergencia = round2(fechamento.valor - esperado);

    const agora = new Date().toISOString();
    const autor = auth.user?.email || 'Administrador';
    const trilha = [
      notesBody || atual.notes || null,
      divergencia !== 0
        ? `[Fechamento com divergência de R$ ${divergencia.toFixed(2)} vs esperado R$ ${esperado.toFixed(2)}]`
        : null,
    ]
      .filter(Boolean)
      .join(' ') || null;

    const patch: Record<string, unknown> = {
      status: 'CLOSED',
      closed_at: agora,
      closing_balance: fechamento.valor,
      notes: trilha,
      closed_by: autor,
    };
    let update = await supabase
      .from('caixa_diario')
      .update(patch)
      .eq('id', id)
      .eq('status', 'OPEN')
      .select()
      .maybeSingle();
    if (update.error && ehColunaAusente(update.error)) {
      delete patch.closed_by;
      patch.notes = [trilha, `[Fechado por ${autor}]`].filter(Boolean).join(' ');
      update = await supabase
        .from('caixa_diario')
        .update(patch)
        .eq('id', id)
        .eq('status', 'OPEN')
        .select()
        .maybeSingle();
    }
    if (update.error) {
      console.error('[api/admin/caixa] Erro ao fechar caixa:', update.error);
      return NextResponse.json({ error: update.error.message }, { status: 500 });
    }
    if (!update.data) {
      // Perdeu a corrida: outro fechamento venceu; devolve o original.
      const { data: depois } = await supabase
        .from('caixa_diario')
        .select('*')
        .eq('id', id)
        .maybeSingle();
      return NextResponse.json({ success: true, alreadyClosed: true, caixa: depois });
    }

    return NextResponse.json({
      success: true,
      alreadyClosed: false,
      caixa: update.data,
      saldoEsperado: esperado,
      divergencia,
    });
  } catch (err: any) {
    console.error('[api/admin/caixa] Erro inesperado no PUT:', err);
    return NextResponse.json({ error: err.message || 'Erro interno' }, { status: 500 });
  }
}
