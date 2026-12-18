import { NextResponse } from 'next/server';
import { requireAcademyAuth } from '@/lib/api-auth';

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAcademyAuth();
  if (auth.error) return auth.error;

  const { id } = await params;

  try {
    // 1. Buscar todos os cursos disponíveis
    const { data: cursos, error: cursosError } = await auth.supabase!
      .from('courses')
      .select('id, title')
      .order('title');

    if (cursosError) {
      return NextResponse.json({ error: 'Erro ao buscar cursos' }, { status: 500 });
    }

    // 2. Buscar acessos atuais do usuário
    const { data: acessos, error: acessosError } = await auth.supabase!
      .from('course_enrollments')
      .select('course_id')
      .eq('user_id', id);

    if (acessosError) {
      return NextResponse.json({ error: 'Erro ao buscar acessos do usuário' }, { status: 500 });
    }

    const acessosAtuais = acessos?.map((a: { course_id: string }) => a.course_id) ?? [];

    return NextResponse.json({
      cursos: cursos || [],
      acessos: acessosAtuais,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Erro interno';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAcademyAuth();
  if (auth.error) return auth.error;

  const { id } = await params;

  try {
    const body = await req.json();
    const { courseIds } = body;

    if (!Array.isArray(courseIds)) {
      return NextResponse.json({ error: 'Formato inválido para courseIds' }, { status: 400 });
    }

    // Fase 6: troca atômica por diff — insere os novos ANTES de remover
    // os que saíram; se o insert falhar, o aluno mantém os acessos atuais
    // (antes apagava tudo e, se o insert falhasse, ficava sem acesso).
    const desejados: string[] = Array.from(new Set(courseIds.map((c: unknown) => String(c))));
    const { data: atuaisRows, error: atuaisError } = await auth.supabase!
      .from('course_enrollments')
      .select('course_id')
      .eq('user_id', id);
    if (atuaisError) {
      return NextResponse.json({ error: 'Erro ao ler acessos atuais' }, { status: 500 });
    }
    const atuais = new Set<string>((atuaisRows || []).map((r: { course_id: string }) => String(r.course_id)));
    const adicionar = desejados.filter((c) => !atuais.has(c));
    const remover = Array.from(atuais).filter((c) => !desejados.includes(c));

    if (adicionar.length > 0) {
      const { error: insertError } = await auth.supabase!
        .from('course_enrollments')
        .upsert(adicionar.map((courseId) => ({ user_id: id, course_id: courseId })), { onConflict: 'user_id,course_id', ignoreDuplicates: true });
      if (insertError) {
        return NextResponse.json({ error: 'Erro ao salvar novos acessos (nenhum acesso foi removido)' }, { status: 500 });
      }
    }
    if (remover.length > 0) {
      const { error: deleteError } = await auth.supabase!
        .from('course_enrollments')
        .delete()
        .eq('user_id', id)
        .in('course_id', remover);
      if (deleteError) {
        return NextResponse.json({ error: 'Novos acessos salvos, mas houve erro ao remover os antigos' }, { status: 500 });
      }
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Erro interno';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
