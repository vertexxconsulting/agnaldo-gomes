import { NextResponse } from 'next/server';
import Stripe from 'stripe';
import { createHash } from 'crypto';
import { getStripeConfig } from '@/lib/pagamentos-academy';
import { rateLimit, getRateLimitHeaders } from '@/lib/rate-limit';
import { getSupabaseServerClient, getSupabaseServiceClient } from '@/lib/supabase/server';
import {
  createOrUpdateAsaasCustomer,
  createAsaasPayment,
  scheduleAsaasInvoice,
  ASAAS_API_KEY,
} from '@/lib/asaas';
import {
  getCoursePrice,
  validateCoupon,
  consumeCoupon,
  enrollStudent,
  isEnrolled,
  isValidCpfCnpj,
  onlyDigits,
} from '@/lib/academy-payments-server';

/**
 * Checkout da Academy (Asaas p/ BR, Stripe p/ internacional).
 *
 * Segurança (auditoria fase 2):
 * - Exige sessão: o comprador é o usuário logado. Nome/e-mail vêm da
 *   conta/perfil; `valorBRL`, `emailAluno` e `nomeAluno` do body são
 *   IGNORADOS.
 * - Preço vem do banco (`courses.current_price ?? courses.price`) a
 *   partir do `cursoId`. Sem preço configurado = venda recusada
 *   (nada de fallback inventado).
 * - Cupom (`cupom_code`) é validado no servidor e só é CONSUMIDO após
 *   o pagamento confirmado (webhooks Asaas/Stripe), respeitando
 *   `max_uses`. Exceção: cupom de 100% (valor final zero) consome e
 *   matricula aqui, pois não há cobrança.
 * - Asaas: CPF real do aluno (perfil/metadata ou `cpf` informado no
 *   body, validado). Sem CPF válido, responde 422 `cpf_required` —
 *   nunca inventa documento.
 * - Grava `payment_records` pendente com valor esperado e cupom, para
 *   o webhook conferir valor/status antes de liberar a matrícula.
 */
