import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { enviarTexto } from '@/lib/evolution';
import {
  timingSafeEqualStr,
  enrollStudent,
  revokeEnrollmentIfNoOtherPaid,
} from '@/lib/academy-payments-server';

const ACADEMY_LOGIN_URL = 'https://academy.agnaldogomes.com/login';
const ACADEMY_RESET_URL = 'https://academy.agnaldogomes.com/esqueci-senha';
const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || 'https://agnaldogomes.com.br';

/**
 * Webhook da Hotmart para vendas de cursos.
 *
 * Segurança (auditoria fase 2):
 * - Hottok comparado em tempo constante; sem token configurado = recusa.
 * - SEM match de produto NÃO libera curso nenhum (antes caía no
 *   primeiro curso ativo do mapeamento): loga e retorna sem matricular
 *   nem criar usuário.
 * - Senha NUNCA em texto puro: usuário novo nasce com senha aleatória
 *   forte não divulgada + `must_change_password`, e recebe link de
 *   definição de senha (recuperação Supabase) por e-mail. Nada de
 *   senha no banco (`generated_password` gravado como NULL), no
 *   e-mail ou no WhatsApp.
 * - A RPC `process_hotmart_purchase` NÃO é mais chamada: ela fazia o
 *   fallback para o primeiro curso e gravava/enviava a senha em texto
 *   puro. A migração SQL corretiva acompanha esta frente para
 *   neutralizar as RPCs no banco e limpar senhas já gravadas.
 * - Reembolso/chargeback só revoga a matrícula se não houver outra
 *   compra paga válida do mesmo curso.
 */

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Extrai o telefone do comprador do payload da Hotmart (v2.0 e v1.0) */
function extrairTelefoneHotmart(body: any): string {
  const buyer = body?.data?.buyer || {};
  const ddi = String(buyer.checkout_phone_code || body?.phone_ddd || '').replace(/\D/g, '');
  const rawPhone = String(
    buyer.checkout_phone ||
      buyer.phone ||
      (body?.phone_local_code && body?.phone_number
        ? `${body.phone_local_code}${body.phone_number}`
        : '') ||
      body?.phone_number ||
      body?.phone ||
      ''
  ).replace(/\D/g, '');

  if (!rawPhone) return '';
  if (ddi && !rawPhone.startsWith(ddi) && rawPhone.length <= 11) {
    return `${ddi}${rawPhone}`;
  }
  return rawPhone;
}

/**
 * E-mail de boas-vindas via Resend. Para usuário novo, inclui o link
 * de DEFINIR SENHA (recuperação Supabase) — nunca a senha em si.
 */
