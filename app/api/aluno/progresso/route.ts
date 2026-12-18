import { NextResponse } from 'next/server';
import { requireAlunoAuth } from '@/lib/api-auth';
import { getSupabaseServiceClient } from '@/lib/supabase/server';

/**
 * Progresso de aula validado no servidor (fase 6).
 * Antes o navegador fazia upsert direto em lesson_progress com
 * completed:true — dava para concluir o curso inteiro (e disparar o
 * certificado) sem assistir nada.
 *
 * Regra: para marcar concluída, o aluno precisa de matrícula ativa no
 * curso da aula e tempo de tela compatível com a duração da aula
 * (mínimo de 50% da duração, teto de exigência de 20 min para aulas
 * longas; aula sem duração cadastrada exige 60s). Desmarcar é livre.
 */
export async function POST(req: Request) {
  const auth = await requireAlunoAuth();
  if (auth.error) return auth.error;
  const user = auth.user!;

  let body: any;
  try { body = await req.json(); } catch { return NextResponse.json({ error: 'JSON inválido' }, { status: 400 }); }
  const aulaId = String(body?.aulaId || '');
  const concluida = body?.concluida === true;
  const tempoSegundos = Math.max(0, Math.min(6 * 3600, Number(body?.tempoSegundos) || 0));
  if (!aulaId) return NextResponse.json({ error: 'aulaId obrigatório' }, { status: 400 });

  const admin = await getSupabaseServiceClient();
  const { data: aula } = await admin.from('lessons').select('id, module_id, duration_minutes').eq('id', aulaId).maybeSingle();
  if (!aula) return NextResponse.json({ error: 'Aula não encontrada' }, { status: 404 });
  const { data: modulo } = await admin.from('modules').select('id, course_id').eq('id', aula.module_id).maybeSingle();
  if (!modulo) return NextResponse.json({ error: 'Módulo não encontrado' }, { status: 404 });

  const ehAdmin = ['ADMIN', 'academy_admin', 'studio_admin'].includes(user.role);
  if (!ehAdmin) {
    // Matrícula ativa (tolerante à ausência das colunas do SQL fase6).
    let matricula: any = null;
    const res = await admin.from('course_enrollments').select('id, status, expires_at').eq('user_id', user.id).eq('course_id', modulo.course_id).maybeSingle();
    if (res.error && (res.error.code === '42703' || res.error.code === 'PGRST204')) {
      const retry = await admin.from('course_enrollments').select('id').eq('user_id', user.id).eq('course_id', modulo.course_id).maybeSingle();
      matricula = retry.data;
    } else matricula = res.data;
    const status = String(matricula?.status || 'active').toLowerCase();
    const expirada = Boolean(matricula?.expires_at && new Date(matricula.expires_at).getTime() < Date.now());
    if (!matricula || expirada || ['cancelled','canceled','revoked','expired','suspended','refunded','inactive'].includes(status)) {
      return NextResponse.json({ error: 'Matrícula não ativa neste curso' }, { status: 403 });
    }
  }

  if (concluida && !ehAdmin) {
    const duracaoSeg = (Number(aula.duration_minutes) || 0) * 60;
    const minimo = duracaoSeg > 0 ? Math.min(Math.ceil(duracaoSeg * 0.5), 20 * 60) : 60;
    // Tempo já registrado conta junto (aluno que assistiu em duas sessões).
    let jaAssistido = 0;
    const prev = await admin.from('lesson_progress').select('watched_seconds').eq('user_id', user.id).eq('lesson_id', aulaId).maybeSingle();
    if (!prev.error) jaAssistido = Number((prev.data as any)?.watched_seconds) || 0;
    if (tempoSegundos + jaAssistido < minimo) {
      return NextResponse.json(
        { error: `Assista à aula antes de concluir (mínimo de ${Math.ceil(minimo / 60)} min nesta aula).`, minimoSegundos: minimo },
        { status: 422 }
      );
    }
  }

  const payload: Record<string, any> = {
    user_id: user.id,
    lesson_id: aulaId,
    completed: concluida,
    completed_at: concluida ? new Date().toISOString() : null,
  };
  let { error } = await admin.from('lesson_progress').upsert(
    { ...payload, watched_seconds: tempoSegundos },
    { onConflict: 'user_id,lesson_id' }
  );
  if (error && (error.code === '42703' || error.code === 'PGRST204' || /watched_seconds/.test(error.message))) {
    ({ error } = await admin.from('lesson_progress').upsert(payload, { onConflict: 'user_id,lesson_id' }));
  }
  if (error) return NextResponse.json({ error: 'Erro ao salvar progresso' }, { status: 500 });
  return NextResponse.json({ success: true });
}
