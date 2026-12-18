import { NextRequest, NextResponse } from 'next/server';
import Stripe from 'stripe';
import { getStripeConfig } from '@/lib/pagamentos-academy';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import {
  enrollStudent,
  consumeCoupon,
  revokeEnrollmentIfNoOtherPaid,
} from '@/lib/academy-payments-server';

/**
 * Webhook PRINCIPAL do Stripe (Academy).
 * A rota legada `/api/stripe/webhook` delega para este handler — o
 * consumo de cupom mora aqui (antes só existia lá, com metadata que
 * nenhum checkout gerava).
 *
 * Segurança (auditoria fase 2):
 * - Assinatura obrigatória; sem secret configurado = 500 (fail-closed).
 * - Matrícula SOMENTE com `payment_status === 'paid'` (sessão
 *   concluída com pagamento assíncrono pendente não libera; o evento
 *   `checkout.session.async_payment_succeeded` libera depois).
 * - Valor conferido contra o `payment_records` pendente do checkout.
 * - Cupom (`cupom_code`/`cupom_used` no metadata) consumido uma vez,
 *   na transição para pago, respeitando `max_uses`.
 * - Reembolso total revoga a matrícula se não houver outra compra
 *   válida; sessão expirada cancela o registro pendente.
 * - Idempotência sem queimar em erro: o evento só é registrado em
 *   `stripe_webhook_events` APÓS o processamento com sucesso; erro
 *   retorna 500 para o Stripe reenviar (reprocessamento é idempotente).
 */
/**
 * Máscara de PII para logs (auditoria fase 3): e-mail vira a***@dominio
 * e sequências longas de dígitos (telefone/documento) viram ***1234.
 * Mensagens de erro do Supabase/Stripe podem embutir e-mail do aluno,
 * então todo log de erro passa por aqui — nunca o objeto cru.
 */
function mascararPii(texto: string): string {
  return texto
    .replace(/[\w.+-]+@([\w-]+\.[\w.-]+)/g, (m, dominio) => `${m[0]}***@${dominio}`)
    .replace(/\+?\d[\d\s().-]{8,}\d/g, (m) => {
      const digitos = m.replace(/\D/g, '');
      return digitos.length >= 10 ? `***${digitos.slice(-4)}` : m;
    });
}

function erroMascarado(err: unknown): string {
  const msg =
    err instanceof Error
      ? err.message
      : typeof (err as { message?: unknown })?.message === 'string'
        ? String((err as { message: string }).message)
        : 'erro desconhecido';
  return mascararPii(msg);
}

export async function POST(req: NextRequest) {
  const body = await req.text();
  const signature = req.headers.get('stripe-signature');
  if (!signature) {
    return NextResponse.json({ error: 'Assinatura ausente' }, { status: 400 });
  }

  const cfg = await getStripeConfig();
  if (!cfg.secretKey) {
    console.error('[stripe-webhook] Stripe não configurado');
    return NextResponse.json({ error: 'Stripe não configurado' }, { status: 500 });
  }
  // Endpoints distintos no painel do Stripe têm secrets distintos: o
  // legado (/api/stripe/webhook, que delega para cá) pode usar
  // STRIPE_WEBHOOK_SECRET_LEGACY enquanto não é removido do painel.
  const webhookSecrets = [
    process.env.STRIPE_WEBHOOK_SECRET,
    process.env.STRIPE_WEBHOOK_SECRET_LEGACY,
  ].filter((s): s is string => Boolean(s));
  if (webhookSecrets.length === 0) {
    console.error('[stripe-webhook] STRIPE_WEBHOOK_SECRET não configurado');
    return NextResponse.json({ error: 'Webhook secret não configurado' }, { status: 500 });
  }

  const stripe = new Stripe(cfg.secretKey, { apiVersion: '2026-07-29.dahlia' as any });

  let event: Stripe.Event | null = null;
  for (const secret of webhookSecrets) {
    try {
      event = stripe.webhooks.constructEvent(body, signature, secret);
      break;
    } catch {
      /* tenta o próximo secret */
    }
  }
  if (!event) {
    console.error('[stripe-webhook] Falha na verificação de assinatura');
    return NextResponse.json({ error: 'Assinatura inválida' }, { status: 400 });
  }

  const supabase = await getSupabaseServiceClient();

  // Já processado com sucesso antes? (registro só existe pós-sucesso)
  const { data: processedEvent, error: processedError } = await supabase
    .from('stripe_webhook_events')
    .select('id')
    .eq('id', event.id)
    .maybeSingle();
  if (processedError) {
    console.error('[stripe-webhook] Erro ao consultar idempotência:', erroMascarado(processedError));
    return NextResponse.json({ error: 'Erro interno' }, { status: 500 });
  }
  if (processedEvent) {
    return NextResponse.json({ received: true, duplicate: true });
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded':
        await handleSessionPaid(supabase, event.data.object as Stripe.Checkout.Session);
        break;
      case 'checkout.session.async_payment_failed':
      case 'checkout.session.expired':
        await handleSessionNotPaid(supabase, event.data.object as Stripe.Checkout.Session, event.type);
        break;
      case 'charge.refunded':
        await handleChargeRefunded(supabase, event.data.object as Stripe.Charge);
        break;
      default:
        // Evento não tratado: sucesso (não pedir retry).
        break;
    }
  } catch (err) {
    // NÃO registra o evento: o Stripe reenvia e reprocessamos.
    console.error(`[stripe-webhook] Erro ao processar ${event.type} (${event.id}):`, erroMascarado(err));
    return NextResponse.json({ error: 'Erro ao processar evento' }, { status: 500 });
  }

  const { error: insertError } = await supabase
    .from('stripe_webhook_events')
    .insert({ id: event.id, type: event.type, created_at: new Date().toISOString() });
  if (insertError && insertError.code !== '23505') {
    // Processado mas não registrado: 500 força reenvio idempotente.
    console.error('[stripe-webhook] Erro ao registrar evento processado:', erroMascarado(insertError));
    return NextResponse.json({ error: 'Erro ao registrar evento' }, { status: 500 });
  }

  return NextResponse.json({ received: true });
}

