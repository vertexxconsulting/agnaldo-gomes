import { NextResponse } from 'next/server';
import { createHash } from 'node:crypto';
import { getSupabaseServerClient, getSupabaseServiceClient } from '@/lib/supabase/server';
import { ENVIO_DEFAULT, cotarFrete } from '@/lib/envios';
import { createOrUpdateAsaasCustomer, createAsaasPayment, AsaasPayment } from '@/lib/asaas';
import { expirarPedidosPendentes, syncInventoryToProductsBeforeCheckout } from '@/lib/salon-stock-sync';

/**
 * Checkout da LOJA.
 *
 * Segurança (auditoria fase 2):
 * - Preço NUNCA vem do corpo: `unit_price` enviado pelo cliente é ignorado.
 *   O servidor busca `products.price` (produto ativo, não afiliado ML),
 *   valida quantidade inteira > 0 e estoque (LOCAL_STOCK) e recalcula
 *   subtotal/total em centavos.
 * - Frete recalculado no servidor (cotarFrete: shipping_config + Melhor
 *   Envio; fallback valores fixos do servidor). Método desconhecido é
 *   REJEITADO (400) — nunca vira R$ 0. Só RETIRADA (e frete grátis da
 *   configuração da loja) pode custar R$ 0.
 * - Idempotência persistida em `orders.checkout_idempotency_key`
 *   (migration em sql_scripts/04_loja/supabase_migration_checkout_stock.sql):
 *   chave do cliente (header `Idempotency-Key` ou `body.idempotencyKey`,
 *   janela 24h) ou, sem chave, hash do pedido (janela 10 min — cobre
 *   duplo clique/retry). Duplicado devolve o pedido/link já criados, sem
 *   novo pedido, sem nova baixa de estoque e sem nova cobrança.
 * - Se a migration ainda NÃO rodou em produção, o código continua seguro:
 *   preço/estoque/frete já são validados aqui e passados prontos para a
 *   RPC antiga (que só grava o que recebe); apenas a dedupe persistida
 *   fica degradada (lookup/update da coluna falham e são ignorados com
 *   log). Com a migration, a RPC também recalcula tudo no banco.
 */

const isProd = process.env.NODE_ENV === 'production';

const MAX_LINES = 50;
const MAX_QTY_PER_ITEM = 999;
const CLIENT_KEY_WINDOW_MIN = 24 * 60;
const HASH_WINDOW_MIN = 10;
/** Pedido duplicado sem link há mais que isto: tenta gerar a cobrança de novo. */
const REGEN_LINK_AFTER_MS = 15_000;

type ShippingMethod = 'MOTOBOY' | 'CORREIOS' | 'JADLOG' | 'RETIRADA';

const round2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;
const toCents = (v: number) => Math.round(v * 100);

/**
 * Normaliza o método vindo do front (nomes de transportadora, sufixo
 * "(GRÁTIS)", "RETIRADA EM LOJA", "Motoboy / Retirada" do fallback).
 * Retorna null para desconhecido/vazio → rejeitar, nunca frete grátis.
 */
function normalizeShippingMethod(raw: unknown): ShippingMethod | null {
  const m = String(raw ?? '')
    .toUpperCase()
    .replace(/\(GR[ÁA]TIS\)/g, '')
    .trim();
  if (!m) return null;
  if (m.includes('MOTOBOY')) return 'MOTOBOY';
  if (m === 'RETIRADA' || m.startsWith('RETIRADA')) return 'RETIRADA';
  if (m.includes('JADLOG') || m.includes('PACKAGE')) return 'JADLOG';
  if (m.includes('CORREIOS') || m === 'PAC' || m === 'SEDEX' || m.startsWith('PAC ') || m.startsWith('SEDEX')) {
    return 'CORREIOS';
  }
  return null;
}

