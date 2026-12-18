import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { createServerClient } from '@supabase/ssr';
import { createClient } from '@supabase/supabase-js';
import { getArea, getUserRole, getTrustedRole, getLowPrivilegeRole, fromDbRole, normalizeRole, getRoleHome, isOwner, mustChangePassword, AREA_ROLES, LOGIN_BY_AREA, ROLES, Role } from '@/lib/auth';
import { maintenanceMode } from '@/lib/maintenance';

/**
 * Proxy de proteção de rotas (Next.js 16).
 *
 * PROTOCOLO:
 * 1. Se maintenanceMode === true, TODA rota não pública é redirecionada para /maintenance
 * 2. Se manutenção não está ativa, segue o protocolo normal: sessão + papel
 *
 * ATIVAR MANUTENÇÃO: altere lib/maintenance.ts para `export const maintenanceMode = true;`
 * DESATIVAR: altere para `export const maintenanceMode = false;`
 *
 * ROTAS PÚBLICAS (bypassam manutenção e login):
 *   /, /login, /reset-password, /signup, /esqueci-senha, /atualizar-senha,
 *   /contato, /sobre, /studio, /academy, /proposta, /politica-de-privacidade,
 *   /termos-de-uso, /loja, /agendamento, /perfil, /api/
 */

const PUBLIC_ROUTES = [
  '/',
  '/login',
  '/logout',
  '/admin/login',
  '/admin-academy/login',
  '/admin-loja/login',
  '/admin-secretaria/login',
  '/academy/login',
  '/reset-password',
  '/signup',
  '/esqueci-senha',
  '/atualizar-senha',
  '/trocar-senha',
  '/contato',
  '/sobre',
  '/studio',
  '/academy',
  '/proposta',
  '/politica-de-privacidade',
  '/termos-de-uso',
  '/loja',
  '/agendamento',
  '/perfil',
  '/api/',
];

/**
 * Client service role (só servidor) para ler profiles ignorando RLS.
 * Preguiçoso e cacheado: sem env retorna null e a resolução de papel fica
 * fail-closed para privilegiado. Não importar lib/supabase-admin aqui: ele
 * cria o client na carga do módulo e quebraria o modo sem credenciais.
 */
let serviceClient: ReturnType<typeof createClient> | null | undefined;
function getServiceClient() {
  if (serviceClient !== undefined) return serviceClient;
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || '';
  serviceClient = url && key
    ? createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } })
    : null;
  return serviceClient;
}

/**
 * Papel confiável para o gate de rotas. O proxy roda em toda navegação,
 * então: app_metadata.role presente = caminho rápido, sem query. Ausente
 * (equipe atual, papel só em user_metadata+profiles) = lê profiles via
 * service role e faz self-healing ÚNICO de app_metadata (preservando
 * must_change_password); daí em diante o caminho rápido assume. Divergência
 * profiles × app_metadata é corrigida no requireAuth (API) e na escrita de
 * lib/admin-users, não aqui, para não pagar query+escrita em toda navegação.
 * Sem profile/app_metadata, só papel de baixo privilégio (STUDENT/CUSTOMER)
 * de user_metadata é aceito — privilegiado de user_metadata é forjável.
 */
async function resolveProxyRole(user: {
  id: string;
  user_metadata?: Record<string, unknown>;
  app_metadata?: Record<string, unknown>;
}): Promise<Role | null> {
  const trustedRole = getTrustedRole(user);
  if (trustedRole) return trustedRole;

  const admin = getServiceClient();
  if (admin) {
    try {
      const { data: profile, error } = await admin
        .from('profiles')
        .select('role, permissions')
        .eq('id', user.id)
        .maybeSingle();
      if (error) throw error;
      const profileRole = (profile as any)?.role
        ? normalizeRole(fromDbRole((profile as any).role, (profile as any).permissions))
        : null;
      if (profileRole) {
        const { error: healError } = await admin.auth.admin.updateUserById(user.id, {
          app_metadata: {
            ...(user.app_metadata || {}),
            role: profileRole,
            isOwner: profileRole === ROLES.ADMIN,
            is_auxiliar: profileRole === ROLES.STUDIO_AUXILIAR,
          },
        });
        if (healError) {
          console.warn('[proxy] Self-healing de app_metadata falhou:', healError.message);
        }
        return profileRole;
      }
    } catch (err) {
      console.warn(
        '[proxy] Leitura de profiles indisponível; fail-closed p/ privilegiado:',
        err instanceof Error ? err.message : err
      );
    }
  }

  return getLowPrivilegeRole(user);
}

