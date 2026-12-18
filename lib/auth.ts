export const ROLES = {
  ADMIN: 'ADMIN',
  STUDIO_ADMIN: 'studio_admin',
  ACADEMY_ADMIN: 'academy_admin',
  LOJA_ADMIN: 'loja_admin',
  ALUNO: 'STUDENT',
  STUDIO_SECRETARIA: 'studio_secretaria',
  STUDIO_PROFISSIONAL: 'studio_profissional',
  STUDIO_AUXILIAR: 'studio_auxiliar',
  CUSTOMER: 'CUSTOMER',
} as const;

export type Role = (typeof ROLES)[keyof typeof ROLES] | 'PROFESSIONAL' | 'AUXILIAR' | 'studio_auxiliar';

export const ROLE_LABELS: Record<Role, string> = {
  ADMIN: 'Administrador Geral',
  studio_admin: 'Gestor do Studio',
  academy_admin: 'Gestor da Academy',
  loja_admin: 'Gestor da Loja',
  STUDENT: 'Aluno',
  studio_secretaria: 'Secretária do Studio',
  studio_profissional: 'Profissional',
  PROFESSIONAL: 'Profissional',
  studio_auxiliar: 'Auxiliar (Cabelo)',
  AUXILIAR: 'Auxiliar (Cabelo)',
  CUSTOMER: 'Cliente/Comprador',
};

export const AREA_LABELS: Record<Role, string> = {
  ADMIN: 'Administrador Geral',
  studio_admin: 'Studio (painel do salão)',
  academy_admin: 'Academy (administração de cursos)',
  loja_admin: 'Loja (e-commerce)',
  STUDENT: 'Aluno (área de cursos)',
  studio_secretaria: 'Secretaria (Studio)',
  studio_profissional: 'Profissional (Studio)',
  PROFESSIONAL: 'Profissional (Studio)',
  studio_auxiliar: 'Auxiliar de Cabelo (Studio)',
  AUXILIAR: 'Auxiliar de Cabelo (Studio)',
  CUSTOMER: 'Cliente/Comprador (Loja)',
};

/** Mapeia a role da aplicação para o enum 'user_role' do PostgreSQL (profiles.role) */
export function toDbRole(role: string): string {
  const r = (role || '').toLowerCase();
  if (r.includes('auxiliar')) return 'PROFESSIONAL';
  if (r.includes('profis') || r.includes('professional')) return 'PROFESSIONAL';
  if (r === 'aluno' || r === 'student') return 'STUDENT';
  if (r === 'cliente' || r === 'customer') return 'CUSTOMER';
  if (r === 'admin') return 'ADMIN';
  if (r.includes('secretaria')) return 'studio_secretaria';
  if (r.includes('studio_admin')) return 'studio_admin';
  return role;
}

/** Mapeia o enum 'user_role' do PostgreSQL (profiles.role) de volta para a role padrão da aplicação */
export function fromDbRole(role: string, permissions?: any): Role {
  const r = (role || '').toLowerCase();
  // Auxiliar é PROFESSIONAL no banco + flag em permissions. A flag só vale
  // para papel profissional/auxiliar: is_auxiliar residual em permissions de
  // um ADMIN/secretaria não pode rebaixar (nem mascarar) o papel do profile.
  if (
    (r === 'professional' || r === 'profissional' || r === 'studio_auxiliar' || r === 'auxiliar') &&
    (permissions?.is_auxiliar || permissions?.cargo === 'auxiliar' || permissions?.tipo === 'auxiliar')
  ) {
    return ROLES.STUDIO_AUXILIAR;
  }
  if (r === 'studio_auxiliar' || r === 'auxiliar') return ROLES.STUDIO_AUXILIAR;
  if (r === 'professional' || r === 'profissional') return ROLES.STUDIO_PROFISSIONAL;
  if (r === 'student' || r === 'aluno') return ROLES.ALUNO;
  if (r === 'customer' || r === 'cliente') return ROLES.CUSTOMER;
  return role as Role;
}

/** Rotas de área e o papel exigido para acessá-las */
export const AREA_ROLES: Record<string, Role> = {
  '/admin/meu-painel': ROLES.STUDIO_PROFISSIONAL,
  '/admin': ROLES.STUDIO_ADMIN,
  '/hub': ROLES.STUDIO_SECRETARIA,
  '/admin-academy': ROLES.ACADEMY_ADMIN,
  '/admin-loja': ROLES.LOJA_ADMIN,
  '/aluno': ROLES.ALUNO,
};