export async function POST(req: Request) {
  const ip =
    req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    req.headers.get('x-real-ip') ||
    'unknown';

  const rlResult = rateLimit(ip, { maxRequests: 5, windowMs: 60_000, keyPrefix: 'checkout' });
  const headers = getRateLimitHeaders(rlResult);
  if (!rlResult.allowed) {
    return NextResponse.json(
      { error: 'Muitas requisições. Tente novamente em um minuto.' },
      { status: 429, headers }
    );
  }

  // 1. Exigir login (qualquer usuário autenticado pode comprar).
  const supabaseSession = await getSupabaseServerClient();
  const {
    data: { user },
  } = await supabaseSession.auth.getUser();
  if (!user || !user.email) {
    return NextResponse.json(
      { error: 'Faça login para concluir a compra.', code: 'login_required' },
      { status: 401, headers }
    );
  }

  let body: {
    cursoId?: string;
    courseId?: string;
    cupom_code?: string;
    cupomCode?: string;
    coupon?: string;
    country?: string;
    cpf?: string;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Body inválido' }, { status: 400, headers });
  }

  const cursoId = String(body?.cursoId ?? body?.courseId ?? '').trim();
  if (!cursoId) {
    return NextResponse.json({ error: 'cursoId não informado' }, { status: 400, headers });
  }
  const cupomCode = String(body?.cupom_code ?? body?.cupomCode ?? body?.coupon ?? '')
    .trim()
    .toUpperCase();
  const country = String(body?.country ?? 'BR').toUpperCase();

  const origin = req.headers.get('origin') || 'https://agnaldogomes.vercel.app';
  const successUrl = `${origin}/academy?inscrito=1&curso=${encodeURIComponent(cursoId)}`;

  try {
    const supabase = await getSupabaseServiceClient();

    // 2. Curso + preço do banco.
    const coursePrice = await getCoursePrice(supabase, cursoId);
    if (!coursePrice) {
      return NextResponse.json({ error: 'Curso não encontrado' }, { status: 404, headers });
    }
    const { course, price: precoCurso } = coursePrice;
    if (!precoCurso || precoCurso <= 0) {
      return NextResponse.json(
        { error: 'Este curso ainda não tem preço configurado para venda online.' },
        { status: 422, headers }
      );
    }
    const descricao = `Matrícula: ${String(course.title || 'Curso Academy AG')}`.slice(0, 124);

    // 3. Já matriculado: não cobrar de novo.
    if (await isEnrolled(supabase, user.id, cursoId)) {
      return NextResponse.json({ url: successUrl, alreadyEnrolled: true }, { headers });
    }

    // 4. Cupom validado no servidor (consumo só após pagamento).
    let valorFinal = precoCurso;
    if (cupomCode) {
      const validation = await validateCoupon(supabase, cupomCode, cursoId, precoCurso);
      if (!validation.ok) {
        return NextResponse.json({ error: validation.error || 'Cupom inválido.' }, { status: 400, headers });
      }
      valorFinal = validation.finalPrice;
    }

    // 5. Dados reais do aluno logado.
    const { data: profile } = await supabase
      .from('profiles')
      .select('*')
      .eq('id', user.id)
      .maybeSingle();
    const nomeAluno =
      String(profile?.full_name || user.user_metadata?.full_name || '').trim() || 'Aluno AG';
    const emailAluno = user.email;

    // 6. Cupom de 100%: sem cobrança, consome e matricula já.
    if (valorFinal <= 0) {
      if (!cupomCode || !(await consumeCoupon(supabase, cupomCode))) {
        return NextResponse.json(
          { error: 'Cupom atingiu o limite de usos.' },
          { status: 409, headers }
        );
      }
      await enrollStudent(supabase, user.id, cursoId);
      await supabase.from('payment_records').insert({
        user_id: user.id,
        course_id: cursoId,
        provider: 'coupon',
        provider_payment_id: `coupon-${cupomCode}-${user.id}-${cursoId}`,
        amount_brl: 0,
        currency: 'BRL',
        status: 'paid',
        paid_at: new Date().toISOString(),
        metadata: { coupon_code: cupomCode, original_price: precoCurso, source: 'academy_checkout' },
      });
      return NextResponse.json({ url: successUrl, free: true }, { headers });
    }

    const pendingRecord = {
      user_id: user.id,
      course_id: cursoId,
      amount_brl: valorFinal,
      currency: 'BRL',
      status: 'pending',
      metadata: {
        coupon_code: cupomCode || null,
        original_price: precoCurso,
        email_aluno: emailAluno,
        nome_aluno: nomeAluno,
        source: 'academy_checkout',
      },
    };

    // --- Fluxo Asaas (Brasil) ---
    if (country === 'BR') {
      if (!ASAAS_API_KEY || ASAAS_API_KEY.includes('sua_api_key')) {
        return NextResponse.json(
          { error: 'Pagamento via Asaas não configurado. Tente novamente mais tarde.' },
          { status: 503, headers }
        );
      }

      // CPF real: perfil (se a coluna existir), metadata ou informado agora.
      const cpfCandidato =
        onlyDigits(body?.cpf) ||
        onlyDigits(profile?.cpf || profile?.customer_cpf || profile?.documento) ||
        onlyDigits(user.user_metadata?.cpf as string | undefined);
      if (!isValidCpfCnpj(cpfCandidato)) {
        return NextResponse.json(
          {
            error: 'Informe um CPF válido para gerar a cobrança.',
            code: 'cpf_required',
          },
          { status: 422, headers }
        );
      }

      const asaasCustomerId = await createOrUpdateAsaasCustomer({
        name: nomeAluno,
        email: emailAluno,
        cpfCnpj: cpfCandidato,
        ...(profile?.phone ? { mobilePhone: onlyDigits(profile.phone) } : {}),
      });

      const dataVencimento = new Date();
      dataVencimento.setDate(dataVencimento.getDate() + 3);

      const payment = await createAsaasPayment({
        customer: asaasCustomerId,
        billingType: 'UNDEFINED',
        value: valorFinal,
        dueDate: dataVencimento.toISOString().split('T')[0],
        description: descricao,
        // Formato novo, parseável pelo webhook; o legado
        // `academy-{cursoId}-{email}` continua aceito lá.
        externalReference: `academy:${user.id}:${cursoId}:${cupomCode || '-'}`,
      });

      const { error: recordError } = await supabase.from('payment_records').insert({
        ...pendingRecord,
        provider: 'asaas',
        provider_payment_id: payment.id,
      });
      if (recordError) {
        // Webhook ainda resolve pela externalReference; só loga.
        console.error('[academy-checkout] Falha ao gravar payment_record pendente (Asaas):', recordError);
      }

      // Nota fiscal: só agenda com código municipal real configurado
      // (antes usava código inventado) e nunca bloqueia a cobrança.
      const nfseServiceId = process.env.ASAAS_NFSE_MUNICIPAL_SERVICE_ID;
      if (nfseServiceId) {
        try {
          await scheduleAsaasInvoice({
            payment: payment.id,
            type: 'NFS-E',
            updatePayment: false,
            municipalServiceId: nfseServiceId,
            municipalServiceCode: process.env.ASAAS_NFSE_MUNICIPAL_SERVICE_CODE || undefined,
            municipalServiceName: 'Cursos Online e Treinamentos',
          });
        } catch (err) {
          console.warn('[academy-checkout] Falha ao agendar NFS-e (cobrança mantida):', err);
        }
      }

      return NextResponse.json({ url: payment.invoiceUrl }, { headers });
    }

    // --- Fluxo Stripe (Internacional) ---
    let cfg = await getStripeConfig();
    if (!cfg || !cfg.secretKey) {
      try {
        const { getPaymentSettingsServer: getPaymentSettings } = await import('@/lib/payment-settings-server');
        const settings = await getPaymentSettings('stripe');
        if (settings.secret_key) {
          cfg = { publicKey: settings.publishable_key || '', secretKey: settings.secret_key, ativo: true };
        }
      } catch {
        /* mantém o cfg original */
      }
    }
    if (!cfg || !cfg.secretKey) {
      return NextResponse.json(
        { error: 'Pagamento internacional não configurado. Tente novamente mais tarde.' },
        { status: 503, headers }
      );
    }

    const stripe = new Stripe(cfg.secretKey, { apiVersion: '2026-07-29.dahlia' as any });

    // Idempotência real: mesma compra repetida em janela curta reaproveita
    // a sessão em vez de criar cobranças duplicadas.
    const bucket = Math.floor(Date.now() / (5 * 60_000));
    const idempotencyKey = createHash('sha256')
      .update(`academy-${user.id}-${cursoId}-${valorFinal}-${cupomCode}-${bucket}`)
      .digest('hex');

    const session = await stripe.checkout.sessions.create(
      {
        mode: 'payment',
        currency: 'brl',
        payment_method_types: ['card', 'pix'],
        line_items: [
          {
            price_data: {
              currency: 'brl',
              product_data: { name: descricao },
              unit_amount: Math.round(valorFinal * 100),
            },
            quantity: 1,
          },
        ],
        customer_email: emailAluno,
        success_url: successUrl,
        cancel_url: `${origin}/academy?cancelado=1`,
        metadata: {
          sistema: 'academy-ag',
          curso_id: cursoId,
          user_id: user.id,
          nome_aluno: nomeAluno,
          email_aluno: emailAluno,
          cupom_code: cupomCode,
          original_price: String(precoCurso),
          final_price: String(valorFinal),
        },
      },
      { idempotencyKey }
    );

    const { error: recordError } = await supabase.from('payment_records').insert({
      ...pendingRecord,
      provider: 'stripe',
      provider_payment_id:
        typeof session.payment_intent === 'string' ? session.payment_intent : session.id,
      provider_session_id: session.id,
    });
    if (recordError) {
      // Webhook ainda resolve pelo metadata da sessão; só loga.
      console.error('[academy-checkout] Falha ao gravar payment_record pendente (Stripe):', recordError);
    }

    return NextResponse.json({ url: session.url }, { headers });
  } catch (err) {
    console.error('[academy-checkout] Erro:', err);
    const msg = err instanceof Error ? err.message : 'Erro desconhecido';
    return NextResponse.json({ error: `Não foi possível iniciar o pagamento: ${msg}` }, { status: 500, headers });
  }
}
