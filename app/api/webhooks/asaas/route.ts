import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { deductSalonInventoryForPaidOrder, devolverEstoquePedido } from '@/lib/salon-stock-sync';
import { getAsaasPayment } from '@/lib/asaas';
import {
  timingSafeEqualStr,
  getCoursePrice,
  enrollStudent,
  consumeCoupon,
  revokeEnrollmentIfNoOtherPaid,
} from '@/lib/academy-payments-server';

/**
 * Webhook do Asaas para LOJA e ACADEMY.
 *
 * Segurança (auditoria fase 2):
 * - Fail-closed: sem `ASAAS_WEBHOOK_TOKEN` configurado, nada é aceito
 *   (500). Token comparado em tempo constante.
 * - O payload nunca é fonte da verdade: o pagamento é RECONSULTADO na
 *   API do Asaas e status/valor/externalReference são conferidos
 *   antes de marcar pedido PAID/baixar estoque ou liberar matrícula.
 *   Falha na reconsulta = 502 para o Asaas reenviar.
 * - Academy: libera a matrícula de verdade (antes só logava), consome
 *   o cupom uma única vez (na transição pendente -> pago) e trata
 *   reembolso revogando só se não houver outra compra válida.
 * - Idempotência sem queimar em erro: transições condicionais no
 *   banco; erro de processamento retorna 5xx e o reenvio reprocessa
 *   de forma idempotente.
 */

const PAID_STATUSES = new Set(['RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH']);
const REFUND_EVENTS = new Set(['PAYMENT_REFUNDED', 'PAYMENT_CHARGEBACK_REQUESTED', 'PAYMENT_DELETED']);

function amountsMatch(a: number, b: number): boolean {
  return Math.abs(Number(a) - Number(b)) <= 0.01;
}

interface AcademyRef {
  userId: string | null;
  cursoId: string;
  cupomCode: string | null;
  email: string | null;
}

/**
 * Formato novo: `academy:{userId}:{cursoId}:{cupom|-}`
 * Legado (cobranças já emitidas): `academy-{cursoId}-{email}`
 */
function parseAcademyRef(ref: string): AcademyRef | null {
  if (ref.startsWith('academy:')) {
    const parts = ref.split(':');
    if (parts.length < 3 || !parts[1] || !parts[2]) return null;
    return {
      userId: parts[1],
      cursoId: parts[2],
      cupomCode: parts[3] && parts[3] !== '-' ? parts[3].toUpperCase() : null,
      email: null,
    };
  }
  if (ref.startsWith('academy-')) {
    const rest = ref.slice('academy-'.length);
    // cursoId é UUID (36 chars); o restante é "-{email}".
    const cursoId = rest.slice(0, 36);
    const email = rest.slice(37) || null;
    if (!cursoId) return null;
    return { userId: null, cursoId, cupomCode: null, email };
  }
  return null;
}