/** Frete pelo servidor: cotação real/config da loja; fallback fixo do servidor. */
async function serverShippingCost(params: {
  method: ShippingMethod;
  cepDigits: string;
  items: { product_id: string; quantity: number }[];
  subtotal: number;
}): Promise<number> {
  if (params.method === 'RETIRADA') return 0;
  try {
    const { opcoes } = await cotarFrete({
      cepDestino: params.cepDigits,
      items: params.items,
      subtotal: params.subtotal,
    });
    const match = opcoes.find((o) => o.metodo === params.method);
    if (match && Number.isFinite(match.preco) && match.preco >= 0) {
      return round2(match.preco);
    }
    // Método não cotado para este CEP (ex.: CORREIOS em CEP local só com
    // motoboy, ou JADLOG sem Melhor Envio configurado): rejeitar em vez
    // de inventar preço — o front sempre oferece o método cotado.
    throw Object.assign(new Error('Método de envio indisponível para este CEP.'), {
      status: 400,
      code: 'SHIPPING_METHOD_UNAVAILABLE',
    });
  } catch (err: any) {
    if (err?.code === 'SHIPPING_METHOD_UNAVAILABLE') throw err;
    // shipping_config/serviço indisponível: valores fixos DO SERVIDOR
    // (nunca do cliente, nunca R$ 0 para entrega).
    console.warn('[checkout] cotarFrete falhou, usando fallback do servidor:', err?.message);
    if (params.method === 'MOTOBOY') return round2(ENVIO_DEFAULT.valorMotoboy || 15.0);
    return round2(ENVIO_DEFAULT.valorCorreios || 28.5); // CORREIOS e JADLOG
  }
}

async function getClient() {
  try {
    return await getSupabaseServiceClient();
  } catch {
    // Sem service role: leitura de produtos ativos e RPC SECURITY DEFINER
    // ainda funcionam via anon; só a dedupe persistida fica degradada.
    console.warn('[checkout] SUPABASE_SERVICE_ROLE_KEY ausente; idempotência persistida degradada.');
    return getSupabaseServerClient();
  }
}

const isMissingColumnOrFn = (err: any) =>
  ['42703', '42883', 'PGRST202', 'PGRST204'].includes(err?.code) ||
  /checkout_idempotency_key|create_order_with_stock_check|schema cache/i.test(err?.message ?? '');

/** Busca pedido anterior com a mesma chave dentro da janela (best-effort). */
async function findExistingOrder(supabase: any, key: string, windowMin: number) {
  const since = new Date(Date.now() - windowMin * 60_000).toISOString();
  const query = (cols: string) =>
    supabase
      .from('orders')
      .select(cols)
      .eq('checkout_idempotency_key', key)
      .gte('created_at', since)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
  let { data, error } = await query(
    'id, status, total, shipping_cost, payment_link, created_at, customer_name, customer_email, customer_phone, customer_cpf'
  );
  if (error && /payment_link|customer_phone|customer_cpf|shipping_cost/.test(error.message ?? '')) {
    // Schema parcial: relê só com colunas essenciais.
    ({ data, error } = await query('id, status, total, created_at'));
  }
  if (error) {
    if (!isMissingColumnOrFn(error)) console.warn('[checkout] lookup idempotência:', error.message);
    return null;
  }
  return data;
}

/** Grava chave/link no pedido (best-effort; coluna pode não existir ainda). */
async function persistOrderMeta(supabase: any, orderId: string, patch: Record<string, unknown>) {
  const { error } = await supabase.from('orders').update(patch).eq('id', orderId);
  if (error && !isMissingColumnOrFn(error)) {
    console.warn('[checkout] persistOrderMeta:', error.message);
  }
  return error;
}