async function handleSessionPaid(supabase: any, session: Stripe.Checkout.Session) {
  const metadata = session.metadata || {};
  if (metadata.sistema !== 'academy-ag') {
    console.log(`[stripe-webhook] Sessão ${session.id} fora da Academy; ignorando.`);
    return;
  }

  // Só matricula com pagamento efetivamente pago.
  if (session.payment_status !== 'paid') {
    console.warn(
      `[stripe-webhook] Sessão ${session.id} com payment_status=${session.payment_status}; NÃO matriculando.`
    );
    return;
  }

  const cursoId = metadata.curso_id || metadata.cursoId || '';
  const email = (metadata.email_aluno || metadata.emailAluno || session.customer_details?.email || '')
    .toLowerCase()
    .trim();
  const nome = metadata.nome_aluno || metadata.nomeAluno || session.customer_details?.name || 'Aluno';
  const cupomCode = String(metadata.cupom_code || metadata.cupom_used || '').trim().toUpperCase();
  const paymentId =
    typeof session.payment_intent === 'string' ? session.payment_intent : session.id;
  const amountBrl = session.amount_total ? session.amount_total / 100 : 0;

  if (!cursoId || (!metadata.user_id && !email)) {
    console.error(`[stripe-webhook] Sessão ${session.id} sem curso/aluno no metadata; ignorando.`);
    return;
  }

  // Registro pendente do checkout: confere o valor esperado.
  const { data: pendingRecord, error: pendingError } = await supabase
    .from('payment_records')
    .select('*')
    .eq('provider_session_id', session.id)
    .maybeSingle();
  if (pendingError) throw new Error(`Erro ao buscar payment_record: ${pendingError.message}`);

  if (pendingRecord && Math.abs(Number(pendingRecord.amount_brl) - amountBrl) > 0.01) {
    console.error(
      `[stripe-webhook] Valor divergente na sessão ${session.id}: pago=${amountBrl} esperado=${pendingRecord.amount_brl}. NÃO matriculando.`
    );
    return;
  }

  // Resolve o aluno: user_id do metadata > perfil pelo e-mail > cria conta.
  let userId: string | null = pendingRecord?.user_id || metadata.user_id || null;
  if (userId) {
    const { data: profile } = await supabase
      .from('profiles')
      .select('id')
      .eq('id', userId)
      .maybeSingle();
    if (!profile) userId = null;
  }
  if (!userId && email) {
    const { data: profile } = await supabase
      .from('profiles')
      .select('id')
      .ilike('email', email)
      .maybeSingle();
    userId = profile?.id || null;
  }
  if (!userId) {
    userId = await createStudentAccount(supabase, email, nome);
  }
  if (!userId) {
    throw new Error(`Não foi possível resolver/criar aluno para a sessão ${session.id}`);
  }

  // Transição para pago decide quem consome o cupom (uma vez só).
  let transitioned = false;
  const paymentPayload = {
    user_id: userId,
    course_id: cursoId,
    provider: 'stripe',
    provider_payment_id: paymentId,
    provider_session_id: session.id,
    amount_brl: amountBrl,
    currency: session.currency?.toUpperCase() || 'BRL',
    status: 'paid',
    metadata: {
      stripe_session_id: session.id,
      stripe_customer_id: typeof session.customer === 'string' ? session.customer : null,
      email_aluno: email,
      nome_aluno: nome,
      coupon_code: cupomCode || null,
    },
    paid_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  const existing =
    pendingRecord ||
    (
      await supabase
        .from('payment_records')
        .select('*')
        .eq('provider', 'stripe')
        .eq('provider_payment_id', paymentId)
        .maybeSingle()
    ).data;

  if (existing) {
    if (existing.status !== 'paid') {
      const { data: updated, error } = await supabase
        .from('payment_records')
        .update(paymentPayload)
        .eq('id', existing.id)
        .neq('status', 'paid')
        .select('id');
      if (error) throw new Error(`Erro ao atualizar payment_record: ${error.message}`);
      transitioned = Boolean(updated && updated.length > 0);
    }
  } else {
    const { error } = await supabase.from('payment_records').insert(paymentPayload);
    if (error && error.code !== '23505') {
      throw new Error(`Erro ao criar payment_record: ${error.message}`);
    }
    transitioned = !error;
  }

  await enrollStudent(supabase, userId, cursoId);

  if (transitioned && cupomCode) {
    const consumed = await consumeCoupon(supabase, cupomCode);
    if (!consumed) {
      console.warn(
        `[stripe-webhook] Cupom ${cupomCode} não consumido (esgotado?) na sessão ${session.id}.`
      );
    }
  }

  console.log(`[stripe-webhook] Matrícula liberada user=${userId} curso=${cursoId} sessão=${session.id}`);
}

/**
 * Cria conta do aluno com senha aleatória forte NÃO divulgada e
 * `must_change_password`; dispara e-mail de definição de senha
 * (recuperação Supabase). Nunca envia senha em texto puro.
 */
async function createStudentAccount(supabase: any, email: string, nome: string): Promise<string | null> {
  if (!email) return null;
  const { data: newUser, error } = await supabase.auth.admin.createUser({
    email,
    email_confirm: true,
    user_metadata: { role: 'STUDENT', full_name: nome },
    app_metadata: { role: 'STUDENT', must_change_password: true },
    password: `${crypto.randomUUID()}${crypto.randomUUID()}`,
  });
  if (error || !newUser?.user) {
    // Conta pode existir no Auth sem profile: tenta localizar.
    console.error('[stripe-webhook] Erro ao criar aluno:', erroMascarado(error));
    const { data: usersList } = await supabase.auth.admin.listUsers({ page: 1, perPage: 1000 });
    const found = usersList?.users?.find(
      (u: any) => (u.email || '').toLowerCase().trim() === email
    );
    if (!found) return null;
    await supabase
      .from('profiles')
      .upsert({ id: found.id, email, full_name: nome, role: 'STUDENT' }, { onConflict: 'id' });
    return found.id;
  }

  await supabase
    .from('profiles')
    .upsert(
      { id: newUser.user.id, email, full_name: nome, role: 'STUDENT' },
      { onConflict: 'id' }
    );

  // E-mail para definir a senha (link de recuperação do Supabase).
  try {
    const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || 'https://agnaldogomes.com.br';
    await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: `${siteUrl}/atualizar-senha`,
    });
  } catch (err) {
    console.warn('[stripe-webhook] Falha ao disparar e-mail de definição de senha:', erroMascarado(err));
  }

  return newUser.user.id;
}