export async function POST(request: NextRequest) {
  // Fail-closed: sem token configurado, webhook não opera.
  const expectedToken = process.env.ASAAS_WEBHOOK_TOKEN;
  if (!expectedToken) {
    console.error('[asaas-webhook] ASAAS_WEBHOOK_TOKEN não configurado; recusando webhook.');
    return NextResponse.json({ error: 'Webhook não configurado' }, { status: 500 });
  }
  if (!timingSafeEqualStr(request.headers.get('asaas-access-token'), expectedToken)) {
    console.warn('[asaas-webhook] Token de autenticação inválido!');
    return NextResponse.json({ error: 'Token inválido' }, { status: 401 });
  }

  let payload: any;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: 'Body inválido' }, { status: 400 });
  }

  const event = String(payload?.event || '');
  const paymentId = String(payload?.payment?.id || '');
  if (!paymentId) {
    return NextResponse.json({ received: true, ignored: true, reason: 'missing_payment_id' });
  }

  const isPaidEvent = event === 'PAYMENT_RECEIVED' || event === 'PAYMENT_CONFIRMED';
  const isRefundEvent = REFUND_EVENTS.has(event);
  if (!isPaidEvent && !isRefundEvent) {
    return NextResponse.json({ received: true, ignored: true, event });
  }

  // Reconsulta na API do Asaas: status/valor/referência reais.
  let payment: Awaited<ReturnType<typeof getAsaasPayment>>;
  try {
    payment = await getAsaasPayment(paymentId);
  } catch (err) {
    console.error('[asaas-webhook] Falha ao reconsultar pagamento:', err);
    return NextResponse.json({ error: 'Falha ao reconsultar pagamento' }, { status: 502 });
  }

  const ref = String(payment.externalReference || '');
  if (!ref) {
    console.warn(`[asaas-webhook] Pagamento ${paymentId} sem externalReference; ignorando.`);
    return NextResponse.json({ received: true, ignored: true, reason: 'missing_external_reference' });
  }

  try {
    const supabase = await getSupabaseServiceClient();
    const academyRef = parseAcademyRef(ref);

    if (isRefundEvent) {
      return await handleRefund(supabase, payment, academyRef, event);
    }

    // Evento de pagamento: o status real precisa estar pago.
    if (!PAID_STATUSES.has(String(payment.status || '').toUpperCase())) {
      console.warn(
        `[asaas-webhook] Evento ${event} mas status real é ${payment.status} (pagamento ${paymentId}); ignorando.`
      );
      return NextResponse.json({ received: true, ignored: true, reason: 'status_not_paid' });
    }

    if (academyRef) {
      return await handleAcademyPaid(supabase, payment, academyRef);
    }
    return await handleLojaPaid(supabase, payment, ref);
  } catch (err) {
    // 5xx => Asaas reenvia; nada foi "queimado" (transições são condicionais).
    console.error('[asaas-webhook] Erro processando webhook:', err);
    return NextResponse.json({ error: 'Webhook processing error' }, { status: 500 });
  }
}

async function handleLojaPaid(supabase: any, payment: any, orderId: string) {
  const { data: order, error } = await supabase
    .from('orders')
    .select('id, status, total')
    .eq('id', orderId)
    .maybeSingle();
  if (error) throw new Error(`Erro ao buscar pedido: ${error.message}`);
  if (!order) {
    console.warn(`[asaas-webhook] Pedido não encontrado para ref: ${orderId}`);
    return NextResponse.json({ received: true, ignored: true, reason: 'order_not_found' });
  }

  if (!amountsMatch(payment.value, order.total)) {
    console.error(
      `[asaas-webhook] Valor divergente no pedido ${orderId}: pago=${payment.value} esperado=${order.total}. NÃO marcando PAID.`
    );
    return NextResponse.json({ received: true, ignored: true, reason: 'amount_mismatch' });
  }

  if (order.status !== 'PAID' && order.status !== 'DELIVERED' && order.status !== 'SHIPPED') {
    // Transição condicional: só um processamento marca PAID.
    const { data: updated, error: updateError } = await supabase
      .from('orders')
      .update({
        status: 'PAID',
        payment_id: payment.id,
        updated_at: new Date().toISOString(),
      })
      .eq('id', orderId)
      .eq('status', order.status)
      .select('id');
    if (updateError) throw new Error(`Erro ao atualizar pedido: ${updateError.message}`);
    if (updated && updated.length > 0) {
      console.log(`[asaas-webhook] Pedido ${orderId} atualizado para PAID.`);
    }
  }

  // Baixa de estoque é idempotente (marcador por pedido) — roda mesmo
  // em reenvio para cobrir crash entre marcar PAID e baixar estoque.
  await deductSalonInventoryForPaidOrder(orderId);
  return NextResponse.json({ received: true, success: true, type: 'loja' });
}