async function enviarEmailAcessoAcademy(
  supabase: any,
  params: {
    email: string;
    nome: string;
    cursoTitulo: string;
    isNewUser: boolean;
    definePasswordUrl: string | null;
  }
): Promise<boolean> {
  let resendKey = process.env.RESEND_API_KEY || '';
  let fromAddr = process.env.RESEND_FROM_EMAIL || '';

  try {
    const { data: cfg } = await supabase
      .from('email_fwd_config')
      .select('resend_api_key, from_addr')
      .order('id', { ascending: true })
      .limit(1)
      .maybeSingle();
    if (cfg?.resend_api_key) resendKey = String(cfg.resend_api_key).trim();
    if (cfg?.from_addr) fromAddr = String(cfg.from_addr).trim();
  } catch {
    // fallback para variáveis de ambiente
  }

  if (!resendKey) return false;

  const rawFrom = fromAddr || 'contato@agnaldogomes.com';
  const formattedFrom = rawFrom.includes('<') ? rawFrom : `Agnaldo Gomes Academy <${rawFrom}>`;

  const nome = escapeHtml(params.nome);
  const cursoTitulo = escapeHtml(params.cursoTitulo);
  const email = escapeHtml(params.email);

  const blocoAcesso = params.isNewUser
    ? `<p style="margin:10px 0;font-size:15px;color:#f5f5f5;">Para acessar pela primeira vez, <strong>defina sua senha</strong> pelo botão abaixo. O link é pessoal e expira em pouco tempo; se expirar, peça um novo em <a href="${ACADEMY_RESET_URL}" style="color:#d4af37;text-decoration:underline;">Esqueci minha senha</a>.</p>`
    : `<p style="margin:10px 0;font-size:15px;color:#f5f5f5;"><strong>Senha:</strong> utilize a senha que você já usa na plataforma (ou redefina em <a href="${ACADEMY_RESET_URL}" style="color:#d4af37;text-decoration:underline;">Esqueci minha senha</a>).</p>`;

  const ctaUrl =
    params.isNewUser && params.definePasswordUrl ? params.definePasswordUrl : ACADEMY_LOGIN_URL;
  const ctaLabel =
    params.isNewUser && params.definePasswordUrl
      ? 'Definir minha senha e acessar'
      : 'Acessar Área do Aluno';

  const html = `
    <div style="font-family:Arial,Helvetica,sans-serif;max-width:580px;margin:0 auto;background:#0d0d0d;color:#f5f5f5;padding:36px 28px;border-radius:16px;border:1px solid #2a2416;">
      <div style="text-align:center;margin-bottom:24px;">
        <span style="display:inline-block;padding:4px 12px;border-radius:999px;background:#1f1a0e;color:#d4af37;font-size:11px;font-weight:bold;letter-spacing:1.5px;text-transform:uppercase;">Acesso Liberado</span>
        <h1 style="color:#ffffff;font-size:24px;margin:14px 0 6px;">Bem-vindo(a) à Agnaldo Gomes Academy!</h1>
        <p style="color:#b3b3b3;font-size:14px;margin:0;">Sua compra foi confirmada com sucesso.</p>
      </div>
      <p style="font-size:15px;line-height:1.6;color:#e5e5e5;">Olá, <strong>${nome}</strong>!</p>
      <p style="font-size:15px;line-height:1.6;color:#e5e5e5;">Seu acesso ao curso <strong style="color:#d4af37;">${cursoTitulo}</strong> já está liberado na nossa plataforma.</p>
      <div style="background:#161616;padding:20px;border-radius:12px;border-left:4px solid #d4af37;margin:24px 0;">
        <p style="margin:0 0 10px;font-size:12px;text-transform:uppercase;letter-spacing:1px;color:#d4af37;font-weight:bold;">Seus Dados de Acesso</p>
        <p style="margin:10px 0;font-size:15px;color:#f5f5f5;"><strong>Login (E-mail):</strong> ${email}</p>
        ${blocoAcesso}
      </div>
      <div style="text-align:center;margin:28px 0;">
        <a href="${ctaUrl}" style="display:inline-block;background:#d4af37;color:#0a0a0a;text-decoration:none;font-weight:bold;font-size:15px;padding:14px 32px;border-radius:10px;">${ctaLabel}</a>
      </div>
      <hr style="border:none;border-top:1px solid #222;margin:28px 0 16px;" />
      <p style="font-size:12px;color:#737373;text-align:center;margin:0;">Agnaldo Gomes Academy &bull; Dúvidas? Basta responder a este e-mail.</p>
    </div>
  `;

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: formattedFrom,
        to: [params.email],
        subject: `Seu acesso chegou: ${params.cursoTitulo}`,
        html,
      }),
    });
    return res.ok;
  } catch (err) {
    console.warn('[hotmart-webhook] Aviso ao enviar e-mail Resend:', err);
    return false;
  }
}

const ADMIN_ROLES = ['admin', 'studio_admin', 'academy_admin', 'loja_admin'];

