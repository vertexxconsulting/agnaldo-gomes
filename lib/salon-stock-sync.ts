import { supabaseAdmin } from '@/lib/supabase-admin';
import { normalizeShopImageUrl } from '@/lib/shop-utils';
import { estoqueDisponivelLoja } from '@/lib/estoque-regras';

/**
 * Estoque da loja × estoque do salão (auditoria fase 5, frente B).
 *
 * Modelo de reserva:
 * - Checkout cria pedido PENDING_PAYMENT e a RPC baixa
 *   `products.stock_quantity` (reserva). O saldo do salão
 *   (`salon_inventory.stock_qty`) só baixa quando o pedido é PAID
 *   (trigger SQL e/ou deductSalonInventoryForPaidOrder, idempotente).
 * - Disponível na loja = saldo do salão − reservado em pedidos
 *   PENDING_PAYMENT. O sync antigo sobrescrevia stock_quantity com o
 *   saldo cheio do salão e ressuscitava unidade já reservada
 *   (oversell); agora todo sync desconta a reserva.
 * - Cancelamento/estorno/expiração devolve via devolverEstoquePedido:
 *   produto vinculado recalcula pelo sync (reserva some / salão volta
 *   com movimentação IN de trilha); produto LOCAL_STOCK sem vínculo
 *   recebe o incremento de volta. Idempotente por
 *   orders.stock_restored_at (migration fase 5) e, sem ela, pela
 *   transição de status de quem chama + marcador na movimentação.
 * - Pedido PENDING_PAYMENT abandonado expira (padrão 72h, env
 *   ORDER_PENDING_EXPIRY_HOURS) via expirarPedidosPendentes — cron
 *   /api/cron/expirar-pedidos e chamada oportunista no checkout.
 *   Pagamento que chegar depois da expiração ainda marca PAID nos
 *   webhooks e baixa o salão (sync recalcula o disponível).
 *
 * Erros de banco SOBEM (throw) para o chamador decidir retry — nada de
 * baixa/devolução falhar em silêncio como antes.
 */

const ehColunaAusente = (err: any): boolean =>
  ['42703', 'PGRST204'].includes(err?.code) ||
  /stock_restored_at|idempotency_key|schema cache/i.test(err?.message ?? '');

/** Quantidade reservada em pedidos PENDING_PAYMENT, por produto. */
export async function reservasPendentesPorProduto(
  productIds: string[]
): Promise<Map<string, number>> {
  const reservas = new Map<string, number>();
  const uniqueIds = Array.from(new Set(productIds.filter(Boolean)));
  if (uniqueIds.length === 0) return reservas;

  const { data: items, error } = await supabaseAdmin
    .from('order_items')
    .select('product_id, quantity, order_id')
    .in('product_id', uniqueIds);
  if (error) throw new Error(`Erro ao ler itens de pedidos p/ reserva: ${error.message}`);
  if (!items || items.length === 0) return reservas;

  const orderIds = Array.from(new Set(items.map((i) => i.order_id).filter(Boolean)));
  const pendentes = new Set<string>();
  for (let i = 0; i < orderIds.length; i += 200) {
    const { data: orders, error: ordErr } = await supabaseAdmin
      .from('orders')
      .select('id, status')
      .in('id', orderIds.slice(i, i + 200))
      .eq('status', 'PENDING_PAYMENT');
    if (ordErr) throw new Error(`Erro ao ler pedidos pendentes p/ reserva: ${ordErr.message}`);
    for (const o of orders ?? []) pendentes.add(o.id);
  }
  for (const item of items) {
    if (!pendentes.has(item.order_id)) continue;
    reservas.set(
      item.product_id,
      (reservas.get(item.product_id) ?? 0) + Math.max(0, Math.floor(Number(item.quantity) || 0))
    );
  }
  return reservas;
}

async function saldoSalao(inventoryId: string): Promise<number | null> {
  const { data, error } = await supabaseAdmin
    .from('salon_inventory')
    .select('stock_qty')
    .eq('id', inventoryId)
    .maybeSingle();
  if (error) throw new Error(`Erro ao ler saldo do salão: ${error.message}`);
  return data ? Number(data.stock_qty ?? 0) : null;
}

/**
 * Sincroniza `products.stock_quantity` dos produtos vinculados ao item
 * do salão: disponível = saldo do salão − reserva pendente (nunca o
 * saldo cheio). Opcionalmente preenche image_url vazia.
 */