async function handleAcademyPaid(supabase: any, payment: any, ref: AcademyRef) {
  // Registro pendente criado no checkout é a fonte do valor esperado.
  const { data: record, error: recordError } = await supabase
    .from('payment_records')
    .select('*')
    .eq('provider', 'asaas')
    .eq('provider_payment_id', payment.id)
    .maybeSingle();
  if (recordError) throw new Error(`Erro ao buscar payment_record: ${recordError.message}`);

  let userId: string | null = record?.user_id || ref.userId;
  const cursoId: string = record?.course_id || ref.cursoId;
  const cupomCode: string | null =
    record?.metadata?.coupon_code || ref.cupomCode || null;

  if (!userId && ref.email) {
    const { data: profile } = await supabase
      .from('profiles')
      .select('id')
      .ilike('email', ref.email)
      .maybeSingle();
    userId = profile?.id || null;
  }
  if (!userId || !cursoId) {
    console.error(
      `[asaas-webhook] Academy: não foi possível resolver aluno/curso (pagamento ${payment.id}).`
    );
    return NextResponse.json({ received: true, ignored: true, reason: 'student_or_course_not_found' });
  }

  // Conferência de valor: registro pendente ou, no legado sem registro,
  // preço atual do curso (sem cupom conhecido, cobrança legada era pelo
  // valor que o cliente mandou — divergência aqui é sinal de alerta).
  let expected: number | null = record ? Number(record.amount_brl) : null;
  if (expected === null) {
    const coursePrice = await getCoursePrice(supabase, cursoId);
    expected = coursePrice?.price ?? null;
  }
  if (expected !== null && expected > 0 && !amountsMatch(payment.value, expected)) {
    console.error(
      `[asaas-webhook] Academy: valor divergente (pagamento ${payment.id}): pago=${payment.value} esperado=${expected}. NÃO liberando matrícula.`
    );
    return NextResponse.json({ received: true, ignored: true, reason: 'amount_mismatch' });
  }

  // Transição pendente -> pago (ou criação, no legado) decide quem
  // consome o cupom; reenvios não consomem de novo.
  let transitioned = false;
  if (record) {
    if (record.status !== 'paid') {
      const { data: updated, error } = await supabase
        .from('payment_records')
        .update({
          status: 'paid',
          amount_brl: payment.value,
          paid_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq('id', record.id)
        .neq('status', 'paid')
        .select('id');
      if (error) throw new Error(`Erro ao marcar payment_record como pago: ${error.message}`);
      transitioned = Boolean(updated && updated.length > 0);
    }
  } else {
    const { error } = await supabase.from('payment_records').insert({
      user_id: userId,
      course_id: cursoId,
      provider: 'asaas',
      provider_payment_id: payment.id,
      amount_brl: payment.value,
      currency: 'BRL',
      status: 'paid',
      paid_at: new Date().toISOString(),
      metadata: { coupon_code: cupomCode, source: 'asaas_webhook_legacy' },
    });
    if (error && error.code !== '23505') {
      throw new Error(`Erro ao criar payment_record: ${error.message}`);
    }
    transitioned = !error;
  }

  // Matrícula idempotente: roda em todo reenvio (cobre crash anterior).
  await enrollStudent(supabase, userId, cursoId);

  if (transitioned && cupomCode) {
    const consumed = await consumeCoupon(supabase, cupomCode);
    if (!consumed) {
      // Pagamento já confirmado com desconto: não revoga acesso por
      // cupom esgotado em corrida; apenas registra para auditoria.
      console.warn(
        `[asaas-webhook] Academy: cupom ${cupomCode} não consumido (esgotado?) no pagamento ${payment.id}.`
      );
    }
  }

  console.log(`[asaas-webhook] Academy: matrícula liberada user=${userId} curso=${cursoId}`);
  return NextResponse.json({ received: true, success: true, type: 'academy' });
}

async function handleRefund(supabase: any, payment: any, academyRef: AcademyRef | null, event: string) {
  if (!academyRef) {
    return await handleLojaRefund(supabase, payment, event);
  }

  const { data: record, error } = await supabase
    .from('payment_records')
    .select('*')
    .eq('provider', 'asaas')
    .eq('provider_payment_id', payment.id)
    .maybeSingle();
  if (error) throw new Error(`Erro ao buscar payment_record: ${error.message}`);
  if (!record) {
    console.warn(`[asaas-webhook] Academy: reembolso sem payment_record (pagamento ${payment.id}).`);
    return NextResponse.json({ received: true, ignored: true, reason: 'record_not_found' });
  }

  const { error: updateError } = await supabase
    .from('payment_records')
    .update({ status: 'refunded', updated_at: new Date().toISOString() })
    .eq('id', record.id);
  if (updateError) throw new Error(`Erro ao marcar reembolso: ${updateError.message}`);

  if (record.user_id && record.course_id) {
    const revoked = await revokeEnrollmentIfNoOtherPaid(supabase, record.user_id, record.course_id);
    console.log(
      `[asaas-webhook] Academy: reembolso ${payment.id}; matrícula ${revoked ? 'revogada' : 'mantida (outra compra válida)'}.`
    );
  }
  return NextResponse.json({ received: true, success: true, type: 'academy', refunded: true });
}

/**
 * Loja: cancelamento/estorno/chargeback devolve o estoque (fase 5).
 * Status real reconsultado é a fonte da verdade; transição condicional
 * de status decide quem devolve (devolverEstoquePedido também é
 * idempotente). Pedido SHIPPED/DELIVERED não devolve automático
 * (produto com o cliente — tratamento operacional manual) e estorno
 * parcial idem (não devolve o pedido inteiro por reembolso parcial).
 * Erro na devolução sobe: o Asaas reenvia e o retry refaz.
 */
async function handleLojaRefund(supabase: any, payment: any, event: string) {
  const orderId = String(payment.externalReference || '');
  const statusReal = String(payment.status || '').toUpperCase();
  const statusEstorno = new Set([
    'REFUNDED',
    'REFUND_REQUESTED',
    'CHARGEBACK_REQUESTED',
    'CHARGEBACK_DISPUTE',
    'DELETED',
  ]);
  if (event !== 'PAYMENT_DELETED' && !statusEstorno.has(statusReal)) {
    console.warn(
      `[asaas-webhook] Evento ${event} mas status real é ${payment.status} (pagamento ${payment.id}); não cancelando pedido.`
    );
    return NextResponse.json({ received: true, ignored: true, reason: 'status_not_refunded' });
  }

  const { data: order, error } = await supabase
    .from('orders')
    .select('id, status, total')
    .eq('id', orderId)
    .maybeSingle();
  if (error) throw new Error(`Erro ao buscar pedido p/ estorno: ${error.message}`);
  if (!order) {
    console.warn(`[asaas-webhook] Estorno sem pedido: ${orderId}`);
    return NextResponse.json({ received: true, ignored: true, reason: 'order_not_found' });
  }

  const refundedValue = Number(payment.refundedValue ?? payment.refundValue ?? NaN);
  if (
    event === 'PAYMENT_REFUNDED' &&
    Number.isFinite(refundedValue) &&
    refundedValue > 0 &&
    refundedValue < Number(order.total) - 0.01
  ) {
    console.warn(
      `[asaas-webhook] Estorno parcial no pedido ${orderId}: R$ ${refundedValue} de R$ ${order.total}; estoque NÃO devolvido automaticamente, requer ação manual.`
    );
    return NextResponse.json({ received: true, ignored: true, reason: 'partial_refund_manual' });
  }

  if (order.status === 'SHIPPED' || order.status === 'DELIVERED') {
    console.warn(
      `[asaas-webhook] Estorno de pedido ${order.status} ${orderId}; estoque não devolvido automaticamente.`
    );
    return NextResponse.json({ received: true, ignored: true, reason: 'order_already_shipped' });
  }

  if (order.status !== 'CANCELLED') {
    const { data: updated, error: updateError } = await supabase
      .from('orders')
      .update({ status: 'CANCELLED', updated_at: new Date().toISOString() })
      .eq('id', orderId)
      .eq('status', order.status)
      .select('id');
    if (updateError) throw new Error(`Erro ao cancelar pedido estornado: ${updateError.message}`);
    if (!updated || updated.length === 0) {
      // Estado mudou em corrida (ex.: virou PAID/SHIPPED): não devolve
      // às cegas; o reenvio reavalia com o estado novo.
      return NextResponse.json({ received: true, ignored: true, reason: 'order_state_changed' });
    }
  }

  const devolucao = await devolverEstoquePedido(orderId, `estorno Asaas (${event})`);
  console.log(
    `[asaas-webhook] Pedido ${orderId} cancelado por ${event}; estoque ${devolucao.duplicate ? 'já devolvido' : 'devolvido'}.`
  );
  return NextResponse.json({ received: true, success: true, type: 'loja', refunded: true });
}