async function handleSessionNotPaid(
  supabase: any,
  session: Stripe.Checkout.Session,
  eventType: string
) {
  // Nunca revoga matrícula aqui (sessão expirada/falha não pagou);
  // só fecha o registro pendente, se existir e não estiver pago.
  const { error } = await supabase
    .from('payment_records')
    .update({ status: 'cancelled', updated_at: new Date().toISOString() })
    .eq('provider_session_id', session.id)
    .eq('status', 'pending');
  if (error) throw new Error(`Erro ao cancelar payment_record (${eventType}): ${error.message}`);
}

async function handleChargeRefunded(supabase: any, charge: Stripe.Charge) {
  const paymentId =
    typeof charge.payment_intent === 'string' ? charge.payment_intent : null;
  if (!paymentId) {
    console.warn('[stripe-webhook] charge.refunded sem payment_intent; ignorando.');
    return;
  }

  const { data: record, error } = await supabase
    .from('payment_records')
    .select('*')
    .eq('provider', 'stripe')
    .eq('provider_payment_id', paymentId)
    .maybeSingle();
  if (error) throw new Error(`Erro ao buscar payment_record: ${error.message}`);
  if (!record) {
    console.warn(`[stripe-webhook] Reembolso sem payment_record (payment_intent=${paymentId}).`);
    return;
  }

  // Reembolso parcial não revoga acesso.
  const isFullRefund = charge.amount_refunded >= charge.amount;
  if (!isFullRefund) {
    console.warn(
      `[stripe-webhook] Reembolso parcial (${charge.amount_refunded}/${charge.amount}) no pagamento ${paymentId}; matrícula mantida.`
    );
    return;
  }

  const { error: updateError } = await supabase
    .from('payment_records')
    .update({ status: 'refunded', updated_at: new Date().toISOString() })
    .eq('id', record.id);
  if (updateError) throw new Error(`Erro ao marcar reembolso: ${updateError.message}`);

  if (record.user_id && record.course_id) {
    const revoked = await revokeEnrollmentIfNoOtherPaid(supabase, record.user_id, record.course_id);
    console.log(
      `[stripe-webhook] Reembolso ${paymentId}; matrícula ${revoked ? 'revogada' : 'mantida (outra compra válida)'}.`
    );
  }
}
