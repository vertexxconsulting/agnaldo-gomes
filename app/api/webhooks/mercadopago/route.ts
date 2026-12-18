import { NextRequest, NextResponse } from 'next/server';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { getMPConfigServer as getMPConfig } from '@/lib/pagamentos-studio-server';
import { deductSalonInventoryForPaidOrder, devolverEstoquePedido } from '@/lib/salon-stock-sync';

/**
 * Webhook do Mercado Pago para a LOJA.
 *
 * Fluxo:
 * 1. (Opcional, recomendado) Valida a assinatura `x-signature` quando
 *    MERCADOPAGO_WEBHOOK_SECRET está configurada — fail-closed nesse
 *    caso: assinatura ausente/inválida → 401, nada é processado.
 *    Sem a env, segue sem assinatura, mas o pagamento é SEMPRE
 *    reconsultado na API do MP (o corpo da notificação nunca é fonte
 *    de verdade para status/valor).
 * 2. Busca o payment na API do MP e localiza o pedido por
 *    external_reference (order.id) ou orders.payment_id.
 * 3. approved: confere transaction_amount (e moeda BRL) contra
 *    orders.total ANTES de marcar PAID/baixar estoque do salão.
 *    Divergência → não paga, log fica NÃO processado p/ revisão manual.
 * 4. Idempotência via mp_webhook_logs (UNIQUE payment_id):
 *    `processed_at` só é gravado após sucesso FINAL (PAID aplicado,
 *    cancelamento aplicado ou no-op terminal já aplicado). pending/
 *    in_process, erro de API, pedido não encontrado e divergência de
 *    valor NÃO queimam a idempotência — a próxima notificação do mesmo
 *    payment_id reprocessa normalmente.
 * 5. Transições guardadas por status: rejected/cancelled não des-paga
 *    pedido PAID; approved repetido é no-op.
 *
 * Env necessária p/ assinatura: MERCADOPAGO_WEBHOOK_SECRET (segredo da
 * configuração de webhooks no painel do Mercado Pago).
 */

const FINAL_FAILURE = new Set(['cancelled', 'rejected']);
const REFUND = new Set(['refunded', 'charged_back']);

