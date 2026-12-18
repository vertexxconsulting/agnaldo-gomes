import { getSupabaseServerClient, getSupabaseServiceClient } from '@/lib/supabase/server';
import {
  fromDbRole,
  getLowPrivilegeRole,
  getTrustedRole,
  normalizeRole,
  ROLES,
  type Role,
} from '@/lib/auth';
import { NextResponse } from 'next/server';
import { DEFAULT_PERMISSIONS, type AdminModuleId, type PermissionLevel } from '@/lib/permissions';

export interface AuthResult {
  error: NextResponse | null;
  user: { id: string; role: Role; email?: string; permissions?: Record<string, any>; professionalId?: string | null } | null;
  supabase: Awaited<ReturnType<typeof getSupabaseServerClient>> | null;
}

type AuthUser = {
  id: string;
  email?: string | null;
  user_metadata?: Record<string, unknown>;
  app_metadata?: Record<string, unknown>;
};

/**
 * Resolve o papel CONFIÁVEL para decisão de acesso no servidor.
 *
 * Fonte da verdade, nesta ordem:
 * 1. profiles (role + permissions), lida com service role — a equipe atual
 *    tem papel em user_metadata+profiles e app_metadata SEM role, então é
 *    daqui que ela continua entrando sem ficar trancada fora.
 * 2. app_metadata.role (só o servidor grava), para conta sem profile.
 * 3. user_metadata SOMENTE para papel de baixo privilégio (STUDENT/CUSTOMER:
 *    aluno/cliente de cadastro público sem profile). Papel privilegiado de
 *    user_metadata é forjável via supabase.auth.updateUser e é ignorado.
 *
 * Self-healing: se profiles diverge de app_metadata (ausente ou diferente),
 * grava app_metadata.role/isOwner/is_auxiliar via service role preservando
 * must_change_password e os demais campos. É aqui (API), não no proxy em
 * toda navegação, que a divergência é corrigida; o proxy só cura a ausência.
 * Falha de leitura do profile/service role: cai para app_metadata e, sem
 * ele, fail-closed para papel privilegiado (só sobra baixo privilégio).
 */
export async function resolveAccessRole(user: AuthUser): Promise<Role | null> {
  const trustedRole = getTrustedRole(user);

  let profileRole: Role | null = null;
  try {
    const admin = await getSupabaseServiceClient();
    const { data: profile, error } = await admin
      .from('profiles')
      .select('role, permissions')
      .eq('id', user.id)
      .maybeSingle();
    if (error) throw error;
    if (profile?.role) {
      profileRole = normalizeRole(fromDbRole(profile.role, profile.permissions));
    }

    if (profileRole) {
      const appMeta = (user.app_metadata || {}) as Record<string, any>;
      const expectedIsOwner = profileRole === ROLES.ADMIN;
      const expectedIsAuxiliar = profileRole === ROLES.STUDIO_AUXILIAR;
      if (
        trustedRole !== profileRole ||
        appMeta.isOwner !== expectedIsOwner ||
        (appMeta.is_auxiliar === true) !== expectedIsAuxiliar
      ) {
        const { error: healError } = await admin.auth.admin.updateUserById(user.id, {
          app_metadata: {
            ...appMeta,
            role: profileRole,
            isOwner: expectedIsOwner,
            is_auxiliar: expectedIsAuxiliar,
          },
        });
        if (healError) {
          console.warn('[resolveAccessRole] Self-healing de app_metadata falhou:', healError.message);
        }
      }
      return profileRole;
    }
  } catch (err) {
    console.warn(
      '[resolveAccessRole] Leitura de profiles indisponível; usando app_metadata (fail-closed p/ privilegiado):',
      err instanceof Error ? err.message : err
    );
  }

  return trustedRole ?? getLowPrivilegeRole(user);
}

export async function requireAuth(
  allowedRoles: Role | Role[]
): Promise<AuthResult> {
  const roles = Array.isArray(allowedRoles) ? allowedRoles : [allowedRoles];
  const supabase = await getSupabaseServerClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    return {
      error: NextResponse.json({ error: 'Não autenticado' }, { status: 401 }),
      user: null,
      supabase: null,
    };
  }

  const role = await resolveAccessRole(user);
  if (!role || (!roles.includes(role) && role !== 'ADMIN')) {
    return {
      error: NextResponse.json({ error: 'Acesso negado: permissão insuficiente' }, { status: 403 }),
      user: null,
      supabase: null,
    };
  }

  return {
    error: null,
    user: { id: user.id, role, email: user.email ?? undefined },
    supabase,
  };
}

