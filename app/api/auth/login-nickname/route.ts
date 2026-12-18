import { NextResponse } from 'next/server';
import { getSupabaseServerClient, getSupabaseServiceClient } from '@/lib/supabase/server';
import { normalizeNickname, resolveIdentifierToEmail } from '@/lib/nicknames';
import { getClientIp, getRateLimitHeaders, rateLimitAll } from '@/lib/rate-limit';
import {
  fromDbRole,
  getLowPrivilegeRole,
  getTrustedRole,
  mustChangePassword,
  normalizeRole,
  type Role,
} from '@/lib/auth';

/**
 * Login por nickname resolvido NO SERVIDOR (auditoria fase 3).
 *
 * Antes o front chamava /api/auth/resolve-identifier, que devolvia e-mail +
 * nome completo de qualquer nickname sem autenticação (enumeração de contas
 * da equipe). Agora nickname + senha vêm juntos para cá: a resolução
 * nickname→e-mail acontece só aqui dentro, o signIn é feito com o client
 * SSR (cookies de sessão gravados na resposta) e o front recebe apenas
 * sucesso/erro genérico + papel/must_change_password da PRÓPRIA conta para
 * decidir o redirecionamento. E-mail e nome nunca voltam na resposta.
 *
 * Erro genérico idêntico para nickname inexistente e senha errada (mesma
 * mensagem, mesmo status, atraso fixo nas falhas para reduzir diferença
 * de tempo). Rate limit forte: 5 tentativas/15min por IP+nickname e
 * 20/15min por IP (limiter em memória, por instância — ver lib/rate-limit).
 *
 * Observação operacional: o signIn sai do IP da Vercel, então o rate limit
 * do Supabase Auth enxerga um IP só para os logins por nickname. Volume é
 * baixo (equipe), mas se um dia estourar, o sintoma é erro genérico aqui.
 */

const ERRO_GENERICO = 'E-mail, nickname ou senha incorretos.';

function atrasoFalha(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 300));
}

export async function POST(req: Request) {
  const body = await req.json().catch(() => ({}));
  const identifier =
    typeof body.identifier === 'string'
      ? body.identifier
      : typeof body.nickname === 'string'
        ? body.nickname
        : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const nickname = normalizeNickname(identifier);

  const ip = getClientIp(req);
  const limite = rateLimitAll([
    {
      identifier: `${ip}:${nickname || 'vazio'}`,
      config: { maxRequests: 5, windowMs: 15 * 60 * 1000, keyPrefix: 'login-nick' },
    },
    { identifier: ip, config: { maxRequests: 20, windowMs: 15 * 60 * 1000, keyPrefix: 'login-nick-ip' } },
  ]);
  if (!limite.allowed) {
    return NextResponse.json(
      { error: 'Muitas tentativas de login. Aguarde alguns minutos e tente de novo.' },
      { status: 429, headers: getRateLimitHeaders(limite) }
    );
  }

  // Só nickname: quem tem e-mail entra pelo fluxo normal do front
  // (signInWithPassword direto), que não expõe nada.
  if (!nickname || identifier.includes('@') || !password) {
    await atrasoFalha();
    return NextResponse.json({ error: ERRO_GENERICO }, { status: 401 });
  }

  try {
    const { email } = await resolveIdentifierToEmail(identifier);
    if (!email) {
      await atrasoFalha();
      return NextResponse.json({ error: ERRO_GENERICO }, { status: 401 });
    }

    const supabase = await getSupabaseServerClient();
    const { data, error } = await supabase.auth.signInWithPassword({
      email,
      password,
    });
    if (error || !data.user) {
      await atrasoFalha();
      return NextResponse.json({ error: ERRO_GENERICO }, { status: 401 });
    }

    // Papel para o front escolher a área (mesma ordem do SplitLogin:
    // app_metadata confiável → profiles → baixo privilégio). Quem barra
    // acesso continua sendo o proxy no servidor; isto é só redirecionamento.
    let role: Role | null = getTrustedRole(data.user);
    if (!role) {
      try {
        const admin = await getSupabaseServiceClient();
        const { data: profile } = await admin
          .from('profiles')
          .select('role, permissions')
          .eq('id', data.user.id)
          .maybeSingle();
        if (profile?.role) {
          role = normalizeRole(fromDbRole(profile.role, profile.permissions));
        }
      } catch {
        // sem profile legível: front/proxy decidem
      }
    }
    if (!role) role = getLowPrivilegeRole(data.user);

    return NextResponse.json({
      success: true,
      role,
      must_change_password: mustChangePassword(data.user),
    });
  } catch (error) {
    console.error('Erro na rota /api/auth/login-nickname:', error);
    await atrasoFalha();
    return NextResponse.json({ error: ERRO_GENERICO }, { status: 401 });
  }
}
