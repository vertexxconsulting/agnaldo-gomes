import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { enviarTexto } from '@/lib/evolution';

const ACADEMY_LOGIN_URL = 'https://academy.agnaldogomes.com/login';
const ACADEMY_PROFILE_PASSWORD_URL = 'https://academy.agnaldogomes.com/aluno/perfil#alterar-senha';
const ACADEMY_RESET_URL = 'https://academy.agnaldogomes.com/esqueci-senha';

/** Gera senha forte e criptograficamente segura (12 caracteres: maiúsculas, minúsculas, números e símbolos) */
function gerarSenhaSegura(): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '@#$!%*';
  const all = upper + lower + digits + symbols;

  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);

  const chars: string[] = [
    upper[bytes[0] % upper.length],
    lower[bytes[1] % lower.length],
    digits[bytes[2] % digits.length],
    symbols[bytes[3] % symbols.length],
    upper[bytes[4] % upper.length],
    lower[bytes[5] % lower.length],
    digits[bytes[6] % digits.length],
    symbols[bytes[7] % symbols.length],
    all[bytes[8] % all.length],
    all[bytes[9] % all.length],
    all[bytes[10] % all.length],
    all[bytes[11] % all.length],
  ];

  for (let i = chars.length - 1; i > 0; i--) {
    const j = bytes[i % 16] % (i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }

  return chars.join('');
}