export async function POST(req: NextRequest) {
  let body: any = {};
  try {
    const rawBody = await req.text();
    const contentType = req.headers.get('content-type') || '';
    if (contentType.includes('application/x-www-form-urlencoded')) {
      body = Object.fromEntries(new URLSearchParams(rawBody).entries());
    } else {
      body = JSON.parse(rawBody);
    }
  } catch {
    return NextResponse.json({ error: 'Body inválido' }, { status: 400 });
  }

  const expectedToken = process.env.HOTMART_WEBHOOK_TOKEN;
  const hottok = req.headers.get('x-hotmart-hottok') || body.hottok;
  if (!expectedToken || !timingSafeEqualStr(hottok, expectedToken)) {
    return NextResponse.json({ error: 'Token inválido ou não configurado' }, { status: 403 });
  }

  const transactionId = String(
    body.data?.purchase?.transaction ||
      body.transaction ||
      body.data?.subscription?.subscriber?.code ||
      ''
  );
  const eventType = String(body.event || body.status || '').toUpperCase().trim();

  const candidatosProduto = [
    body.data?.product?.id,
    body.data?.product?.ucode,
    body.data?.offer?.code,
    body.data?.purchase?.offer?.code,
    body.prod,
    body.ucode,
    body.off,
    body.product_id,
    body.offer_code,
  ]
    .filter(
      (v) =>
        v !== undefined && v !== null && String(v).trim() !== '' && String(v) !== 'undefined' && String(v) !== 'null'
    )
    .map((v) => String(v).trim());

  const isApprovedEvent = [
    'PURCHASE_APPROVED',
    'APPROVED',
    'PURCHASE_COMPLETE',
    'PURCHASE_COMPLETED',
    'COMPLETED',
  ].includes(eventType);

  const isRevokedEvent = [
    'PURCHASE_REFUNDED',
    'PURCHASE_CHARGEBACK',
    'PURCHASE_CANCELED',
    'REFUNDED',
    'CHARGEBACK',
    'CANCELED',
  ].includes(eventType);

  try {
    const supabase = await getSupabaseServiceClient();

    if (isApprovedEvent) {
      return await handleApproved(supabase, body, {
        transactionId,
        eventType,
        candidatosProduto,
      });
    }

    if (isRevokedEvent) {
      return await handleRevoked(supabase, { transactionId, eventType });
    }

    return NextResponse.json({ received: true, event: eventType, ignored: true });
  } catch (err) {
    console.error('[hotmart-webhook] Erro ao processar:', err);
    return NextResponse.json({ error: 'Erro ao processar webhook' }, { status: 500 });
  }
}

/**
 * Resolve o curso SOMENTE por match real: parâmetro customizado com
 * UUID de curso existente, mapeamento Hotmart ativo ou colunas
 * hotmart_* do próprio curso. Sem match = null (nunca "primeiro curso").
 */
async function resolveCourse(
  supabase: any,
  customCourseId: string | null,
  candidatosProduto: string[]
): Promise<{ id: string; title: string } | null> {
  if (customCourseId) {
    const { data } = await supabase
      .from('courses')
      .select('id, title')
      .eq('id', customCourseId)
      .maybeSingle();
    if (data) return data;
    console.warn(`[hotmart-webhook] curso_id customizado ${customCourseId} não existe; tentando mapeamento.`);
  }

  if (candidatosProduto.length === 0) return null;
  const candidatosLower = candidatosProduto.map((c) => c.toLowerCase());

  const { data: mappings } = await supabase
    .from('hotmart_product_mapping')
    .select('course_id, hotmart_product_id, hotmart_offer_id')
    .eq('active', true);
  const matched = (mappings || []).find((m: any) => {
    const prodId = (m.hotmart_product_id || '').toLowerCase().trim();
    const offerId = (m.hotmart_offer_id || '').toLowerCase().trim();
    return (prodId && candidatosLower.includes(prodId)) || (offerId && candidatosLower.includes(offerId));
  });
  if (matched?.course_id) {
    const { data } = await supabase
      .from('courses')
      .select('id, title')
      .eq('id', matched.course_id)
      .maybeSingle();
    if (data) return data;
  }

  // Colunas hotmart_* no próprio curso (podem não existir em bases antigas).
  const { data: courses, error } = await supabase
    .from('courses')
    .select('id, title, hotmart_product_id, hotmart_offer_id');
  if (!error && courses) {
    const found = courses.find((c: any) => {
      const prodId = (c.hotmart_product_id || '').toLowerCase().trim();
      const offerId = (c.hotmart_offer_id || '').toLowerCase().trim();
      return (prodId && candidatosLower.includes(prodId)) || (offerId && candidatosLower.includes(offerId));
    });
    if (found) return { id: found.id, title: found.title };
  }

  return null;
}

