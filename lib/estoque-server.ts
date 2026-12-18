import { supabaseAdmin } from '@/lib/supabase-admin';
import {
  aplicarSaldo,
  round3,
  type MovimentacaoValidada,
} from '@/lib/estoque-regras';
import { syncStoreProductsFromInventory } from '@/lib/salon-stock-sync';

/**
 * Movimentação de estoque do salão NO SERVIDOR (auditoria fase 5).
 *
 * Antes: o navegador inseria em salon_inventory_movements e depois
 * chamava a RPC increment_inventory_stock (inexistente nos scripts do
 * repo) ou fazia update manual clampando em zero, ignorando erro —
 * reexecutar o fechamento baixava 2x e falta de saldo sumia em silêncio.
 *
 * Agora, em ordem de preferência:
 * 1. RPC `registrar_movimentacao_estoque` (migration fase 5): transação
 *    única com lock da linha, checagem de saldo, insert da movimentação
 *    com idempotency_key única e update do saldo. Reexecução com a
 *    mesma chave devolve { duplicate: true } sem baixar de novo.
 * 2. Sem a migration (RPC/coluna ausentes): fallback em TS com as
 *    mesmas garantias na medida do possível — dedupe por chave ou por
 *    (agendamento, produto, tipo, qty, nota) idênticos, checagem de
 *    saldo antes de gravar, update condicional otimista do saldo e
 *    compensação (apaga a movimentação) se o update perder corrida.
 *    Erro NUNCA é ignorado: sobe como EstoqueError com status/code.
 *
 * Saldo insuficiente bloqueia a saída (409 SALDO_INSUFICIENTE) salvo
 * override explícito com motivo (permitirSaldoNegativo), que assume
 * saldo negativo auditável em vez de clamp em zero.
 */

export class EstoqueError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status = 500, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface ResultadoMovimentacao {
  ok: true;
  duplicate: boolean;
  inventoryId: string;
  stockQty: number | null;
  movementId: string | null;
}

const ehColunaOuFuncaoAusente = (err: any): boolean =>
  ['42703', '42883', 'PGRST202', 'PGRST204'].includes(err?.code) ||
  /idempotency_key|registrar_movimentacao_estoque|schema cache/i.test(err?.message ?? '');

async function movimentacaoExistente(
  mov: MovimentacaoValidada
): Promise<{ id: string } | null> {
  if (mov.idempotencyKey) {
    const { data, error } = await supabaseAdmin
      .from('salon_inventory_movements')
      .select('id')
      .eq('idempotency_key', mov.idempotencyKey)
      .maybeSingle();
    if (!error) return data ?? null;
    if (!ehColunaOuFuncaoAusente(error)) {
      throw new EstoqueError(`Erro ao conferir idempotência: ${error.message}`, 500);
    }
    // Coluna ainda não migrada: cai para a dedupe por conteúdo abaixo.
  }
  if (mov.appointmentId) {
    let q = supabaseAdmin
      .from('salon_inventory_movements')
      .select('id')
      .eq('appointment_id', mov.appointmentId)
      .eq('inventory_id', mov.inventoryId)
      .eq('type', mov.tipo)
      .eq('qty', mov.qty)
      .limit(1);
    q = mov.notes ? q.eq('notes', mov.notes) : q.is('notes', null);
    const { data, error } = await q;
    if (error) {
      throw new EstoqueError(`Erro ao conferir movimentação existente: ${error.message}`, 500);
    }
    return data && data.length > 0 ? data[0] : null;
  }
  return null;
}

async function registrarViaFallback(
  mov: MovimentacaoValidada,
  createdBy: string
): Promise<ResultadoMovimentacao> {
  const existente = await movimentacaoExistente(mov);
  const { data: inv, error: invErr } = await supabaseAdmin
    .from('salon_inventory')
    .select('id, stock_qty, active')
    .eq('id', mov.inventoryId)
    .maybeSingle();
  if (invErr) throw new EstoqueError(`Erro ao ler estoque: ${invErr.message}`, 500);
  if (!inv) throw new EstoqueError('Produto de estoque não encontrado.', 404, 'INVENTORY_NOT_FOUND');
  if (existente) {
    return {
      ok: true,
      duplicate: true,
      inventoryId: mov.inventoryId,
      stockQty: Number(inv.stock_qty ?? 0),
      movementId: existente.id,
    };
  }

  const saldoAtual = Number(inv.stock_qty ?? 0);
  const aplicado = aplicarSaldo(saldoAtual, mov.tipo, mov.qty, mov.permitirSaldoNegativo);
  if (!aplicado.ok) throw new EstoqueError(aplicado.erro, aplicado.status, aplicado.code);

  const notes = [mov.notes, mov.motivo ? `Motivo: ${mov.motivo}` : null]
    .filter(Boolean)
    .join(' | ') || null;
  const row: Record<string, unknown> = {
    inventory_id: mov.inventoryId,
    type: mov.tipo,
    qty: mov.qty,
    unit_cost: mov.unitCost,
    appointment_id: mov.appointmentId,
    notes,
    created_by: createdBy,
  };
  if (mov.idempotencyKey) row.idempotency_key = mov.idempotencyKey;

  let insert = await supabaseAdmin
    .from('salon_inventory_movements')
    .insert(row)
    .select('id')
    .single();
  if (insert.error && ehColunaOuFuncaoAusente(insert.error) && row.idempotency_key) {
    // Migration pendente: grava sem a chave (dedupe por conteúdo acima).
    delete row.idempotency_key;
    insert = await supabaseAdmin
      .from('salon_inventory_movements')
      .insert(row)
      .select('id')
      .single();
  }
  if (insert.error) {
    if (insert.error.code === '23505') {
      // Corrida com a mesma chave: a outra execução venceu.
      return {
        ok: true,
        duplicate: true,
        inventoryId: mov.inventoryId,
        stockQty: saldoAtual,
        movementId: null,
      };
    }
    throw new EstoqueError(`Erro ao registrar movimentação: ${insert.error.message}`, 500);
  }
  const movementId = insert.data?.id ?? null;

  // Update condicional: só aplica se o saldo ainda é o que foi lido.
  const { data: updated, error: updErr } = await supabaseAdmin
    .from('salon_inventory')
    .update({ stock_qty: aplicado.valor.novoSaldo, updated_at: new Date().toISOString() })
    .eq('id', mov.inventoryId)
    .eq('stock_qty', saldoAtual)
    .select('id, stock_qty');
  if (updErr || !updated || updated.length === 0) {
    // Compensa: movimentação sem saldo aplicado não pode ficar gravada
    // (senão a reexecução seria dedupada sem nunca baixar).
    if (movementId) {
      await supabaseAdmin.from('salon_inventory_movements').delete().eq('id', movementId);
    }
    throw new EstoqueError(
      updErr
        ? `Erro ao atualizar saldo: ${updErr.message}`
        : 'Saldo alterado por outra operação ao mesmo tempo. Reexecute a baixa.',
      updErr ? 500 : 409,
      updErr ? undefined : 'SALDO_CONCORRENTE'
    );
  }

  return {
    ok: true,
    duplicate: false,
    inventoryId: mov.inventoryId,
    stockQty: aplicado.valor.novoSaldo,
    movementId,
  };
}