/** Extrai o telefone do comprador do payload da Hotmart (v2.0 e v1.0) */
function extrairTelefoneHotmart(body: any): string {
  const buyer = body?.data?.buyer || {};
  const ddi = String(buyer.checkout_phone_code || body?.phone_ddd || '').replace(/\D/g, '');
  const rawPhone = String(
    buyer.checkout_phone ||
    buyer.phone ||
    (body?.phone_local_code && body?.phone_number ? `${body.phone_local_code}${body.phone_number}` : '') ||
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

/** Dispara e-mail de boas-vindas com Login e Senha via Resend lendo `public.email_fwd_config` (ou env) */
async function enviarEmailAcessoAcademy(
  supabase: any,
  params: {
    email: string;
    nome: string;
    cursoTitulo: string;
    senhaGerada: string | null;
  }
): Promise<boolean> {
  let resendKey = process.env.RESEND_API_KEY || '';
  let fromAddr = process.env.RESEND_FROM_EMAIL || '';

  // Ler configuração oficial do Resend em `public.email_fwd_config` via service_role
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
    // fallback para variáveis de ambiente se a tabela não estiver acessível
  }

  if (!resendKey) return false;

  const rawFrom = fromAddr || 'contato@agnaldogomes.com';
  const formattedFrom = rawFrom.includes('<') ? rawFrom : `Agnaldo Gomes Academy <${rawFrom}>`;

  const blocoSenha = params.senhaGerada
    ? `<p style="margin:10px 0;font-size:15px;color:#f5f5f5;"><strong>Senha segura de acesso:</strong> <code style="background:#0a0a0a;color:#d4af37;padding:6px 12px;border-radius:6px;border:1px solid #3a311d;font-size:16px;font-weight:bold;letter-spacing:1px;">${params.senhaGerada}</code></p>`
    : `<p style="margin:10px 0;font-size:15px;color:#f5f5f5;"><strong>Senha:</strong> Utilize a senha que você já usa na plataforma (ou clique abaixo caso deseje criar uma nova).</p>`;

  const html = `
    <div style="font-family:Arial,Helvetica,sans-serif;max-width:580px;margin:0 auto;background:#0d0d0d;color:#f5f5f5;padding:36px 28px;border-radius:16px;border:1px solid #2a2416;">
      <div style="text-align:center;margin-bottom:24px;">
        <span style="display:inline-block;padding:4px 12px;border-radius:999px;background:#1f1a0e;color:#d4af37;font-size:11px;font-weight:bold;letter-spacing:1.5px;text-transform:uppercase;">Acesso Liberado</span>
        <h1 style="color:#ffffff;font-size:24px;margin:14px 0 6px;">Bem-vindo(a) à Agnaldo Gomes Academy!</h1>
        <p style="color:#b3b3b3;font-size:14px;margin:0;">Sua compra foi confirmada com sucesso.</p>
      </div>
      <p style="font-size:15px;line-height:1.6;color:#e5e5e5;">Olá, <strong>${params.nome}</strong>!</p>
      <p style="font-size:15px;line-height:1.6;color:#e5e5e5;">Seu acesso ao curso <strong style="color:#d4af37;">${params.cursoTitulo}</strong> já está liberado na nossa plataforma.</p>
      <div style="background:#161616;padding:20px;border-radius:12px;border-left:4px solid #d4af37;margin:24px 0;">
        <p style="margin:0 0 10px;font-size:12px;text-transform:uppercase;letter-spacing:1px;color:#d4af37;font-weight:bold;">Seus Dados de Acesso</p>
        <p style="margin:10px 0;font-size:15px;color:#f5f5f5;"><strong>Login (E-mail):</strong> ${params.email}</p>
        ${blocoSenha}
      </div>
      <div style="text-align:center;margin:28px 0;">
        <a href="${ACADEMY_LOGIN_URL}" style="display:inline-block;background:#d4af37;color:#0a0a0a;text-decoration:none;font-weight:bold;font-size:15px;padding:14px 32px;border-radius:10px;">Acessar Área do Aluno</a>
      </div>
      <div style="background:#141414;padding:16px 18px;border-radius:10px;border:1px solid #262626;margin-top:24px;">
        <p style="margin:0 0 8px;font-size:13px;color:#ffffff;font-weight:bold;">🔒 Deseja personalizar sua senha?</p>
        <p style="margin:0;font-size:13px;line-height:1.55;color:#a3a3a3;">A senha acima é segura e exclusiva para você, mas se preferir trocá-la por uma de sua escolha, basta entrar na plataforma e acessar <a href="${ACADEMY_PROFILE_PASSWORD_URL}" style="color:#d4af37;text-decoration:underline;">Minha Conta &rarr; Alterar Senha</a>, ou redefinir diretamente em <a href="${ACADEMY_RESET_URL}" style="color:#d4af37;text-decoration:underline;">Esqueci minha senha</a>.</p>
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

/**
 * Webhook da Hotmart para processar vendas de cursos.
 * 1. Valida o Hottok (Token da Hotmart).
 * 2. Executa RPC `process_hotmart_purchase` criando Login + Senha segura, liberando o curso e disparando e-mail via Resend (`email_fwd_config`).
 * 3. Caso necessário, faz fallback via Admin API + Resend HTTP e também envia aviso no WhatsApp (Evolution API).
 */
export async function POST(req: NextRequest) {
  let body: any = {};
  try {
    const rawBody = await req.text();
    const contentType = req.headers.get('content-type') || '';
    if (contentType.includes('application/x-www-form-urlencoded')) {
      const params = new URLSearchParams(rawBody);
      body = Object.fromEntries(params.entries());
    } else {
      body = JSON.parse(rawBody);
    }
  } catch {
    return NextResponse.json({ error: 'Body inválido' }, { status: 400 });
  }

  const hottok = req.headers.get('x-hotmart-hottok') || body.hottok;

  if (!hottok || hottok !== process.env.HOTMART_WEBHOOK_TOKEN) {
    return NextResponse.json({ error: 'Token inválido ou não configurado' }, { status: 403 });
  }

  const transactionId = String(
    body.data?.purchase?.transaction ||
    body.transaction ||
    body.data?.subscription?.subscriber?.code ||
    `hm_${Date.now()}`
  );
  const eventType = String(body.event || body.status || '').toUpperCase().trim();

  const supabase = await getSupabaseServiceClient();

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
    .filter(v => v !== undefined && v !== null && String(v).trim() !== '' && String(v) !== 'undefined' && String(v) !== 'null')
    .map(v => String(v).trim());

  const productIdLog = candidatosProduto[0] || 'hotmart_test';

  const isApprovedEvent =
    eventType === 'PURCHASE_APPROVED' ||
    eventType === 'APPROVED' ||
    eventType === 'PURCHASE_COMPLETE' ||
    eventType === 'PURCHASE_COMPLETED' ||
    eventType === 'COMPLETED';

  const isRevokedEvent =
    eventType === 'PURCHASE_REFUNDED' ||
    eventType === 'PURCHASE_CHARGEBACK' ||
    eventType === 'PURCHASE_CANCELED' ||
    eventType === 'REFUNDED' ||
    eventType === 'CHARGEBACK' ||
    eventType === 'CANCELED';

  if (isApprovedEvent) {
    const email = (body.data?.buyer?.email || body.email || '').toLowerCase().trim();
    const nome = body.data?.buyer?.first_name
      ? `${body.data?.buyer?.first_name} ${body.data?.buyer?.last_name || ''}`.trim()
      : body.data?.buyer?.name || body.name || 'Aluno Hotmart';
    const telefone = extrairTelefoneHotmart(body);

    if (!email) {
      return NextResponse.json({ error: 'E-mail do comprador não informado no payload' }, { status: 400 });
    }

    const customParam =
      body.data?.purchase?.custom_parameter ||
      body.data?.purchase?.origin?.sck ||
      body.data?.purchase?.origin?.xcod ||
      body.sck ||
      body.xcod ||
      body.curso_id;
    const customCourseId =
      customParam && typeof customParam === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(customParam.trim())
        ? customParam.trim()
        : null;

    const price = body.data?.purchase?.price?.value ?? body.data?.purchase?.price ?? body.price ?? 0;
    const amountBrl = isNaN(Number(price)) ? 0 : Number(price);

    let userId: string | null = null;
    let cursoId: string | null = null;
    let cursoTitulo = 'Curso Agnaldo Gomes Academy';
    let senhaGerada: string | null = null;
    let isNewUser = false;
    let emailEnviado = false;

    const senhaSugerida = gerarSenhaSegura();
    const { data: rpcResult, error: rpcError } = await supabase.rpc('process_hotmart_purchase', {
      p_transaction_id: transactionId,
      p_buyer_email: email,
      p_buyer_name: nome,
      p_buyer_phone: telefone || null,
      p_product_identifiers: candidatosProduto,
      p_custom_course_id: customCourseId,
      p_amount_brl: amountBrl,
      p_event_type: eventType,
      p_password_override: senhaSugerida,
      p_skip_email: false,
    });

    if (!rpcError && rpcResult && rpcResult.success) {
      userId = rpcResult.user_id;
      cursoId = rpcResult.course_id;
      cursoTitulo = rpcResult.course_title || cursoTitulo;
      senhaGerada = rpcResult.generated_password || null;
      isNewUser = Boolean(rpcResult.is_new_user);
      emailEnviado = Boolean(rpcResult.email_sent);
    } else {
      // Fallback via Admin API caso a função SQL ainda não tenha sido aplicada
      const { data: existingProfile } = await supabase
        .from('profiles')
        .select('id, role')
        .ilike('email', email)
        .maybeSingle();

      userId = existingProfile?.id || null;

      if (!userId) {
        const { data: newUser, error: createError } = await supabase.auth.admin.createUser({
          email,
          email_confirm: true,
          user_metadata: { role: 'STUDENT', full_name: nome, phone: telefone || undefined, origin: 'hotmart' },
          password: senhaSugerida,
        });

        if (createError) {
          const { data: usersList } = await supabase.auth.admin.listUsers({ page: 1, perPage: 1000 });
          const foundAuthUser = usersList?.users?.find(u => (u.email || '').toLowerCase().trim() === email);
          if (foundAuthUser) {
            userId = foundAuthUser.id;
            const currentRole = String(foundAuthUser.user_metadata?.role || '').toLowerCase();
            if (!['admin', 'studio_admin', 'academy_admin', 'loja_admin'].includes(currentRole)) {
              await supabase.auth.admin.updateUserById(userId, {
                email_confirm: true,
                user_metadata: { ...foundAuthUser.user_metadata, role: 'STUDENT', full_name: foundAuthUser.user_metadata?.full_name || nome },
              });
            }
          } else {
            console.error('[hotmart-webhook] Erro ao criar/localizar usuário:', createError);
            return NextResponse.json({ error: 'Falha ao criar usuário: ' + createError.message }, { status: 500 });
          }
        } else {
          userId = newUser.user.id;
          senhaGerada = senhaSugerida;
          isNewUser = true;
        }
      } else {
        const { data: authUserData } = await supabase.auth.admin.getUserById(userId);
        const currentRole = String(authUserData?.user?.user_metadata?.role || '').toLowerCase();
        if (authUserData?.user && !['admin', 'studio_admin', 'academy_admin', 'loja_admin'].includes(currentRole)) {
          await supabase.auth.admin.updateUserById(userId, {
            user_metadata: { ...authUserData.user.user_metadata, role: 'STUDENT' },
          });
        }
      }

      if (userId) {
        const keepAdminRole = ['ADMIN', 'STUDIO_ADMIN', 'ACADEMY_ADMIN', 'LOJA_ADMIN'].includes(
          String(existingProfile?.role || '').toUpperCase()
        );
        await supabase.from('profiles').upsert(
          {
            id: userId,
            email,
            full_name: nome,
            role: keepAdminRole ? existingProfile!.role : 'STUDENT',
          },
          { onConflict: 'id' }
        );
      }

      cursoId = customCourseId;
      const { data: activeMappings } = await supabase
        .from('hotmart_product_mapping')
        .select('course_id, hotmart_product_id, hotmart_offer_id')
        .eq('active', true);

      if (!cursoId && activeMappings && activeMappings.length > 0 && candidatosProduto.length > 0) {
        const candidatosLower = candidatosProduto.map(c => c.toLowerCase());
        const matched = activeMappings.find(m => {
          const prodId = (m.hotmart_product_id || '').toLowerCase().trim();
          const offerId = (m.hotmart_offer_id || '').toLowerCase().trim();
          return (prodId && candidatosLower.includes(prodId)) || (offerId && candidatosLower.includes(offerId));
        });
        if (matched?.course_id) cursoId = matched.course_id;
      }

      if (!cursoId && activeMappings && activeMappings.length > 0) {
        cursoId = activeMappings[0].course_id;
      }

      if (!userId || !cursoId) {
        return NextResponse.json(
          {
            success: false,
            user_id: userId,
            message: 'Usuário processado, mas nenhum curso ativo foi encontrado em hotmart_product_mapping.',
          },
          { status: 200 }
        );
      }

      const { data: courseRow } = await supabase.from('courses').select('title').eq('id', cursoId).maybeSingle();
      if (courseRow?.title) cursoTitulo = courseRow.title;

      const { data: existingPayment } = await supabase
        .from('payment_records')
        .select('id')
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
        await supabase.from('payment_records').update(paymentPayload).eq('id', existingPayment.id);
      } else {
        await supabase.from('payment_records').insert(paymentPayload);
      }

      const { data: enrollmentExists } = await supabase
        .from('course_enrollments')
        .select('id')
        .eq('user_id', userId)
        .eq('course_id', cursoId)
        .maybeSingle();

      if (!enrollmentExists) {
        const { error: enrollError } = await supabase.from('course_enrollments').insert({
          user_id: userId,
          course_id: cursoId,
          enrolled_at: new Date().toISOString(),
        });
        if (enrollError) {
          console.error('[hotmart-webhook] Erro ao liberar matrícula em course_enrollments:', enrollError);
          return NextResponse.json({ error: 'Falha ao matricular aluno no curso' }, { status: 500 });
        }
      }

      await supabase.from('hotmart_student_credentials').upsert(
        {
          transaction_id: transactionId,
          user_id: userId,
          course_id: cursoId,
          buyer_name: nome,
          login_email: email,
          buyer_phone: telefone || null,
          generated_password: senhaGerada,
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
          product_id: productIdLog,
        },
        { onConflict: 'transaction_id' }
      );
    }

    // Se a função SQL não disparou o e-mail (ex.: fallback ou pg_net indisponível), envia via Node/Resend usando `email_fwd_config`
    if (!emailEnviado) {
      emailEnviado = await enviarEmailAcessoAcademy(supabase, {
        email,
        nome,
        cursoTitulo,
        senhaGerada,
      });
    }

    // Também envia pelo WhatsApp caso Evolution API esteja conectada e o telefone tenha vindo na compra
    let whatsappEnviado = false;
    if (telefone) {
      const linhaSenha = senhaGerada
        ? `🔑 *Senha segura:* ${senhaGerada}`
        : `🔑 *Senha:* Use sua senha já cadastrada (ou clique em "Esqueci minha senha")`;

      const msgWhatsApp =
        `🎉 *Acesso Liberado — Agnaldo Gomes Academy!*\n\n` +
        `Olá, *${nome}*! Sua compra foi confirmada e o curso *${cursoTitulo}* já está disponível na sua Área do Aluno.\n\n` +
        `🌐 *Acesse aqui:* ${ACADEMY_LOGIN_URL}\n` +
        `📧 *Login:* ${email}\n` +
        `${linhaSenha}\n\n` +
        `🔒 _Se desejar personalizar sua senha, basta acessar Minha Conta → Alterar Senha após entrar._`;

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
      change_password_url: ACADEMY_PROFILE_PASSWORD_URL,
      whatsapp_sent: whatsappEnviado,
      email_sent: emailEnviado,
      transaction_id: transactionId,
      message: 'Matrícula e credenciais liberadas com sucesso pelo Hotmart.',
    });
  }

  if (isRevokedEvent && transactionId) {
    const { error: revokeRpcErr } = await supabase.rpc('revoke_hotmart_purchase', {
      p_transaction_id: transactionId,
      p_event_type: eventType,
    });

    if (revokeRpcErr) {
      const { data: payRow } = await supabase
        .from('payment_records')
        .update({
          status: eventType.includes('REFUND') ? 'refunded' : 'cancelled',
          updated_at: new Date().toISOString(),
        })
        .eq('provider_payment_id', transactionId)
        .select('user_id, course_id')
        .maybeSingle();

      if (payRow?.user_id && payRow?.course_id) {
        await supabase
          .from('course_enrollments')
          .delete()
          .eq('user_id', payRow.user_id)
          .eq('course_id', payRow.course_id);
      }
    }
  }

  return NextResponse.json({ received: true, event: eventType });
}