async function handleApproved(
  supabase: any,
  body: any,
  ctx: { transactionId: string; eventType: string; candidatosProduto: string[] }
) {
  const { transactionId, eventType, candidatosProduto } = ctx;
  const email = (body.data?.buyer?.email || body.email || '').toLowerCase().trim();
  const nome = body.data?.buyer?.first_name
    ? `${body.data?.buyer?.first_name} ${body.data?.buyer?.last_name || ''}`.trim()
    : body.data?.buyer?.name || body.name || 'Aluno Hotmart';
  const telefone = extrairTelefoneHotmart(body);

  if (!email) {
    return NextResponse.json({ error: 'E-mail do comprador não informado no payload' }, { status: 400 });
  }
  if (!transactionId) {
    console.error('[hotmart-webhook] Compra aprovada sem transaction id; ignorando.');
    return NextResponse.json({ received: true, ignored: true, reason: 'missing_transaction_id' });
  }

  const customParam =
    body.data?.purchase?.custom_parameter ||
    body.data?.purchase?.origin?.sck ||
    body.data?.purchase?.origin?.xcod ||
    body.sck ||
    body.xcod ||
    body.curso_id;
  const customCourseId =
    customParam &&
    typeof customParam === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(customParam.trim())
      ? customParam.trim()
      : null;

  // 1. Curso primeiro: sem match, NÃO cria usuário nem matricula.
  const course = await resolveCourse(supabase, customCourseId, candidatosProduto);
  if (!course) {
    console.error(
      `[hotmart-webhook] SEM MATCH de produto (tx=${transactionId}, candidatos=${JSON.stringify(candidatosProduto)}). Nenhum curso liberado — conferir hotmart_product_mapping.`
    );
    await supabase.from('hotmart_webhook_events').upsert(
      {
        transaction_id: transactionId,
        event_type: eventType,
        hottok_used: '***',
        buyer_email: email,
        product_id: candidatosProduto[0] || 'hotmart_sem_match',
      },
      { onConflict: 'transaction_id' }
    );
    return NextResponse.json({
      received: true,
      ignored: true,
      reason: 'no_product_match',
      transaction_id: transactionId,
    });
  }
  const cursoId = course.id;
  const cursoTitulo = course.title || 'Curso Agnaldo Gomes Academy';

  const price = body.data?.purchase?.price?.value ?? body.data?.purchase?.price ?? body.price ?? 0;
  const amountBrl = isNaN(Number(price)) ? 0 : Number(price);

  // 2. Usuário: existente ou novo com senha aleatória não divulgada.
  const { data: existingProfile } = await supabase
    .from('profiles')
    .select('id, role, full_name')
    .ilike('email', email)
    .maybeSingle();

  let userId: string | null = existingProfile?.id || null;
  let isNewUser = false;

  if (!userId) {
    const { data: newUser, error: createError } = await supabase.auth.admin.createUser({
      email,
      email_confirm: true,
      user_metadata: { role: 'STUDENT', full_name: nome, phone: telefone || undefined, origin: 'hotmart' },
      app_metadata: { role: 'STUDENT', must_change_password: true },
      password: `${crypto.randomUUID()}${crypto.randomUUID()}`,
    });

    if (createError || !newUser?.user) {
      // Pode existir no Auth sem profile.
      const { data: usersList } = await supabase.auth.admin.listUsers({ page: 1, perPage: 1000 });
      const found = usersList?.users?.find((u: any) => (u.email || '').toLowerCase().trim() === email);
      if (!found) {
        console.error('[hotmart-webhook] Erro ao criar/localizar usuário:', createError);
        return NextResponse.json(
          { error: 'Falha ao criar usuário' },
          { status: 500 }
        );
      }
      userId = found.id;
    } else {
      userId = newUser.user.id;
      isNewUser = true;
    }
  }

  if (!userId) {
    return NextResponse.json({ error: 'Falha ao resolver usuário' }, { status: 500 });
  }

  // Perfil (preserva papel administrativo existente).
  const keepAdminRole = ADMIN_ROLES.includes(String(existingProfile?.role || '').toLowerCase());
  await supabase.from('profiles').upsert(
    {
      id: userId,
      email,
      full_name: existingProfile?.full_name || nome,
      ...(telefone ? { phone: telefone } : {}),
      role: keepAdminRole ? existingProfile.role : 'STUDENT',
    },
    { onConflict: 'id' }
  );

  // 3. Pagamento + matrícula (idempotentes).
  const { data: existingPayment } = await supabase
    .from('payment_records')
    .select('id, status')
    .eq('provider', 'hotmart')
    .eq('provider_payment_id', transactionId)
    .maybeSingle();

  const paymentPayload = {
    user_id: userId,
    course_id: cursoId,
    provider: 'hotmart',
    provider_payment_id: transactionId,
    amount_brl: amountBrl,
    currency: 'BRL',
    status: 'paid',
    paid_at: new Date().toISOString(),
    metadata: {
      hotmart_event: eventType,
      product_id: body.data?.product?.id ?? body.product_id ?? null,
      product_ucode: body.data?.product?.ucode ?? body.ucode ?? null,
      offer_id: body.data?.offer?.code ?? body.data?.purchase?.offer?.code ?? null,
      buyer_name: nome,
      buyer_email: email,
      buyer_phone: telefone || null,
    },
  };

  if (existingPayment?.id) {
    const { error } = await supabase
      .from('payment_records')
      .update(paymentPayload)
      .eq('id', existingPayment.id);
    if (error) throw new Error(`Erro ao atualizar payment_record: ${error.message}`);
  } else {
    const { error } = await supabase.from('payment_records').insert(paymentPayload);
    if (error && error.code !== '23505') {
      throw new Error(`Erro ao criar payment_record: ${error.message}`);
    }
  }

  await enrollStudent(supabase, userId, cursoId);

  // Registro operacional SEM senha (generated_password sempre NULL).
  await supabase.from('hotmart_student_credentials').upsert(
    {
      transaction_id: transactionId,
      user_id: userId,
      course_id: cursoId,
      buyer_name: nome,
      login_email: email,
      buyer_phone: telefone || null,
      generated_password: null,
      is_new_user: isNewUser,
      access_status: 'active',
    },
    { onConflict: 'transaction_id' }
  );
  await supabase.from('hotmart_webhook_events').upsert(
    {
      transaction_id: transactionId,
      event_type: eventType,
      hottok_used: '***',
      buyer_email: email,
      product_id: candidatosProduto[0] || 'hotmart_mapped',
    },
    { onConflict: 'transaction_id' }
  );

  // 4. Acesso: link de definir senha (usuário novo) por e-mail.
  let definePasswordUrl: string | null = null;
  if (isNewUser) {
    try {
      const { data: linkData, error: linkError } = await supabase.auth.admin.generateLink({
        type: 'recovery',
        email,
        options: { redirectTo: `${SITE_URL}/atualizar-senha` },
      });
      if (!linkError) definePasswordUrl = linkData?.properties?.action_link || null;
    } catch (err) {
      console.warn('[hotmart-webhook] Falha ao gerar link de definição de senha:', err);
    }
  }

  const emailEnviado = await enviarEmailAcessoAcademy(supabase, {
    email,
    nome,
    cursoTitulo,
    isNewUser,
    definePasswordUrl,
  });

  // WhatsApp: aviso sem senha e sem link de recuperação (só e-mail).
  let whatsappEnviado = false;
  if (telefone) {
    const linhaAcesso = isNewUser
      ? `🔑 *Primeiro acesso:* enviamos um link para você definir sua senha no e-mail *${email}*. Confira a caixa de entrada (e o spam).`
      : `🔑 *Senha:* use a senha que você já usa na plataforma (ou "Esqueci minha senha").`;
    const msgWhatsApp =
      `🎉 *Acesso Liberado — Agnaldo Gomes Academy!*\n\n` +
      `Olá, *${nome}*! Sua compra foi confirmada e o curso *${cursoTitulo}* já está disponível na sua Área do Aluno.\n\n` +
      `🌐 *Acesse aqui:* ${ACADEMY_LOGIN_URL}\n` +
      `📧 *Login:* ${email}\n` +
      `${linhaAcesso}`;
    const whatsRes = await enviarTexto(telefone, msgWhatsApp);
    whatsappEnviado = whatsRes.ok;
  }

  if (whatsappEnviado || emailEnviado) {
    await supabase
      .from('hotmart_student_credentials')
      .update({
        whatsapp_sent: whatsappEnviado,
        email_sent: emailEnviado,
        updated_at: new Date().toISOString(),
      })
      .eq('transaction_id', transactionId);
  }

  return NextResponse.json({
    success: true,
    is_new_user: isNewUser,
    user_id: userId,
    course_id: cursoId,
    course_title: cursoTitulo,
    login_email: email,
    login_url: ACADEMY_LOGIN_URL,
    whatsapp_sent: whatsappEnviado,
    email_sent: emailEnviado,
    transaction_id: transactionId,
    message: 'Matrícula liberada com sucesso pelo Hotmart.',
  });
}

