import { NextResponse } from 'next/server';
import { requireModulePermission } from '@/lib/api-auth';
import { validarMovimentacao } from '@/lib/estoque-regras';
import { EstoqueError, registrarMovimentacaoEstoque } from '@/lib/estoque-server';

/**
 * Movimentação de estoque no servidor (auditoria fase 5, frente B).
 *
 * POST { inventory_id, type, qty, appointment_id?, notes?, unit_cost?,
 *        motivo?, permitir_saldo_negativo?, idempotency_key? }
 *
 * - Auth: módulo estoque=write; profissional/auxiliar liberados p/
 *   retirada/baixa do procedimento (o PIN continua sendo validado à
 *   parte em /api/admin/estoque/pin pela tela, como na fase 4).
 * - Autor é o e-mail da sessão, nunca o created_by do corpo.
 * - Idempotência por agendamento/comanda: reexecutar o fechamento com
 *   a mesma baixa devolve { duplicate: true } sem baixar 2x.
 * - Saldo insuficiente = 409 SALDO_INSUFICIENTE (nada gravado), salvo
 *   permitir_saldo_negativo com motivo. Erro nunca é ignorado.
 *
 * Chamadores atuais (registrarMovimentacao em lib/supabase-queries.ts,
 * agenda, CheckoutModal, estoque, loja) devem apontar para esta rota —
 * ver relatório da frente B; a função do front está fora do escopo de
 * arquivos desta frente.
 */
export async function POST(req: Request) {
  const auth = await requireModulePermission('estoque', 'write', {
    profissional: 'write',
    auxiliar: 'write',
  });
  if (auth.error) return auth.error;

  try {
    const body = await req.json().catch(() => null);
    const validado = validarMovimentacao(body);
    if (!validado.ok) {
      return NextResponse.json(
        { error: validado.erro, code: validado.code },
        { status: validado.status }
      );
    }
    const resultado = await registrarMovimentacaoEstoque(
      validado.valor,
      auth.user?.email || 'Gestão do Salão'
    );
    return NextResponse.json({
      ok: true,
      duplicate: resultado.duplicate,
      inventory_id: resultado.inventoryId,
      stock_qty: resultado.stockQty,
      movement_id: resultado.movementId,
    });
  } catch (err: any) {
    if (err instanceof EstoqueError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    }
    console.error('[api/admin/estoque/movimentacao]', err);
    return NextResponse.json({ error: 'Erro ao registrar movimentação.' }, { status: 500 });
  }
}