export async function requireAdminAuth(): Promise<AuthResult> {
  return requireAuth(['studio_admin', 'academy_admin', 'loja_admin']);
}

export async function requireStudioAuth(): Promise<AuthResult> {
  return requireAuth(['studio_admin', 'studio_secretaria', 'studio_profissional', 'studio_auxiliar']);
}

export async function requireAcademyAuth(): Promise<AuthResult> {
  return requireAuth(['academy_admin', 'studio_admin']);
}

export async function requireLojaAuth(): Promise<AuthResult> {
  return requireAuth(['loja_admin', 'studio_admin']);
}

export async function requireAlunoAuth(): Promise<AuthResult> {
  return requireAuth([ROLES.ALUNO, 'academy_admin', 'studio_admin']);
}

/**
 * Verifica se o aluno está matriculado no curso.
 * Administradores e equipe do salão/academy têm acesso irrestrito.
 */
export async function requireEnrollment(cursoId: string): Promise<AuthResult> {
  const baseAuth = await requireAlunoAuth();
  if (baseAuth.error) return baseAuth;

  const { supabase, user } = baseAuth;
  if (!supabase || !user) {
    return {
      error: NextResponse.json({ error: 'Erro interno de autenticação' }, { status: 500 }),
      user: null,
      supabase: null,
    };
  }

  // Administradores, gestores do Academy e Studio têm acesso irrestrito a todos os cursos
  if (user.role === 'ADMIN' || user.role === 'academy_admin' || user.role === 'studio_admin') {
    return baseAuth;
  }

  // Fase 6: matrícula precisa estar ATIVA (status/expiração). Colunas
  // status/expires_at vêm do SQL fase6_academy.sql; enquanto não rodar,
  // a ausência da coluna degrada para a checagem antiga (só existência),
  // sem trancar aluno legítimo fora.
  let enrollment: { id: string; status?: string | null; expires_at?: string | null } | null = null;
  let error: { code?: string; message: string } | null = null;
  {
    const res = await supabase
      .from('course_enrollments')
      .select('id, status, expires_at')
      .eq('user_id', user.id)
      .eq('course_id', cursoId)
      .maybeSingle();
    enrollment = res.data as typeof enrollment;
    error = res.error;
    if (error && (error.code === '42703' || error.code === 'PGRST204' || /status|expires_at/.test(error.message))) {
      const retry = await supabase
        .from('course_enrollments')
        .select('id')
        .eq('user_id', user.id)
        .eq('course_id', cursoId)
        .maybeSingle();
      enrollment = retry.data as typeof enrollment;
      error = retry.error;
    }
  }

  if (error) {
    console.error('[requireEnrollment] Erro ao verificar matrícula:', error);
    return {
      error: NextResponse.json({ error: 'Erro ao verificar acesso ao curso' }, { status: 500 }),
      user: null,
      supabase: null,
    };
  }

  const statusMatricula = String((enrollment as any)?.status || 'active').toLowerCase();
  const expirada = Boolean((enrollment as any)?.expires_at && new Date((enrollment as any).expires_at).getTime() < Date.now());
  const inativa = ['cancelled', 'canceled', 'revoked', 'expired', 'suspended', 'refunded', 'inactive'].includes(statusMatricula);
  if (!enrollment || inativa || expirada) {
    return {
      error: NextResponse.json(
        { error: expirada || inativa ? 'Sua matrícula neste curso não está ativa (expirada, cancelada ou suspensa).' : 'Você não tem acesso a este curso. Faça a matrícula primeiro.' },
        { status: 403 }
      ),
      user: null,
      supabase: null,
    };
  }

  return baseAuth;
}

// ── Permissão por módulo (fase 4) ─────────────────────────────────────────
// A UI já escondia módulos por profiles.permissions, mas a API aceitava
// qualquer papel studio (requireStudioAuth). Este helper é a matriz única
// no servidor:
//  - ADMIN: tudo. studio_admin: módulos do Studio. academy_admin: Academy.
//    loja_admin: Loja. (opts.allowRoles libera gestor de outra área quando
//    a rota é compartilhada de propósito.)
//  - studio_secretaria: vale profiles.permissions[modulo] (write/read/none).
//    Sem permissão explícita, módulos sensíveis (equipe, pagamentos,
//    comissões, notas, relatórios, marketing, configurações) são NEGADOS —
//    financeiro só com Edição explícita. Módulos operacionais (agenda,
//    clientes, serviços, profissionais, estoque, fidelidade) caem no
//    DEFAULT_PERMISSIONS para não travar secretária antiga sem grade salva.
//  - studio_profissional/auxiliar: negado por padrão; a rota libera com
//    opts.profissional/opts.auxiliar ('read'|'write') quando o trabalho
//    legítimo exige (agenda própria, retirada de estoque). Módulos
//    sensíveis são negados para eles mesmo com permissão explícita residual.
//  - STUDENT/CUSTOMER: negado.
const MODULOS_SENSIVEIS: AdminModuleId[] = [
  'equipe', 'pagamentos', 'comissoes', 'notas-fiscais', 'relatorios', 'marketing',
  'loja_configuracoes', 'academy_configuracoes',
];