export async function registrarMovimentacaoEstoque(
  mov: MovimentacaoValidada,
  createdBy: string
): Promise<ResultadoMovimentacao> {
  const notes = [mov.notes, mov.motivo ? `Motivo: ${mov.motivo}` : null]
    .filter(Boolean)
    .join(' | ') || null;

  const rpc = await supabaseAdmin.rpc('registrar_movimentacao_estoque', {
    p_inventory_id: mov.inventoryId,
    p_type: mov.tipo,
    p_qty: mov.qty,
    p_appointment_id: mov.appointmentId,
    p_notes: notes,
    p_created_by: createdBy,
    p_unit_cost: mov.unitCost,
    p_idempotency_key: mov.idempotencyKey,
    p_permitir_saldo_negativo: mov.permitirSaldoNegativo,
  });

  let resultado: ResultadoMovimentacao;
  if (!rpc.error) {
    const data: any = rpc.data ?? {};
    if (data.error) {
      const status =
        data.code === 'SALDO_INSUFICIENTE' ? 409 : data.code === 'INVENTORY_NOT_FOUND' ? 404 : 400;
      throw new EstoqueError(String(data.error), status, data.code);
    }
    resultado = {
      ok: true,
      duplicate: data.duplicate === true,
      inventoryId: mov.inventoryId,
      stockQty: data.stock_qty != null ? Number(data.stock_qty) : null,
      movementId: data.movement_id ?? null,
    };
  } else if (ehColunaOuFuncaoAusente(rpc.error)) {
    resultado = await registrarViaFallback(mov, createdBy);
  } else {
    throw new EstoqueError(`Erro ao registrar movimentação: ${rpc.error.message}`, 500);
  }

  // Loja vinculada reflete o novo saldo já descontando reservas
  // pendentes (sync não ressuscita reservado). Falha de sync não
  // desfaz a baixa, mas é logada — o sync pré-checkout recalcula.
  try {
    await syncStoreProductsFromInventory(mov.inventoryId, resultado.stockQty);
  } catch (err) {
    console.error('[estoque-server] sync loja após movimentação falhou:', err);
  }
  return resultado;
}

/**
 * Trilha de alteração de preço (qty 0, type ADJUSTMENT): preço não muda
 * sem quem/quando/motivo em salon_inventory_movements. Idempotente por
 * chave quando informada.
 */
export async function registrarTrilhaPreco(params: {
  inventoryId: string;
  descricao: string;
  motivo: string;
  createdBy: string;
  idempotencyKey?: string | null;
}): Promise<void> {
  const row: Record<string, unknown> = {
    inventory_id: params.inventoryId,
    type: 'ADJUSTMENT',
    qty: 0,
    notes: `Preço: ${params.descricao} | Motivo: ${params.motivo}`,
    created_by: params.createdBy,
  };
  if (params.idempotencyKey) row.idempotency_key = params.idempotencyKey;
  let { error } = await supabaseAdmin.from('salon_inventory_movements').insert(row);
  if (error && ehColunaOuFuncaoAusente(error) && row.idempotency_key) {
    delete row.idempotency_key;
    ({ error } = await supabaseAdmin.from('salon_inventory_movements').insert(row));
  }
  if (error && error.code !== '23505') {
    throw new EstoqueError(`Erro ao registrar trilha de preço: ${error.message}`, 500);
  }
}

/** Ajuste de saldo vindo do cadastro: delta vira IN/ADJUSTMENT auditável. */
export function movimentacaoDeAjusteSaldo(params: {
  inventoryId: string;
  deltaSaldo: number;
  motivo: string;
}): MovimentacaoValidada {
  const delta = round3(params.deltaSaldo);
  return {
    inventoryId: params.inventoryId,
    tipo: delta > 0 ? 'IN' : 'ADJUSTMENT',
    qty: Math.abs(delta),
    appointmentId: null,
    notes: 'Ajuste de saldo pelo cadastro de estoque',
    unitCost: null,
    motivo: params.motivo,
    // Ajuste manual da gestão define o saldo-alvo: pode zerar/negativar
    // só se o alvo pedido era esse; o motivo fica registrado.
    permitirSaldoNegativo: true,
    idempotencyKey: null,
  };
}