/** Login correspondente a cada área */
export const LOGIN_BY_AREA: Record<string, string> = {
  '/admin': '/login',
  '/hub': '/login',
  '/admin-academy': '/admin-academy/login',
  '/admin-loja': '/admin-loja/login',
  '/aluno': '/academy/login',
};

export function getArea(pathname: string): string | null {
  for (const area of Object.keys(AREA_ROLES)) {
    if (pathname === area || pathname.startsWith(area + '/')) {
      return area;
    }
  }
  return null;
}

/** Normaliza um valor bruto de papel (metadata/profiles) para o Role da aplicação. */
export function normalizeRole(raw: unknown): Role | null {
  if (typeof raw !== 'string') return null;
  const lower = raw.toLowerCase();
  if (lower === 'admin') return ROLES.ADMIN;
  if (lower === 'studio_admin') return ROLES.STUDIO_ADMIN;
  if (lower === 'studio_secretaria' || lower === 'secretaria') return ROLES.STUDIO_SECRETARIA;
  if (lower === 'studio_auxiliar' || lower === 'auxiliar') return ROLES.STUDIO_AUXILIAR;
  if (lower === 'studio_profissional' || lower === 'professional' || lower === 'profissional') return ROLES.STUDIO_PROFISSIONAL;
  if (lower === 'academy_admin') return ROLES.ACADEMY_ADMIN;
  if (lower === 'loja_admin') return ROLES.LOJA_ADMIN;
  if (lower === 'student' || lower === 'aluno') return ROLES.ALUNO;
  if (lower === 'customer' || lower === 'cliente') return ROLES.CUSTOMER;
  return (Object.values(ROLES) as string[]).includes(raw as any) ? (raw as Role) : null;
}

/** Papéis de baixo privilégio: os únicos que podem vir de user_metadata. */
export const LOW_PRIVILEGE_ROLES: Role[] = [ROLES.ALUNO, ROLES.CUSTOMER];

export function isPrivilegedRole(role: Role | null | undefined): boolean {
  return !!role && !LOW_PRIVILEGE_ROLES.includes(role);
}

type AuthUserLike = {
  user_metadata?: Record<string, unknown>;
  app_metadata?: Record<string, unknown>;
} | null | undefined;

function roleFromMetadata(meta: Record<string, any> | undefined): Role | null {
  if (!meta) return null;
  if (meta.is_auxiliar === true || meta.cargo === 'auxiliar' || meta.tipo === 'auxiliar') {
    return ROLES.STUDIO_AUXILIAR;
  }
  return normalizeRole(meta.role);
}

/**
 * Papel CONFIÁVEL para decisão de acesso: somente app_metadata, que só o
 * servidor (service role) altera. user_metadata é editável pelo próprio
 * usuário via supabase.auth.updateUser e NUNCA concede papel privilegiado.
 * Retorna null para contas antigas ainda sem app_metadata.role — quem decide
 * acesso no servidor (proxy/requireAuth) resolve essas via tabela profiles.
 */
export function getTrustedRole(user: AuthUserLike): Role | null {
  return roleFromMetadata(user?.app_metadata as Record<string, any> | undefined);
}

/**
 * Papel de baixo privilégio vindo de user_metadata (aluno/cliente de cadastro
 * público, sem profile/app_metadata). Aceitar STUDENT/CUSTOMER daqui não
 * escala privilégio: qualquer pessoa pode se cadastrar como aluno/cliente.
 */
export function getLowPrivilegeRole(user: AuthUserLike): Role | null {
  const role = normalizeRole((user?.user_metadata as Record<string, any> | undefined)?.role);
  return role && LOW_PRIVILEGE_ROLES.includes(role) ? role : null;
}

/**
 * Papel para EXIBIÇÃO/redirect na UI (rótulo, menu, home pós-login).
 * Lê app_metadata primeiro e cai para user_metadata, então a equipe atual
 * (papel só em user_metadata+profiles) continua vendo a UI certa antes do
 * self-healing gravar app_metadata.role.
 * ⚠️ NUNCA usar para decidir acesso: user_metadata é forjável pelo usuário.
 * Acesso = getTrustedRole + profiles no servidor (proxy/requireAuth).
 */
