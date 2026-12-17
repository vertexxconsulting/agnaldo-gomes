import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { getSupabaseServerClient, getSupabaseServiceClient } from '@/lib/supabase/server';

/**
 * Define a senha do próprio usuário logado e desliga a troca obrigatória
 * da senha padrão (app_metadata.must_change_password).
 *
 * Usos:
 * - Primeiro acesso com senha padrão: manda currentPassword (a padrão) +
 *   newPassword. A atual é conferida e a nova precisa ser diferente.
 * - Recuperação por e-mail ("esqueci a senha"): a sessão veio do link;
 *   manda só newPassword. Se a nova for igual à atual (ex.: tentar manter
 *   a senha padrão), é recusada.
 */
export async function POST(req: Request) {
  try {
    const supabase = await getSupabaseServerClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user || !user.email) {
      return NextResponse.json({ error: 'Sessão inválida ou expirada. Faça login de novo.' }, { status: 401 });
    }

    const body = await req.json().catch(() => ({}));
    const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
    const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';

    if (newPassword.length < 8) {
      return NextResponse.json({ error: 'A nova senha deve ter pelo menos 8 caracteres.' }, { status: 400 });
    }
    if (newPassword.length > 72) {
      return NextResponse.json({ error: 'A nova senha deve ter no máximo 72 caracteres.' }, { status: 400 });
    }
    if (currentPassword && newPassword === currentPassword) {
      return NextResponse.json({ error: 'A nova senha precisa ser diferente da senha padrão.' }, { status: 400 });
    }

    // Cliente anônimo descartável só para conferir senha (não mexe nos cookies).
    const anon = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      { auth: { autoRefreshToken: false, persistSession: false } }
    );
    const senhaConfere = async (password: string) => {
      const { error } = await anon.auth.signInWithPassword({ email: user.email!, password });
      return !error;
    };

    if (currentPassword) {
      if (!(await senhaConfere(currentPassword))) {
        return NextResponse.json({ error: 'Senha atual incorreta. Confira a senha padrão que você recebeu.' }, { status: 400 });
      }
    } else if (await senhaConfere(newPassword)) {
      // Sem senha atual informada (recuperação por e-mail): a nova não pode
      // ser a mesma que já está valendo — senão a senha padrão continuaria ativa.
      return NextResponse.json({ error: 'A nova senha precisa ser diferente da senha atual.' }, { status: 400 });
    }

    const admin = await getSupabaseServiceClient();
    const { data: existing } = await admin.auth.admin.getUserById(user.id);
    const { error: updateError } = await admin.auth.admin.updateUserById(user.id, {
      password: newPassword,
      app_metadata: {
        ...(existing?.user?.app_metadata || {}),
        must_change_password: false,
      },
    });
    if (updateError) {
      return NextResponse.json({ error: 'Não foi possível salvar a nova senha. Tente de novo.' }, { status: 500 });
    }

    return NextResponse.json({ success: true });
  } catch {
    return NextResponse.json({ error: 'Não foi possível salvar a nova senha. Tente de novo.' }, { status: 500 });
  }
}