export interface ModulePermissionOptions {
  profissional?: PermissionLevel;
  auxiliar?: PermissionLevel;
  allowRoles?: Role[];
}

function nivelSuficiente(tem: PermissionLevel | undefined, precisa: 'read' | 'write'): boolean {
  if (precisa === 'read') return tem === 'read' || tem === 'write';
  return tem === 'write';
}

function areaDoModulo(modulo: AdminModuleId): 'studio' | 'loja' | 'academy' {
  if (modulo.startsWith('loja_')) return 'loja';
  if (modulo.startsWith('academy_')) return 'academy';
  return 'studio';
}

export async function requireModulePermission(
  modulo: AdminModuleId,
  nivel: 'read' | 'write',
  opts: ModulePermissionOptions = {}
): Promise<AuthResult> {
  const supabase = await getSupabaseServerClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return { error: NextResponse.json({ error: 'Não autenticado' }, { status: 401 }), user: null, supabase: null };
  }

  const role = await resolveAccessRole(user);
  let permissions: Record<string, any> = {};
  try {
    const admin = await getSupabaseServiceClient();
    const { data: profile, error } = await admin
      .from('profiles').select('permissions').eq('id', user.id).maybeSingle();
    if (error) throw error;
    permissions = (profile?.permissions || {}) as Record<string, any>;
  } catch (err) {
    // Sem ler a grade, secretária/profissional não ganha nada (fail-closed);
    // gestor continua pelo papel.
    console.warn('[requireModulePermission] permissions indisponíveis:', err instanceof Error ? err.message : err);
  }

  const negado: AuthResult = {
    error: NextResponse.json({ error: 'Acesso negado: permissão insuficiente neste módulo' }, { status: 403 }),
    user: null, supabase: null,
  };
  if (!role) return negado;

  const ok: AuthResult = {
    error: null,
    user: {
      id: user.id, role, email: user.email ?? undefined, permissions,
      professionalId: typeof permissions.professional_id === 'string' ? permissions.professional_id : null,
    },
    supabase,
  };

  if (role === 'ADMIN') return ok;
  if (opts.allowRoles?.includes(role)) return ok;

  const area = areaDoModulo(modulo);
  if (role === 'studio_admin' && area === 'studio') return ok;
  if (role === 'academy_admin' && area === 'academy') return ok;
  if (role === 'loja_admin' && area === 'loja') return ok;

  if (role === 'studio_secretaria') {
    if (area !== 'studio') return negado;
    const explicita = permissions[modulo] as PermissionLevel | undefined;
    if (explicita) return nivelSuficiente(explicita, nivel) ? ok : negado;
    if (MODULOS_SENSIVEIS.includes(modulo)) return negado;
    return nivelSuficiente(DEFAULT_PERMISSIONS[modulo], nivel) ? ok : negado;
  }

  if (role === 'studio_profissional' || role === 'studio_auxiliar') {
    if (MODULOS_SENSIVEIS.includes(modulo)) return negado;
    const liberado = role === 'studio_profissional' ? opts.profissional : (opts.auxiliar ?? opts.profissional);
    return nivelSuficiente(liberado, nivel) ? ok : negado;
  }

  return negado;
}

/** Gestão do Studio: só ADMIN/studio_admin (equipe, financeiro estrutural). */
export async function requireStudioGestao(): Promise<AuthResult> {
  return requireAuth(['studio_admin']);
}

/**
 * ID do profissional vinculado ao usuário logado (profiles.permissions.
 * professional_id ou salon_professionals.user_id). Null se não vinculado.
 */
export async function getMeuProfissionalId(authUser: { id: string; professionalId?: string | null }): Promise<string | null> {
  if (authUser.professionalId) return authUser.professionalId;
  try {
    const admin = await getSupabaseServiceClient();
    const { data } = await admin
      .from('salon_professionals').select('id').eq('user_id', authUser.id).maybeSingle();
    return data?.id ?? null;
  } catch {
    return null;
  }
}

export function handleAuthError(result: AuthResult): NextResponse | null {
  return result.error;
}