export function getUserRole(user: AuthUserLike): Role | null {
  return (
    getTrustedRole(user) ??
    roleFromMetadata(user?.user_metadata as Record<string, any> | undefined)
  );
}

/** Alias explícito de getUserRole: papel de exibição, não de acesso. */
export const getDisplayRole = getUserRole;

/** Senha padrão ainda ativa: a conta precisa definir a própria senha antes de usar o sistema. */
export function mustChangePassword(
  user: { app_metadata?: Record<string, unknown> } | null | undefined
): boolean {
  return user?.app_metadata?.must_change_password === true;
}

/**
 * Se o usuário é o dono do salão (acesso a todas as áreas/módulos).
 * CONFIÁVEL: só app_metadata (isOwner/is_owner gravados pelo servidor) ou
 * papel confiável ADMIN/studio_admin. user_metadata.isOwner é forjável e
 * foi removido daqui. Conta antiga do dono ainda sem app_metadata: o
 * servidor resolve via profiles (role ADMIN/studio_admin) e faz o
 * self-healing; no client, quem já busca o profile deve combinar com
 * profile.role (agenda/comissões/meu-painel/use-module-permission).
 */
export function isOwner(user: AuthUserLike): boolean {
  const appMeta = user?.app_metadata as Record<string, any> | undefined;
  if (appMeta?.isOwner === true || appMeta?.is_owner === true) return true;
  const role = getTrustedRole(user);
  return role === ROLES.ADMIN || role === ROLES.STUDIO_ADMIN;
}

/** Módulos que cada papel pode ver no Command Center (/hub) */
export type HubModule = 'studio' | 'academy' | 'loja';

export function getHubModules(user: AuthUserLike): HubModule[] {
  // Visibilidade de UI apenas (papel de exibição): quem barra a rota é o
  // proxy com papel confiável/profiles. Papel ausente/desconhecido não
  // mostra módulo nenhum (fail-closed), em vez da visão completa anterior.
  const role = getUserRole(user);
  if (role === ROLES.STUDIO_SECRETARIA || role === ROLES.STUDIO_PROFISSIONAL) return ['studio'];
  if (role === ROLES.LOJA_ADMIN) return ['loja'];
  if (role === ROLES.ACADEMY_ADMIN || role === ROLES.ALUNO) return ['academy'];
  if (role === ROLES.ADMIN || role === ROLES.STUDIO_ADMIN) {
    return ['studio', 'academy', 'loja'];
  }
  return [];
}

export const HUB_MODULE_INFO: Record<HubModule, { label: string; href: string }> = {
  studio: { label: 'Studio (CRM/Agenda)', href: '/admin' },
  academy: { label: 'Academy', href: '/admin-academy' },
  loja: { label: 'Loja', href: '/admin-loja' },
};

/** Área inicial (home) de cada papel após o login */
export const ROLE_HOME: Partial<Record<Role, string>> = {
  ADMIN: '/admin',
  studio_admin: '/admin',
  studio_secretaria: '/admin',
  studio_profissional: '/admin/meu-painel',
  studio_auxiliar: '/admin/meu-painel',
  academy_admin: '/admin-academy',
  loja_admin: '/admin-loja',
  STUDENT: '/aluno',
  CUSTOMER: '/loja',
};

export function getRoleHome(role: Role | null | undefined): string | null {
  if (!role) return null;
  return ROLE_HOME[role] ?? null;
}

/**
 * Resolve o destino pós-login: se o destino pedido é uma área genérica
 * (/admin, /hub, /) que o papel não acessa, manda para a home do papel.
 * Evita o loop login -> área sem acesso -> /hub -> /hub ...
 */
export function resolvePostLoginDest(role: Role | null | undefined, dest: string): string {
  if (role === ROLES.STUDIO_SECRETARIA && (dest === '/hub' || dest === '/')) {
    return '/admin';
  }
  if (role === ROLES.STUDIO_PROFISSIONAL && (dest === '/admin' || dest === '/hub' || dest === '/')) {
    return '/admin/meu-painel';
  }
  if (
    (role === ROLES.LOJA_ADMIN || role === ROLES.ACADEMY_ADMIN) &&
    (dest === '/admin' || dest === '/hub' || dest === '/')
  ) {
    return getRoleHome(role) ?? dest;
  }
  return dest;
}