async function handleRevoked(
  supabase: any,
  ctx: { transactionId: string; eventType: string }
) {
  const { transactionId, eventType } = ctx;
  if (!transactionId) {
    return NextResponse.json({ received: true, ignored: true, reason: 'missing_transaction_id' });
  }

  const newStatus = eventType.includes('REFUND') ? 'refunded' : 'cancelled';

  const { data: record, error } = await supabase
    .from('payment_records')
    .select('id, user_id, course_id')
    .eq('provider', 'hotmart')
    .eq('provider_payment_id', transactionId)
    .maybeSingle();
  if (error) throw new Error(`Erro ao buscar payment_record: ${error.message}`);

  let userId = record?.user_id || null;
  let cursoId = record?.course_id || null;

  if (record) {
    const { error: updateError } = await supabase
      .from('payment_records')
      .update({ status: newStatus, updated_at: new Date().toISOString() })
      .eq('id', record.id);
    if (updateError) throw new Error(`Erro ao marcar revogação: ${updateError.message}`);
  } else {
    // Legado: transação pode existir só em hotmart_student_credentials.
    const { data: cred } = await supabase
      .from('hotmart_student_credentials')
      .select('user_id, course_id')
      .eq('transaction_id', transactionId)
      .maybeSingle();
    userId = cred?.user_id || null;
    cursoId = cred?.course_id || null;
    if (!userId) {
      console.warn(`[hotmart-webhook] Revogação sem registro conhecido (tx=${transactionId}).`);
      return NextResponse.json({ received: true, ignored: true, reason: 'record_not_found' });
    }
  }

  await supabase
    .from('hotmart_student_credentials')
    .update({ access_status: 'revoked', updated_at: new Date().toISOString() })
    .eq('transaction_id', transactionId);

  // Só revoga se não restar outra compra paga válida do mesmo curso.
  let revoked = false;
  if (userId && cursoId) {
    revoked = await revokeEnrollmentIfNoOtherPaid(supabase, userId, cursoId);
  }
  console.log(
    `[hotmart-webhook] ${eventType} tx=${transactionId}; matrícula ${revoked ? 'revogada' : 'mantida (outra compra válida ou sem matrícula)'}.`
  );

  return NextResponse.json({ received: true, event: eventType, enrollment_revoked: revoked });
}