export async function syncStoreProductsFromInventory(
  inventoryId: string,
  stockQty?: number | null,
  imageUrl?: string | null
): Promise<void> {
  if (!inventoryId) return;

  const { data: linked, error } = await supabaseAdmin
    .from('products')
    .select('id')
    .eq('salon_inventory_id', inventoryId)
    .eq('type', 'LOCAL_STOCK');
  if (error) throw new Error(`Erro ao buscar produtos vinculados: ${error.message}`);

  if (linked && linked.length > 0) {
    const saldo =
      stockQty != null && Number.isFinite(Number(stockQty))
        ? Number(stockQty)
        : await saldoSalao(inventoryId);
    if (saldo !== null) {
      const reservas = await reservasPendentesPorProduto(linked.map((p) => p.id));
      for (const prod of linked) {
        const disponivel = estoqueDisponivelLoja(saldo, reservas.get(prod.id) ?? 0);
        const { error: updErr } = await supabaseAdmin
          .from('products')
          .update({ stock_quantity: disponivel, updated_at: new Date().toISOString() })
          .eq('id', prod.id);
        if (updErr) throw new Error(`Erro ao sincronizar estoque da loja: ${updErr.message}`);
      }
    }
  }

  const cleanImg = normalizeShopImageUrl(imageUrl);
  if (cleanImg) {
    const { error: imgErr } = await supabaseAdmin
      .from('products')
      .update({ image_url: cleanImg, updated_at: new Date().toISOString() })
      .eq('salon_inventory_id', inventoryId)
      .eq('type', 'LOCAL_STOCK')
      .or('image_url.is.null,image_url.eq.');
    if (imgErr) console.warn('[salon-stock-sync] sync imagem falhou:', imgErr.message);
  }
}

/**
 * Antes de validar estoque no checkout, recalcula o disponível dos
 * produtos vinculados (saldo do salão − reservas pendentes de outros
 * pedidos). Não ressuscita unidade reservada.
 */
export async function syncInventoryToProductsBeforeCheckout(
  productIds: string[]
): Promise<void> {
  const uniqueIds = Array.from(new Set(productIds.filter(Boolean)));
  if (uniqueIds.length === 0) return;

  const { data: linkedProducts, error } = await supabaseAdmin
    .from('products')
    .select('id, salon_inventory_id, type')
    .in('id', uniqueIds)
    .eq('type', 'LOCAL_STOCK')
    .not('salon_inventory_id', 'is', null);
  if (error) throw new Error(`Erro ao buscar produtos vinculados: ${error.message}`);
  if (!linkedProducts || linkedProducts.length === 0) return;

  const invIds = Array.from(
    new Set(linkedProducts.map((p) => p.salon_inventory_id).filter(Boolean) as string[])
  );
  const { data: invRows, error: invErr } = await supabaseAdmin
    .from('salon_inventory')
    .select('id, stock_qty')
    .in('id', invIds);
  if (invErr) throw new Error(`Erro ao ler saldo do salão: ${invErr.message}`);
  const stockByInvId = new Map<string, number>(
    (invRows ?? []).map((row) => [row.id, Number(row.stock_qty ?? 0)])
  );
  const reservas = await reservasPendentesPorProduto(linkedProducts.map((p) => p.id));

  for (const prod of linkedProducts) {
    if (!prod.salon_inventory_id) continue;
    const saldo = stockByInvId.get(prod.salon_inventory_id);
    if (saldo === undefined) continue;
    const disponivel = estoqueDisponivelLoja(saldo, reservas.get(prod.id) ?? 0);
    const { error: updErr } = await supabaseAdmin
      .from('products')
      .update({ stock_quantity: disponivel, updated_at: new Date().toISOString() })
      .eq('id', prod.id);
    if (updErr) throw new Error(`Erro ao sincronizar estoque pré-checkout: ${updErr.message}`);
  }
}

/** Ajuste condicional de saldo com retry curto (sem RPC). */
async function ajustarSaldoSalao(inventoryId: string, delta: number): Promise<number> {
  for (let tentativa = 0; tentativa < 3; tentativa++) {
    const atual = await saldoSalao(inventoryId);
    if (atual === null) throw new Error(`Item de estoque ${inventoryId} não encontrado.`);
    const novo = Math.round((atual + delta) * 1000) / 1000;
    const { data, error } = await supabaseAdmin
      .from('salon_inventory')
      .update({ stock_qty: novo, updated_at: new Date().toISOString() })
      .eq('id', inventoryId)
      .eq('stock_qty', atual)
      .select('id');
    if (error) throw new Error(`Erro ao ajustar saldo do salão: ${error.message}`);
    if (data && data.length > 0) return novo;
  }
  throw new Error('Saldo do salão alterado por outra operação; tente novamente.');
}