async function createPaymentLink(order: {
  id: string;
  total: number;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  customerCpf: string;
}): Promise<string | null> {
  const asaasCustomerId = await createOrUpdateAsaasCustomer({
    name: order.customerName || 'Cliente (Checkout)',
    cpfCnpj: order.customerCpf || '',
    email: order.customerEmail || '',
    phone: order.customerPhone || '',
  });
  if (!asaasCustomerId) throw new Error('Falha ao criar cliente no Asaas.');

  const dueDate = new Date();
  dueDate.setDate(dueDate.getDate() + 1);
  const chargePayload: AsaasPayment = {
    customer: asaasCustomerId,
    billingType: 'UNDEFINED',
    value: order.total,
    dueDate: dueDate.toISOString().split('T')[0],
    description: `Pedido ${order.id} - Loja Agnaldo Gomes`,
    externalReference: order.id,
  };
  const asaasCharge = await createAsaasPayment(chargePayload);
  return asaasCharge?.invoiceUrl ?? null;
}

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => null);
    if (!body || !Array.isArray(body.items) || body.items.length === 0) {
      return NextResponse.json({ error: 'Nenhum item enviado.' }, { status: 400 });
    }
    if (body.items.length > MAX_LINES) {
      return NextResponse.json({ error: 'Muitos itens no pedido.' }, { status: 400 });
    }
    const { cep, shippingMethod, customerName, customerEmail, customerPhone, customerCpf, shippingAddress } = body;

    // ── Itens: só product_id + quantity inteira > 0 (preço do corpo é ignorado) ──
    const qtyByProduct = new Map<string, number>();
    for (const item of body.items) {
      const productId = String(item?.product_id ?? item?.id ?? '').trim();
      const quantity = Number(item?.quantity);
      if (!productId || !Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QTY_PER_ITEM) {
        return NextResponse.json(
          { error: 'Item inválido: informe produto e quantidade inteira maior que zero.', code: 'INVALID_ITEM' },
          { status: 400 }
        );
      }
      qtyByProduct.set(productId, (qtyByProduct.get(productId) ?? 0) + quantity);
    }
    for (const qty of qtyByProduct.values()) {
      if (qty > MAX_QTY_PER_ITEM) {
        return NextResponse.json({ error: 'Quantidade excede o limite por item.', code: 'INVALID_ITEM' }, { status: 400 });
      }
    }
    const lines = [...qtyByProduct.entries()].map(([product_id, quantity]) => ({ product_id, quantity }));

    // ── Frete: método conhecido ou rejeita (nunca R$ 0 silencioso) ──
    const method = normalizeShippingMethod(shippingMethod);
    if (!method) {
      return NextResponse.json(
        { error: 'Método de envio inválido ou não selecionado.', code: 'INVALID_SHIPPING_METHOD' },
        { status: 400 }
      );
    }
    const cepDigits = String(cep ?? '').replace(/\D/g, '');
    if (method !== 'RETIRADA' && cepDigits.length !== 8) {
      return NextResponse.json({ error: 'CEP de entrega inválido.', code: 'INVALID_CEP' }, { status: 400 });
    }

    const supabase = await getClient();

    // Abandono expirado devolve a reserva antes de validar estoque
    // (fase 5; oportunista e limitado — o cron /api/cron/expirar-pedidos
    // faz a varredura completa). Falha aqui não bloqueia a venda: o
    // sync abaixo já desconta reservas ainda pendentes.
    try {
      await expirarPedidosPendentes({ maxPedidos: 20 });
    } catch (err: any) {
      console.warn('[checkout] expiração de pedidos pendentes falhou:', err?.message);
    }

    // Saldo do salão em tempo real antes de validar estoque
    // (disponível = saldo do salão − reservas pendentes)
    await syncInventoryToProductsBeforeCheckout(lines.map((l) => l.product_id));

    // ── Produtos do banco: preço, ativo, tipo e estoque são do servidor ──
    let products: any[] | null = null;
    {
      const withActive = await supabase
        .from('products')
        .select('id, name, price, stock_quantity, type, active')
        .in('id', lines.map((l) => l.product_id));
      if (!withActive.error) {
        products = withActive.data;
      } else {
        // Schema antigo sem `active`: relê sem a coluna (trata como ativo).
        const retry = await supabase
          .from('products')
          .select('id, name, price, stock_quantity, type')
          .in('id', lines.map((l) => l.product_id));
        if (retry.error) {
          console.error('[checkout] Erro ao buscar produtos:', retry.error.message);
          return NextResponse.json({ error: 'Erro ao processar pedido.' }, { status: 500 });
        }
        products = retry.data;
      }
    }
    const productById = new Map((products ?? []).map((p: any) => [String(p.id), p]));

    let subtotalCents = 0;
    const pricedItems = [];
    for (const line of lines) {
      const product = productById.get(line.product_id);
      if (!product || product.active === false) {
        return NextResponse.json(
          { error: 'Produto não encontrado ou indisponível.', code: 'PRODUCT_NOT_FOUND', productId: line.product_id },
          { status: 400 }
        );
      }
      if (product.type === 'AFFILIATE_ML') {
        return NextResponse.json(
          { error: 'Produtos do Mercado Livre são adquiridos diretamente na oferta externa.', code: 'AFFILIATE_PRODUCT', productId: product.id },
          { status: 400 }
        );
      }
      const unitPrice = round2(Number(product.price));
      if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
        return NextResponse.json(
          { error: `Produto sem preço válido: ${product.name}`, code: 'INVALID_PRICE', productId: product.id },
          { status: 400 }
        );
      }
      if (product.type === 'LOCAL_STOCK') {
        const available = Math.max(0, Math.floor(Number(product.stock_quantity ?? 0)));
        if (available < line.quantity) {
          return NextResponse.json(
            { error: `Estoque insuficiente para ${product.name}`, code: 'INSUFFICIENT_STOCK', productId: product.id, available, requested: line.quantity },
            { status: 409 }
          );
        }
      }
      subtotalCents += toCents(unitPrice) * line.quantity;
      pricedItems.push({
        product_id: line.product_id,
        quantity: line.quantity,
        unit_price: unitPrice,
        total_price: round2(unitPrice * line.quantity),
      });
    }
    const subtotal = subtotalCents / 100;

    const shippingCost = await serverShippingCost({ method, cepDigits, items: lines, subtotal });
    const total = (subtotalCents + toCents(shippingCost)) / 100;

    // ── Idempotência: chave do cliente ou hash do pedido ──
    const clientKeyRaw = request.headers.get('idempotency-key') || body.idempotencyKey || '';
    const clientKey = String(clientKeyRaw).trim().slice(0, 200);
    const windowMin = clientKey ? CLIENT_KEY_WINDOW_MIN : HASH_WINDOW_MIN;
    const idempotencyKey = clientKey
      ? `ck:${clientKey}`
      : `hash:${createHash('sha256')
          .update(
            JSON.stringify({
              items: pricedItems.map((i) => [i.product_id, i.quantity]),
              email: String(customerEmail ?? '').trim().toLowerCase(),
              cpf: String(customerCpf ?? '').replace(/\D/g, ''),
              phone: String(customerPhone ?? '').replace(/\D/g, ''),
              cep: cepDigits,
              method,
              total,
            })
          )
          .digest('hex')}`;

    const existing = await findExistingOrder(supabase, idempotencyKey, windowMin);
    if (existing) {
      if (existing.payment_link) {
        return NextResponse.json({
          success: true,
          duplicate: true,
          orderId: existing.id,
          shippingCost: Number(existing.shipping_cost ?? shippingCost),
          total: Number(existing.total ?? total),
          paymentUrl: existing.payment_link,
        });
      }
      const ageMs = Date.now() - new Date(existing.created_at).getTime();
      if (existing.status === 'PENDING_PAYMENT' && ageMs >= REGEN_LINK_AFTER_MS) {
        // Retry após falha do Asaas: gera a cobrança do MESMO pedido
        // (sem novo pedido/baixa). externalReference continua o orderId.
        try {
          const paymentUrl = await createPaymentLink({
            id: existing.id,
            total: Number(existing.total ?? total),
            customerName: existing.customer_name ?? customerName ?? '',
            customerEmail: existing.customer_email ?? customerEmail ?? '',
            customerPhone: existing.customer_phone ?? customerPhone ?? '',
            customerCpf: existing.customer_cpf ?? customerCpf ?? '',
          });
          if (paymentUrl) {
            await persistOrderMeta(supabase, existing.id, { payment_link: paymentUrl });
            return NextResponse.json({
              success: true,
              duplicate: true,
              orderId: existing.id,
              shippingCost: Number(existing.shipping_cost ?? shippingCost),
              total: Number(existing.total ?? total),
              paymentUrl,
            });
          }
        } catch (err: any) {
          console.warn('[checkout] Falha ao regenerar link do pedido duplicado:', err?.message);
        }
        if (isProd) {
          return NextResponse.json(
            { error: 'Sistema de pagamentos não está disponível no momento.', code: 'PAYMENT_UNAVAILABLE', orderId: existing.id },
            { status: 503 }
          );
        }
      }
      return NextResponse.json(
        { error: 'Pedido já está sendo processado. Aguarde alguns segundos.', code: 'CHECKOUT_IN_PROGRESS', orderId: existing.id },
        { status: 409 }
      );
    }

    // ── Criar pedido + baixar estoque (RPC transacional) ──
    // Valores passados já são do servidor; com a migration nova a RPC
    // recalcula preço/estoque/total no banco e ignora os do parâmetro.
    const orderId = crypto.randomUUID();
    const rpcParams: Record<string, unknown> = {
      p_order_id: orderId,
      p_customer_name: customerName || 'Cliente (Checkout)',
      p_customer_email: customerEmail || '',
      p_customer_phone: customerPhone || null,
      p_customer_cpf: customerCpf || null,
      p_shipping_cep: method === 'RETIRADA' ? cepDigits || '00000000' : cepDigits,
      p_shipping_address: shippingAddress?.address || body.address || '',
      p_shipping_number: shippingAddress?.number || '',
      p_shipping_complement: shippingAddress?.complement || null,
      p_shipping_neighborhood: shippingAddress?.neighborhood || '',
      p_shipping_city: shippingAddress?.city || '',
      p_shipping_state: shippingAddress?.state || '',
      p_shipping_method: method,
      p_shipping_cost: shippingCost,
      p_subtotal: subtotal,
      p_total: total,
      p_items: pricedItems,
    };

    let rpc = await supabase.rpc('create_order_with_stock_check', {
      ...rpcParams,
      p_idempotency_key: idempotencyKey,
      p_idempotency_window_minutes: windowMin,
    });
    if (rpc.error && isMissingColumnOrFn(rpc.error)) {
      // RPC antiga em produção (migration não rodou): mesma chamada sem os
      // parâmetros novos. Seguro porque preço/frete/estoque já foram
      // validados acima a partir do banco.
      console.warn('[checkout] RPC sem idempotência (migration pendente); usando assinatura antiga.');
      rpc = await supabase.rpc('create_order_with_stock_check', rpcParams);
    }

    if (rpc.error) {
      // Corrida de idempotência: outro checkout com a mesma chave venceu
      // (a RPC fez rollback da nossa baixa). Devolve o pedido vencedor.
      if (/CHECKOUT_DUPLICATE/.test(rpc.error.message ?? '')) {
        const dup = await findExistingOrder(supabase, idempotencyKey, windowMin);
        if (dup?.payment_link) {
          return NextResponse.json({
            success: true,
            duplicate: true,
            orderId: dup.id,
            shippingCost: Number(dup.shipping_cost ?? shippingCost),
            total: Number(dup.total ?? total),
            paymentUrl: dup.payment_link,
          });
        }
        return NextResponse.json(
          { error: 'Pedido já está sendo processado. Aguarde alguns segundos.', code: 'CHECKOUT_IN_PROGRESS', orderId: dup?.id ?? null },
          { status: 409 }
        );
      }
      console.error('[checkout] Erro RPC:', rpc.error.message);
      if (/INSUFFICIENT_STOCK|Estoque insuficiente/i.test(rpc.error.message ?? '')) {
        return NextResponse.json({ error: 'Estoque insuficiente para um dos itens.', code: 'INSUFFICIENT_STOCK' }, { status: 409 });
      }
      if (/PRODUCT_NOT_FOUND|Produto não encontrado/i.test(rpc.error.message ?? '')) {
        return NextResponse.json({ error: 'Produto não encontrado ou indisponível.', code: 'PRODUCT_NOT_FOUND' }, { status: 400 });
      }
      return NextResponse.json({ error: 'Erro ao processar pedido.' }, { status: 500 });
    }

    const rpcResult = rpc.data;
    if (rpcResult?.error) {
      const status = rpcResult.code === 'INSUFFICIENT_STOCK' ? 409 : 400;
      return NextResponse.json({ error: rpcResult.error, code: rpcResult.code }, { status });
    }

    // RPC nova detectou duplicado concorrente: devolve o pedido original.
    if (rpcResult?.duplicate && rpcResult.order_id && rpcResult.order_id !== orderId) {
      const dup = await findExistingOrder(supabase, idempotencyKey, windowMin);
      if (dup?.payment_link) {
        return NextResponse.json({
          success: true,
          duplicate: true,
          orderId: dup.id,
          shippingCost: Number(dup.shipping_cost ?? shippingCost),
          total: Number(dup.total ?? total),
          paymentUrl: dup.payment_link,
        });
      }
      return NextResponse.json(
        { error: 'Pedido já está sendo processado. Aguarde alguns segundos.', code: 'CHECKOUT_IN_PROGRESS', orderId: rpcResult.order_id },
        { status: 409 }
      );
    }

    // RPC antiga não grava a chave: persiste aqui (best-effort). Se a
    // coluna ainda não existe, a dedupe fica só no lookup de pedidos
    // criados após a migration — preço/estoque seguem protegidos.
    await persistOrderMeta(supabase, orderId, { checkout_idempotency_key: idempotencyKey });

    // ── Cobrança Asaas sobre o total recalculado ──
    try {
      const paymentUrl = await createPaymentLink({
        id: orderId,
        total,
        customerName: customerName || '',
        customerEmail: customerEmail || '',
        customerPhone: customerPhone || '',
        customerCpf: customerCpf || '',
      });
      if (!paymentUrl) throw new Error('Falha ao gerar o link de pagamento do Asaas.');
      await persistOrderMeta(supabase, orderId, { payment_link: paymentUrl });
      return NextResponse.json({ success: true, orderId, subtotal, shippingCost, total, paymentUrl });
    } catch (asaasError: any) {
      console.warn('[checkout] Erro na integração Asaas:', asaasError?.message);
    }

    if (isProd) {
      // Pedido fica PENDING_PAYMENT com a chave gravada: o retry do
      // cliente reaproveita o mesmo pedido e regenera o link (acima).
      return NextResponse.json(
        { error: 'Sistema de pagamentos não está disponível no momento.', code: 'PAYMENT_UNAVAILABLE', orderId },
        { status: 503 }
      );
    }

    return NextResponse.json({
      success: true,
      orderId,
      subtotal,
      shippingCost,
      total,
      paymentUrl: `/loja?status=success&order_id=${orderId}`,
      simulated: true,
    });
  } catch (error: any) {
    if (error?.status && error?.code) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    }
    console.error('[checkout] Erro interno:', error?.message);
    return NextResponse.json({ error: 'Erro interno ao processar checkout.' }, { status: 500 });
  }
}