function safeEqualHex(a: string, b: string): boolean {
  // Comparação em tempo constante; tamanhos diferentes → false sem vazar.
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Valida `x-signature: ts=...,v1=...` do MP.
 * Manifest: `id:{data.id};request-id:{x-request-id};ts:{ts};`
 * (data.id vem da query string da notificação; alfanumérico em minúsculas).
 */
function isValidMPSignature(request: NextRequest, dataId: string | null, secret: string): boolean {
  const signature = request.headers.get('x-signature') ?? '';
  const requestId = request.headers.get('x-request-id') ?? '';
  const parts = Object.fromEntries(
    signature.split(',').map((p) => {
      const [k, ...rest] = p.trim().split('=');
      return [k, rest.join('=')];
    })
  );
  const ts = parts.ts;
  const v1 = parts.v1;
  if (!ts || !v1 || !dataId) return false;

  const manifestId = /^[a-zA-Z0-9]+$/.test(dataId) ? dataId.toLowerCase() : dataId;
  const manifest = `id:${manifestId};request-id:${requestId};ts:${ts};`;
  const expected = createHmac('sha256', secret).update(manifest).digest('hex');
  return safeEqualHex(expected, v1.toLowerCase());
}

export async function POST(request: NextRequest) {
  let payload: any;
  try {
    payload = await request.json();
  } catch {
    payload = {};
  }
  const url = new URL(request.url);
  const topic = payload?.type || payload?.topic || url.searchParams.get('type') || url.searchParams.get('topic') || 'unknown';
  const paymentId =
    payload?.data?.id?.toString() ||
    payload?.['data.id']?.toString() ||
    url.searchParams.get('data.id') ||
    url.searchParams.get('id') ||
    payload?.id?.toString() ||
    null;

  // ── Assinatura (fail-closed apenas se o secret estiver configurado) ──
  const webhookSecret = process.env.MERCADOPAGO_WEBHOOK_SECRET;
  if (webhookSecret) {
    const dataIdForSignature = url.searchParams.get('data.id') || payload?.data?.id?.toString() || paymentId;
    if (!isValidMPSignature(request, dataIdForSignature, webhookSecret)) {
      console.warn(`[mp-webhook] Assinatura inválida/ausente (payment_id=${paymentId}); rejeitando.`);
      return NextResponse.json({ received: false, error: 'Assinatura inválida' }, { status: 401 });
    }
  } else {
    console.warn('[mp-webhook] MERCADOPAGO_WEBHOOK_SECRET não configurada; validando só pela reconsulta à API do MP.');
  }

  if (!paymentId || (!String(topic).includes('payment') && topic !== 'unknown')) {
    return NextResponse.json({ received: true, ignored: true });
  }

  const supabase = await getSupabaseServiceClient();

  // ── Idempotência: já processado com sucesso final → ignora ──
  // Falha ao ler/gravar o log (ex.: tabela ainda não migrada) não bloqueia
  // o processamento: as transições guardadas por status seguram a dedupe.
  let logAvailable = true;
  {
    const { data: existingLog, error } = await supabase
      .from('mp_webhook_logs')
      .select('id, processed_at')
      .eq('payment_id', paymentId)
      .maybeSingle();
    if (error) {
      logAvailable = false;
      console.warn('[mp-webhook] mp_webhook_logs indisponível:', error.message);
    } else if (existingLog?.processed_at) {
      return NextResponse.json({ received: true, duplicate: true });
    } else if (!existingLog) {
      const { error: insertError } = await supabase.from('mp_webhook_logs').insert({
        payment_id: paymentId,
        topic,
        action: payload?.action || null,
        payload,
      });
      if (insertError && insertError.code !== '23505') {
        // 23505 = outro worker inseriu primeiro; segue (transições são guardadas).
        logAvailable = false;
        console.warn('[mp-webhook] Erro ao registrar log:', insertError.message);
      }
    }
    // Log existente sem processed_at = tentativa anterior não-final: reprocessa.
  }

  const updateLog = async (patch: Record<string, unknown>) => {
    if (!logAvailable) return;
    const { error } = await supabase.from('mp_webhook_logs').update(patch).eq('payment_id', paymentId);
    if (error) console.warn('[mp-webhook] Erro ao atualizar log:', error.message);
  };
  /** Sucesso final: só aqui a idempotência é queimada. */
  const markProcessed = (status: string, orderId: string | null) =>
    updateLog({ status, order_id: orderId, error_message: null, processed_at: new Date().toISOString() });
  /** Não-final: registra o motivo, processed_at continua NULL. */
  const markPending = (status: string | null, orderId: string | null, errorMessage: string | null) =>
    updateLog({ status, order_id: orderId, error_message: errorMessage, processed_at: null });

  // ── Reconsultar o pagamento na API do MP (fonte de verdade) ──
  let mpPayment: any;
  try {
    const cfg = await getMPConfig();
    if (!cfg.ativo || !cfg.accessToken) {
      console.error('[mp-webhook] MP não configurado; notificação fica pendente p/ reprocesso.');
      await markPending(null, null, 'MP não configurado');
      return NextResponse.json({ received: true, error: 'MP não configurado' }, { status: 503 });
    }
    const res = await fetch(`https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`, {
      headers: { Authorization: `Bearer ${cfg.accessToken}` },
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      console.error(`[mp-webhook] Erro ao buscar payment ${paymentId}: ${res.status} ${text.slice(0, 200)}`);
      await markPending(null, null, `Falha ao consultar MP: HTTP ${res.status}`);
      // 5xx p/ o MP reenviar; 404 não melhora com retry imediato, mas
      // manter não-processado permite reprocesso manual/futuro.
      return NextResponse.json(
        { received: true, error: 'Falha ao consultar MP' },
        { status: res.status === 404 ? 200 : 502 }
      );
    }
    mpPayment = await res.json();
  } catch (err: any) {
    console.error('[mp-webhook] Exceção ao consultar MP:', err?.message);
    await markPending(null, null, `Exceção ao consultar MP: ${err?.message ?? 'desconhecida'}`);
    return NextResponse.json({ received: true, error: 'Exceção MP' }, { status: 502 });
  }

  const paymentStatus: string = mpPayment?.status ?? 'unknown';
  const externalReference: string | null = mpPayment?.external_reference ?? null;
  console.log(`[mp-webhook] Payment ${paymentId}: status=${paymentStatus}, external_reference=${externalReference}`);

  // ── Localizar o pedido ──
  let order: any = null;
  if (externalReference) {
    const { data } = await supabase
      .from('orders')
      .select('id, status, total, payment_id')
      .eq('id', externalReference)
      .maybeSingle();
    order = data;
  }
  if (!order) {
    const { data } = await supabase
      .from('orders')
      .select('id, status, total, payment_id')
      .eq('payment_id', paymentId)
      .maybeSingle();
    order = data;
  }

  if (!order) {
    // Pode ser pagamento de outro fluxo na mesma conta MP. Não queima a
    // idempotência: fica registrado p/ revisão e reprocesso se o pedido surgir.
    console.warn(`[mp-webhook] Nenhum pedido para payment ${paymentId} / ref ${externalReference}`);
    await markPending(paymentStatus, null, 'Pedido não encontrado');
    return NextResponse.json({ received: true, warning: 'Pedido não encontrado' });
  }
  if (externalReference && String(order.id) !== String(externalReference)) {
    console.error(`[mp-webhook] external_reference ${externalReference} não confere com pedido ${order.id}; não processando.`);
    await markPending(paymentStatus, order.id, 'external_reference divergente do pedido');
    return NextResponse.json({ received: true, warning: 'Referência divergente' });
  }

  try {
    if (paymentStatus === 'approved') {
      // ── Conferir valor pago vs total do pedido ANTES de PAID/baixa ──
      const paidAmount = Number(mpPayment?.transaction_amount);
      const orderTotal = Number(order.total);
      const currency = mpPayment?.currency_id;
      const amountOk =
        Number.isFinite(paidAmount) &&
        Number.isFinite(orderTotal) &&
        Math.abs(Math.round(paidAmount * 100) - Math.round(orderTotal * 100)) <= 1; // tolerância 1 centavo
      if (!amountOk || (currency && currency !== 'BRL')) {
        console.error(
          `[mp-webhook] Valor divergente no pedido ${order.id}: pago=${paidAmount} ${currency ?? ''}, total=${orderTotal}. NÃO marcando PAID.`
        );
        await markPending(
          paymentStatus,
          order.id,
          `AMOUNT_MISMATCH: pago=${paidAmount} ${currency ?? ''} total_pedido=${orderTotal}`
        );
        return NextResponse.json({ received: true, warning: 'Valor divergente; pedido não marcado como pago' });
      }

      if (order.status === 'PAID' || order.status === 'SHIPPED' || order.status === 'DELIVERED') {
        // Já aplicado (retry/concorrência): garante a baixa do salão
        // (idempotente) p/ cobrir crash entre PAID e baixa, e encerra.
        await deductSalonInventoryForPaidOrder(order.id);
        await markProcessed(paymentStatus, order.id);
        return NextResponse.json({ received: true, duplicate: true });
      }

      // Transição guardada: só quem mudar o status baixa o estoque do salão.
      const { data: updated, error: updateError } = await supabase
        .from('orders')
        .update({ status: 'PAID', payment_id: paymentId })
        .eq('id', order.id)
        .neq('status', 'PAID')
        .select('id');
      if (updateError) throw updateError;

      if (updated && updated.length > 0) {
        // Estoque da loja já baixou no checkout (RPC); aqui garante a
        // baixa idempotente do estoque do salão vinculado, se houver.
        await deductSalonInventoryForPaidOrder(order.id);
        console.log(`[mp-webhook] Pedido ${order.id} marcado como PAID (valor conferido).`);
      }
      await markProcessed(paymentStatus, order.id);
      return NextResponse.json({ received: true });
    }

    if (FINAL_FAILURE.has(paymentStatus)) {
      if (order.status === 'PAID') {
        // Tentativa recusada/cancelada não des-paga pedido já pago
        // (pode ser outro payment_id do mesmo pedido).
        console.warn(`[mp-webhook] Payment ${paymentStatus} ignorado: pedido ${order.id} já está PAID.`);
        await markProcessed(paymentStatus, order.id);
        return NextResponse.json({ received: true, ignored: true });
      }
      const { data: cancelled, error: updateError } = await supabase
        .from('orders')
        .update({ status: 'CANCELLED', payment_id: paymentId })
        .eq('id', order.id)
        .eq('status', 'PENDING_PAYMENT')
        .select('id');
      if (updateError) throw updateError;
      if ((cancelled && cancelled.length > 0) || order.status === 'CANCELLED') {
        // Devolve a reserva (idempotente); erro sobe p/ MP reenviar.
        await devolverEstoquePedido(order.id, `pagamento MP ${paymentStatus}`);
      }
      console.log(`[mp-webhook] Pedido ${order.id} CANCELLED (payment ${paymentStatus}), estoque devolvido.`);
      await markProcessed(paymentStatus, order.id);
      return NextResponse.json({ received: true });
    }

    if (REFUND.has(paymentStatus)) {
      // Estorno/chargeback: cancela mesmo se PAID e devolve o estoque
      // (fase 5). SHIPPED/DELIVERED não devolve automático (produto
      // com o cliente) e estorno parcial idem — ficam p/ ação manual,
      // sem queimar a idempotência como sucesso de devolução.
      const refundedAmount = Number(mpPayment?.transaction_amount_refunded ?? NaN);
      if (
        Number.isFinite(refundedAmount) &&
        refundedAmount > 0 &&
        refundedAmount < Number(order.total) - 0.01
      ) {
        console.warn(
          `[mp-webhook] Estorno parcial no pedido ${order.id}: R$ ${refundedAmount} de R$ ${order.total}; estoque não devolvido automaticamente.`
        );
        await markPending(paymentStatus, order.id, 'PARTIAL_REFUND_MANUAL');
        return NextResponse.json({ received: true, warning: 'Estorno parcial: ação manual' });
      }
      if (order.status === 'SHIPPED' || order.status === 'DELIVERED') {
        console.warn(
          `[mp-webhook] Estorno de pedido ${order.status} ${order.id}; estoque não devolvido automaticamente.`
        );
        await markPending(paymentStatus, order.id, 'REFUND_SHIPPED_MANUAL');
        return NextResponse.json({ received: true, warning: 'Pedido já enviado: ação manual' });
      }
      const { data: cancelled, error: updateError } = await supabase
        .from('orders')
        .update({ status: 'CANCELLED', payment_id: paymentId })
        .eq('id', order.id)
        .neq('status', 'CANCELLED')
        .select('id');
      if (updateError) throw updateError;
      if ((cancelled && cancelled.length > 0) || order.status === 'CANCELLED') {
        await devolverEstoquePedido(order.id, `estorno MP ${paymentStatus}`);
      }
      console.log(`[mp-webhook] Pedido ${order.id} CANCELLED (payment ${paymentStatus}), estoque devolvido.`);
      await markProcessed(paymentStatus, order.id);
      return NextResponse.json({ received: true });
    }

    // pending, in_process, authorized, etc.: NÃO é sucesso final.
    // processed_at fica NULL p/ a próxima notificação reprocessar.
    console.log(`[mp-webhook] Pedido ${order.id}: payment status=${paymentStatus}, aguardando.`);
    await markPending(paymentStatus, order.id, null);
    return NextResponse.json({ received: true, pending: true });
  } catch (err: any) {
    console.error('[mp-webhook] Erro ao processar pedido', order.id, ':', err?.message);
    await markPending(paymentStatus, order.id, err?.message || 'Erro desconhecido');
    // 500 p/ o MP reenviar a notificação.
    return NextResponse.json({ received: true, error: 'Erro ao processar' }, { status: 500 });
  }
}