async function ajustarEstoqueProdutoLoja(productId: string, delta: number): Promise<void> {
  for (let tentativa = 0; tentativa < 3; tentativa++) {
    const { data: prod, error } = await supabaseAdmin
      .from('products')
      .select('stock_quantity')
      .eq('id', productId)
      .maybeSingle();
    if (error) throw new Error(`Erro ao ler estoque da loja: ${error.message}`);
    if (!prod) return;
    const atual = Number(prod.stock_quantity ?? 0);
    const novo = Math.max(0, Math.floor(atual) + delta);
    const { data, error: updErr } = await supabaseAdmin
      .from('products')
      .update({ stock_quantity: novo, updated_at: new Date().toISOString() })
      .eq('id', productId)
      .eq('stock_quantity', prod.stock_quantity)
      .select('id');
    if (updErr) throw new Error(`Erro ao ajustar estoque da loja: ${updErr.message}`);
    if (data && data.length > 0) return;
  }
  throw new Error('Estoque da loja alterado por outra operação; tente novamente.');
}

async function inserirMovimentacaoLoja(
  row: Record<string, unknown>
): Promise<'inserida' | 'duplicada'> {
  let { error } = await supabaseAdmin.from('salon_inventory_movements').insert(row);
  if (error && ehColunaAusente(error) && row.idempotency_key) {
    const semChave = { ...row };
    delete semChave.idempotency_key;
    ({ error } = await supabaseAdmin.from('salon_inventory_movements').insert(semChave));
  }
  if (!error) return 'inserida';
  if (error.code === '23505') return 'duplicada';
  throw new Error(`Erro ao registrar movimentação da loja: ${error.message}`);
}

interface ItemPedidoAgrupado {
  productId: string;
  quantity: number;
  type: string | null;
  salonInventoryId: string | null;
}

async function itensDoPedido(orderId: string): Promise<ItemPedidoAgrupado[]> {
  const { data: orderItems, error } = await supabaseAdmin
    .from('order_items')
    .select('product_id, quantity')
    .eq('order_id', orderId);
  if (error) throw new Error(`Erro ao ler itens do pedido: ${error.message}`);
  const agrupado = new Map<string, number>();
  for (const item of orderItems ?? []) {
    if (!item.product_id || !item.quantity) continue;
    agrupado.set(item.product_id, (agrupado.get(item.product_id) ?? 0) + Number(item.quantity));
  }
  if (agrupado.size === 0) return [];
  const { data: products, error: prodErr } = await supabaseAdmin
    .from('products')
    .select('id, salon_inventory_id, type')
    .in('id', Array.from(agrupado.keys()));
  if (prodErr) throw new Error(`Erro ao ler produtos do pedido: ${prodErr.message}`);
  const porId = new Map((products ?? []).map((p) => [p.id, p]));
  return Array.from(agrupado.entries()).map(([productId, quantity]) => ({
    productId,
    quantity,
    type: porId.get(productId)?.type ?? null,
    salonInventoryId: porId.get(productId)?.salon_inventory_id ?? null,
  }));
}

/**
 * Saldo líquido já baixado do salão p/ este pedido+item:
 * soma OUT_SALE do pedido − soma IN de devolução do pedido.
 * Cobre o ciclo pagar → estornar (devolve) → pagar de novo (re-baixa)
 * sem depender de "existe marcador".
 */
async function saldoLiquidoBaixado(orderId: string, inventoryId: string): Promise<number> {
  const { data, error } = await supabaseAdmin
    .from('salon_inventory_movements')
    .select('type, qty, notes')
    .eq('inventory_id', inventoryId)
    .ilike('notes', `%Pedido: ${orderId}%`);
  if (error) throw new Error(`Erro ao conferir movimentações do pedido: ${error.message}`);
  let liquido = 0;
  for (const mov of data ?? []) {
    if (mov.type === 'OUT_SALE') liquido += Number(mov.qty ?? 0);
    else if (mov.type === 'IN' && String(mov.notes ?? '').includes('Devolução de estoque')) {
      liquido -= Number(mov.qty ?? 0);
    }
  }
  return Math.round(liquido * 1000) / 1000;
}

/**
 * Baixa no salão quando o pedido é PAID, idempotente por pedido+item
 * (marcador na nota e idempotency_key quando a migration rodou; o
 * trigger SQL antigo grava o mesmo marcador e esta função reconhece).
 * Erro sobe p/ o webhook responder 5xx e reprocessar.
 */
