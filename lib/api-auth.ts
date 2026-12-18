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

export interface AuthResult {
  error: NextResponse | null;
  user: { id: string; role: Role; email?: string } | null;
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

  const { data: enrollment, error } = await supabase
    .from('course_enrollments')
    .select('id')
    .eq('user_id', user.id)
    .eq('course_id', cursoId)
    .maybeSingle();

  if (error) {
    console.error('[requireEnrollment] Erro ao verificar matrícula:', error);
    return {
      error: NextResponse.json({ error: 'Erro ao verificar acesso ao curso' }, { status: 500 }),
      user: null,
      supabase: null,
    };
  }

  if (!enrollment) {
    return {
      error: NextResponse.json(
        { error: 'Você não tem acesso a este curso. Faça a matrícula primeiro.' },
        { status: 403 }
      ),
      user: null,
      supabase: null,
    };
  }

  return baseAuth;
}

export function handleAuthError(result: AuthResult): NextResponse | null {
  return result.error;
}