function isPublicRoute(pathname: string): boolean {
  return PUBLIC_ROUTES.some((route) => {
    if (route === '/') return pathname === '/';
    return route.endsWith('/')
      ? pathname === route || pathname.startsWith(route)
      : pathname === route || pathname.startsWith(route + '/');
  });
}

export async function proxy(request: NextRequest) {
  const url = request.nextUrl;
  const hostname = request.headers.get('host') || '';
  const pathname = url.pathname;

  const isAcademy = hostname.includes('academy.agnaldogomes.com') || hostname.includes('academy.localhost');
  const isLoja = hostname.includes('loja.agnaldogomes.com') || hostname.includes('loja.localhost');
  const isAgenda = hostname.includes('agenda.agnaldogomes.com') || hostname.includes('agenda.localhost');
  const isAdmin = hostname.includes('admin.agnaldogomes.com') || hostname.includes('admin.localhost');
  const isMain = !isAcademy && !isLoja && !isAgenda && !isAdmin;

  // --- REDIRECIONAMENTOS DE DOMÍNIO PRINCIPAL ---
  if (isMain && !hostname.includes('vercel.app')) {
    const scheme = hostname.includes('localhost') ? 'http' : 'https';
    let baseDomain = hostname.replace('www.', ''); 
    
    if (pathname === '/academy') {
      return NextResponse.redirect(`${scheme}://academy.${baseDomain}/`);
    }
    if (pathname.startsWith('/aluno') || pathname.startsWith('/admin-academy') || pathname === '/login') {
      return NextResponse.redirect(`${scheme}://academy.${baseDomain}${pathname}`);
    }
    if (pathname.startsWith('/loja')) {
      const newPath = pathname.replace('/loja', '') || '/';
      return NextResponse.redirect(`${scheme}://loja.${baseDomain}${newPath}`);
    }
    if (pathname.startsWith('/agendamento')) {
      const newPath = pathname.replace('/agendamento', '') || '/';
      return NextResponse.redirect(`${scheme}://agenda.${baseDomain}${newPath}`);
    }
    if (pathname.startsWith('/admin')) {
      const isPrincipal = pathname === '/admin' || pathname.startsWith('/admin/');
      const newPath = isPrincipal ? (pathname.replace('/admin', '') || '/') : pathname;
      return NextResponse.redirect(`${scheme}://admin.${baseDomain}${newPath}`);
    }
  }

  // --- REWRITES PARA SUBDOMÍNIOS ---
  let targetUrl = request.nextUrl.clone();
  let willRewrite = false;

  // Rotas que NÃO devem ser reescritas para /admin/* no subdomínio admin
  const ADMIN_SKIP_REWRITES = [
    '/login', '/logout', '/hub', '/loja', '/agendamento', '/academy', '/aluno',
    '/studio', '/sobre', '/contato', '/perfil', '/proposta',
    '/esqueci-senha', '/atualizar-senha', '/trocar-senha', '/signup', '/reset-password',
    '/politica-de-privacidade', '/termos-de-uso', '/maintenance',
  ];
  const skipAdminRewrite = ADMIN_SKIP_REWRITES.some(r => pathname === r || pathname.startsWith(r + '/'));

  if (isAdmin) {
    if (!pathname.startsWith('/admin-academy') && !pathname.startsWith('/admin-loja') && !pathname.startsWith('/admin-secretaria')) {
      if (!pathname.startsWith('/admin') && !skipAdminRewrite) {
        targetUrl.pathname = `/admin${pathname === '/' ? '' : pathname}`;
        willRewrite = true;
      }
    }
  } else if (isAgenda) {
    if (pathname === '/admin' || pathname.startsWith('/admin/')) {
      const scheme = hostname.includes('localhost') ? 'http' : 'https';
      const baseDomain = hostname.replace(/^agenda\./, '');
      const subPath = pathname.slice('/admin'.length) || '/';
      return NextResponse.redirect(`${scheme}://admin.${baseDomain}${subPath}`);
    }
    const AGENDA_SKIP_REWRITES = [
      '/agendamento', '/hub', '/login', '/logout', '/esqueci-senha', '/atualizar-senha', '/trocar-senha', '/reset-password',
    ];
    const skipAgendaRewrite = AGENDA_SKIP_REWRITES.some(
      (r) => pathname === r || pathname.startsWith(r + '/')
    );
    if (!skipAgendaRewrite) {
      targetUrl.pathname = `/agendamento${pathname === '/' ? '' : pathname}`;
      willRewrite = true;
    }
  } else if (isLoja) {
    // Em loja.agnaldogomes.com/admin -> redireciona para o painel /admin-loja
    if (pathname === '/admin' || pathname.startsWith('/admin/')) {
      const redirectUrl = request.nextUrl.clone();
      redirectUrl.pathname = `/admin-loja${pathname.slice('/admin'.length)}`;
      return NextResponse.redirect(redirectUrl);
    }
    const LOJA_SKIP_REWRITES = [
      '/loja', '/admin-loja', '/hub', '/login', '/logout', '/academy', '/aluno', '/agendamento',
      '/perfil', '/esqueci-senha', '/atualizar-senha', '/trocar-senha', '/reset-password', '/maintenance',
    ];
    const skipLojaRewrite = LOJA_SKIP_REWRITES.some(
      (r) => pathname === r || pathname.startsWith(r + '/')
    );
    if (!skipLojaRewrite) {
      targetUrl.pathname = `/loja${pathname === '/' ? '' : pathname}`;
      willRewrite = true;
    }
  } else if (isAcademy) {
    // Em academy.agnaldogomes.com/admin -> redireciona para o painel /admin-academy
    if (pathname === '/admin' || pathname.startsWith('/admin/')) {
      const redirectUrl = request.nextUrl.clone();
      redirectUrl.pathname = `/admin-academy${pathname.slice('/admin'.length)}`;
      return NextResponse.redirect(redirectUrl);
    }
    const ACADEMY_SKIP_REWRITES = [
      '/logout',
      '/academy',
      '/aluno',
      '/admin-academy',
      '/hub',
      '/loja',
      '/agendamento',
      '/studio',
      '/sobre',
      '/contato',
      '/perfil',
      '/esqueci-senha',
      '/atualizar-senha',
      '/trocar-senha',
      '/reset-password',
      '/maintenance',
    ];
    const skipAcademyRewrite = ACADEMY_SKIP_REWRITES.some(
      (r) => pathname === r || pathname.startsWith(r + '/')
    );
    if (!skipAcademyRewrite) {
      targetUrl.pathname = `/academy${pathname === '/' ? '' : pathname}`;
      willRewrite = true;
    }
  }

  const finalPathname = willRewrite ? targetUrl.pathname : pathname;

  // --- GATE DE MANUTENÇÃO ---
  // Se manutenção está ativa e a rota NÃO é pública → redireciona para /maintenance
  if (maintenanceMode && !isPublicRoute(finalPathname)) {
    const maintenanceUrl = new URL('/maintenance', request.url);
    return NextResponse.redirect(maintenanceUrl);
  }

  if (isPublicRoute(finalPathname)) {
    return willRewrite ? NextResponse.rewrite(targetUrl) : NextResponse.next();
  }

  // Client Supabase server-side
  let supabaseResponse = willRewrite ? NextResponse.rewrite(targetUrl) : NextResponse.next({ request });

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '';

  let supabase: ReturnType<typeof createServerClient>;
  if (!supabaseUrl || !supabaseAnonKey) {
    const noop = () => Promise.resolve({ data: null, error: null });
    const chain = new Proxy({}, { get: () => chain });
    supabase = new Proxy(
      {
        auth: {
          getSession: noop,
          getUser: noop,
          signInWithPassword: noop,
          signOut: noop,
        },
      },
      { get(_target, prop) { if (typeof prop === 'string' && prop.startsWith('_')) return undefined; return () => chain; } }
    ) as unknown as ReturnType<typeof createServerClient>;
  } else {
    supabase = createServerClient(supabaseUrl, supabaseAnonKey, {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet: { name: string; value: string; options?: Record<string, unknown> }[]) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          supabaseResponse = willRewrite ? NextResponse.rewrite(targetUrl) : NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          );
        },
      },
    });
  }

  const { data: { user } } = await supabase.auth.getUser();

  const area = getArea(finalPathname);

  if (!area) {
    return supabaseResponse;
  }

  if (!user) {
    const loginPath = LOGIN_BY_AREA[area] || '/login';
    const loginUrl = new URL(loginPath, request.url);
    loginUrl.searchParams.set('next', finalPathname);
    return NextResponse.redirect(loginUrl);
  }

  const requiredRole = AREA_ROLES[area];
  // Papel de ACESSO (confiável/profiles). getUserRole (exibição, lê
  // user_metadata forjável) só é usado para escolher destino de redirect.
  const role = await resolveProxyRole(user);

  // Senha padrão ainda ativa: nenhuma área abre antes de a pessoa definir
  // a própria senha (vale também para sessão já aberta / link direto).
  if (mustChangePassword(user)) {
    const trocarUrl = new URL('/trocar-senha', request.url);
    trocarUrl.searchParams.set('next', getRoleHome(role) || getRoleHome(getUserRole(user)) || finalPathname);
    return NextResponse.redirect(trocarUrl);
  }

  // /hub e /admin aceitam tanto o admin quanto a secretária do Studio
  // owner tem acesso ilimitado a tudo
  // /hub é o Command Center: studio, academy e loja (ver getHubModules).
  // /admin continua só do Studio. /admin/meu-painel aceita profissional e auxiliar
  // (a página já trata o auxiliar; sem isso ele também caía em loop).
  const allowedStudioRoles: Role[] | null =
    area === '/hub'
      ? [ROLES.STUDIO_ADMIN, ROLES.STUDIO_SECRETARIA, ROLES.ACADEMY_ADMIN, ROLES.LOJA_ADMIN]
      : area === '/admin'
        ? [ROLES.STUDIO_ADMIN, ROLES.STUDIO_SECRETARIA]
        : area === '/admin/meu-painel'
          ? [ROLES.STUDIO_PROFISSIONAL, ROLES.STUDIO_AUXILIAR]
          : null;
  // Owner confiável: app_metadata.isOwner ou papel resolvido ADMIN/
  // studio_admin (profiles cobre o dono antigo ainda sem app_metadata).
  const userIsOwner = isOwner(user) || role === ROLES.ADMIN || role === ROLES.STUDIO_ADMIN;

  // Se o usuário é owner, ou se o role está na lista de permissões da área, deixa passar
  let hasAccess =
    userIsOwner ||
    (allowedStudioRoles !== null
      ? allowedStudioRoles.includes(role as Role)
      : role === requiredRole);

  if (role === ROLES.STUDIO_SECRETARIA && (finalPathname.startsWith('/admin/equipe') || finalPathname.startsWith('/admin/pagamentos'))) {
    hasAccess = false;
  }

  if (!hasAccess) {
    const home = getRoleHome(role);
    if (home && home !== finalPathname) {
      const url = request.nextUrl.clone();
      url.pathname = home;
      url.search = '';
      return NextResponse.redirect(url);
    }
    // Papel sem home conhecida (ausente/desconhecido) ou já estamos na home:
    // encerra a sessão e volta para o login, em vez de redirecionar para /hub
    // (era isso que gerava o loop infinito para papéis fora do Studio).
    const loginUrl = new URL('/login', request.url);
    const res = NextResponse.redirect(loginUrl);
    request.cookies.getAll().forEach(({ name }) => {
      if (name.startsWith('sb-')) {
        res.cookies.set(name, '', { maxAge: 0, path: '/' });
      }
    });
    return res;
  }

  return supabaseResponse;
}

export const config = {
  matcher: [
    '/((?!api|_next/static|_next/image|favicon.ico|sitemap.xml|robots.txt|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|js)).*)',
  ],
};