export async function deductSalonInventoryForPaidOrder(orderId: string): Promise<void> {
  if (!orderId) return;
  const itens = await itensDoPedido(orderId);
  const porInventario = new Map<string, number>();
  for (const item of itens) {
    if (item.type !== 'LOCAL_STOCK' || !item.salonInventoryId) continue;
    porInventario.set(
      item.salonInventoryId,
      (porInventario.get(item.salonInventoryId) ?? 0) + item.quantity
    );
  }

  // Pedido que volta a PAID depois de devolução pode ser devolvido de
  // novo num estorno futuro: limpa o claim (best-effort, coluna nova).
  {
    const { error } = await supabaseAdmin
      .from('orders')
      .update({ stock_restored_at: null })
      .eq('id', orderId)
      .not('stock_restored_at', 'is', null);
    if (error && !ehColunaAusente(error)) {
      console.warn('[salon-stock-sync] limpar stock_restored_at falhou:', error.message);
    }
  }

  for (const [inventoryId, qtyTotal] of porInventario) {
    const jaBaixado = await saldoLiquidoBaixado(orderId, inventoryId);
    const qty = Math.round((qtyTotal - jaBaixado) * 1000) / 1000;
    if (qty <= 0) {
      await syncStoreProductsFromInventory(inventoryId);
      continue;
    }

    const insercao = await inserirMovimentacaoLoja({
      inventory_id: inventoryId,
      type: 'OUT_SALE',
      qty,
      notes: `Venda Loja Virtual - Pedido: ${orderId}`,
      created_by: 'SISTEMA LOJA',
      // Chave inclui o já baixado: re-baixa após devolução é outra
      // movimentação; retry da mesma baixa repete a mesma chave.
      idempotency_key: `loja-pago:${orderId}:${inventoryId}:${jaBaixado}`,
    });
    if (insercao === 'duplicada') {
      await syncStoreProductsFromInventory(inventoryId);
      continue;
    }
    try {
      const novoSaldo = await ajustarSaldoSalao(inventoryId, -qty);
      if (novoSaldo < 0) {
        console.warn(
          `[salon-stock-sync] Pedido pago ${orderId} deixou saldo do salão negativo (${novoSaldo}) no item ${inventoryId}: conferir entrada de estoque.`
        );
      }
    } catch (err) {
      // Sem saldo aplicado, a movimentação não pode ficar: apaga p/ o
      // retry do webhook refazer a baixa inteira.
      await supabaseAdmin
        .from('salon_inventory_movements')
        .delete()
        .eq('idempotency_key', `loja-pago:${orderId}:${inventoryId}:${jaBaixado}`);
      throw err;
    }
    await syncStoreProductsFromInventory(inventoryId);
  }
}

export interface ResultadoDevolucao {
  devolvido: boolean;
  duplicate: boolean;
  itens: number;
}

/**
 * Devolve o estoque de um pedido cancelado/estornado/expirado.
 * Pré-condição: o pedido JÁ saiu de PENDING_PAYMENT (quem chama faz a
 * transição condicional de status e só o vencedor chama aqui) — assim
 * a reserva já não conta e o sync recalcula o disponível.
 * Idempotente: claim em orders.stock_restored_at (migration fase 5);
 * sem a coluna, marcador de movimentação protege o salão e o sync
 * absoluto protege o produto vinculado.
 */
export async function devolverEstoquePedido(
  orderId: string,
  motivo: string
): Promise<ResultadoDevolucao> {
  if (!orderId) return { devolvido: false, duplicate: false, itens: 0 };

  let claimFeito = false;
  {
    const { data, error } = await supabaseAdmin
      .from('orders')
      .update({ stock_restored_at: new Date().toISOString() })
      .eq('id', orderId)
      .is('stock_restored_at', null)
      .select('id');
    if (error) {
      if (!ehColunaAusente(error)) {
        throw new Error(`Erro ao reservar devolução do pedido: ${error.message}`);
      }
    } else if (!data || data.length === 0) {
      return { devolvido: false, duplicate: true, itens: 0 };
    } else {
      claimFeito = true;
    }
  }

  try {
    const itens = await itensDoPedido(orderId);
    let processados = 0;
    for (const item of itens) {
      if (item.type !== 'LOCAL_STOCK') continue;
      processados++;
      if (item.salonInventoryId) {
        const inventoryId = item.salonInventoryId;
        // Salão só recebe de volta o saldo líquido ainda baixado
        // (cancelamento de pendente não baixou salão: basta a reserva
        // sumir e o sync recalcular o disponível).
        const liquido = await saldoLiquidoBaixado(orderId, inventoryId);
        if (liquido > 0) {
          const insercao = await inserirMovimentacaoLoja({
            inventory_id: inventoryId,
            type: 'IN',
            qty: liquido,
            notes: `Devolução de estoque - Pedido: ${orderId} (${motivo})`,
            created_by: 'SISTEMA LOJA',
            idempotency_key: `loja-devolucao:${orderId}:${inventoryId}:${liquido}`,
          });
          if (insercao === 'inserida') {
            await ajustarSaldoSalao(inventoryId, liquido);
          }
        }
        await syncStoreProductsFromInventory(inventoryId);
      } else {
        // Sem vínculo com o salão: a reserva baixou stock_quantity no
        // checkout, então devolve incrementando.
        await ajustarEstoqueProdutoLoja(item.productId, Math.floor(item.quantity));
      }
    }
    return { devolvido: true, duplicate: false, itens: processados };
  } catch (err) {
    if (claimFeito) {
      // Libera o claim p/ retry (cron/webhook) refazer; salão e produto
      // vinculado são protegidos por marcador/sync absoluto.
      await supabaseAdmin
        .from('orders')
        .update({ stock_restored_at: null })
        .eq('id', orderId);
    }
    throw err;
  }
}

