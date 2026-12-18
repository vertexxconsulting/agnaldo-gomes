import { NextResponse } from 'next/server';
import { requireModulePermission } from '@/lib/api-auth';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import {
  buscarClientesPontos,
  extratoCliente,
  getFidelidadeConfig,
  resgatarPontos,
} from '@/lib/fidelidade-server';

/**
 * Fidelidade (auditoria fase 6).
 * GET  ?search=termo      -> clientes com saldo (tela de resgate)
 * GET  ?customer_id=uuid  -> saldo + extrato recente do cliente
 * POST { customer_id, pontos, descricao?, idempotency_key }
 *      -> resgate em blocos da regra configurada, sem saldo negativo.
 * Auth: módulo 'fidelidade' (read no GET, write no resgate).
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(req: Request) {
  const auth = await requireModulePermission('fidelidade', 'read');
  if (auth.error) return auth.error;

  try {
    const { searchParams } = new URL(req.url);
    const customerId = searchParams.get('customer_id');
    const search = searchParams.get('search');
    const supabase = await getSupabaseServiceClient();
    const config = await getFidelidadeConfig();

    if (customerId) {
      if (!UUID_RE.test(customerId)) {
        return NextResponse.json({ error: 'Cliente inválido.' }, { status: 400 });
      }
      const extrato = await extratoCliente(supabase, customerId);
      if (!extrato) return NextResponse.json({ error: 'Cliente não encontrado.' }, { status: 404 });
      return NextResponse.json({ config, ...extrato });
    }

    const clientes = search ? await buscarClientesPontos(supabase, search) : [];
    return NextResponse.json({ config, clientes });
  } catch (err) {
    console.error('[api/admin/fidelidade] GET', err instanceof Error ? err.message : err);
    return NextResponse.json({ error: 'Erro interno ao consultar fidelidade' }, { status: 500 });
  }
}

export async function POST(req: Request) {
  const auth = await requireModulePermission('fidelidade', 'write');
  if (auth.error) return auth.error;

  try {
    const body = await req.json().catch(() => ({}));
    const { customer_id, pontos, descricao, idempotency_key } = body ?? {};

    if (typeof customer_id !== 'string' || !UUID_RE.test(customer_id)) {
      return NextResponse.json({ error: 'Cliente é obrigatório.' }, { status: 400 });
    }
    if (typeof idempotency_key !== 'string' || idempotency_key.trim().length < 8 || idempotency_key.length > 120) {
      return NextResponse.json({ error: 'Chave de idempotência inválida.' }, { status: 400 });
    }

    const supabase = await getSupabaseServiceClient();
    const resultado = await resgatarPontos(supabase, {
      customerId: customer_id,
      pontos: Number(pontos),
      descricao: typeof descricao === 'string' ? descricao.slice(0, 200) : undefined,
      idempotencyKey: idempotency_key.trim(),
      createdBy: auth.user?.email || undefined,
    });

    if (!resultado.ok) {
      return NextResponse.json(
        { error: resultado.erro, saldo: resultado.saldo ?? undefined },
        { status: resultado.status },
      );
    }
    return NextResponse.json({
      success: true,
      pontos: resultado.pontos,
      valor_reais: resultado.valorReais,
      saldo: resultado.saldo,
      ja_resgatado: Boolean(resultado.jaResgatado),
      registrado: resultado.registrado !== false,
    });
  } catch (err) {
    console.error('[api/admin/fidelidade] POST', err instanceof Error ? err.message : err);
    return NextResponse.json({ error: 'Erro interno ao resgatar pontos' }, { status: 500 });
  }
}