export function limiteExpiracaoHoras(): number {
  const bruto = Number(process.env.ORDER_PENDING_EXPIRY_HOURS);
  if (Number.isFinite(bruto) && bruto >= 1 && bruto <= 720) return bruto;
  return 72;
}

/**
 * Expira pedidos PENDING_PAYMENT abandonados (reserva volta) e
 * reconcilia cancelados recentes ainda sem devolução registrada.
 * Cada pedido é reivindicado por transição condicional de status —
 * execução simultânea não devolve 2x.
 */
export async function expirarPedidosPendentes(opts?: {
  limiteHoras?: number;
  maxPedidos?: number;
}): Promise<{ expirados: number; reconciliados: number; erros: string[] }> {
  const limiteHoras = opts?.limiteHoras ?? limiteExpiracaoHoras();
  const maxPedidos = Math.min(Math.max(opts?.maxPedidos ?? 50, 1), 200);
  const erros: string[] = [];
  let expirados = 0;
  let reconciliados = 0;

  const corte = new Date(Date.now() - limiteHoras * 3_600_000).toISOString();
  const { data: pendentes, error } = await supabaseAdmin
    .from('orders')
    .select('id, created_at')
    .eq('status', 'PENDING_PAYMENT')
    .lt('created_at', corte)
    .order('created_at', { ascending: true })
    .limit(maxPedidos);
  if (error) throw new Error(`Erro ao buscar pedidos pendentes expirados: ${error.message}`);

  for (const pedido of pendentes ?? []) {
    try {
      const { data: updated, error: updErr } = await supabaseAdmin
        .from('orders')
        .update({ status: 'CANCELLED', updated_at: new Date().toISOString() })
        .eq('id', pedido.id)
        .eq('status', 'PENDING_PAYMENT')
        .select('id');
      if (updErr) throw new Error(updErr.message);
      if (!updated || updated.length === 0) continue;
      await devolverEstoquePedido(
        pedido.id,
        `pedido pendente expirado após ${limiteHoras}h sem pagamento`
      );
      expirados++;
    } catch (err: any) {
      erros.push(`pedido ${pedido.id}: ${err?.message ?? err}`);
    }
  }

  // Reconciliação: cancelado recente sem devolução (cancelamento
  // manual no banco, webhook que caiu entre status e devolução).
  // Janela de 7 dias p/ não ressuscitar estoque de cancelamento antigo
  // já ajustado manualmente. Só roda com a coluna da migration.
  const desde = new Date(Date.now() - 7 * 24 * 3_600_000).toISOString();
  const { data: cancelados, error: cancErr } = await supabaseAdmin
    .from('orders')
    .select('id')
    .eq('status', 'CANCELLED')
    .is('stock_restored_at', null)
    .gte('updated_at', desde)
    .order('updated_at', { ascending: true })
    .limit(maxPedidos);
  if (cancErr) {
    if (!ehColunaAusente(cancErr)) erros.push(`reconciliação: ${cancErr.message}`);
  } else {
    for (const pedido of cancelados ?? []) {
      try {
        const res = await devolverEstoquePedido(pedido.id, 'reconciliação de pedido cancelado');
        if (res.devolvido) reconciliados++;
      } catch (err: any) {
        erros.push(`reconciliação pedido ${pedido.id}: ${err?.message ?? err}`);
      }
    }
  }

  return { expirados, reconciliados, erros };
}
