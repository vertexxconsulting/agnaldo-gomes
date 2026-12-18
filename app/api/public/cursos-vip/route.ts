import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase-admin';

/**
 * Vitrine pública de cursos VIP (consumidor: app/academy/page.tsx).
 * Seleciona SÓ colunas de exibição (auditoria fase 3): nada de
 * stripe_payment_link, is_published, timestamps ou outros campos
 * administrativos que o `select('*')` anterior expunha a qualquer
 * visitante. price/original_price são o preço da vitrine (exibido no
 * card), por isso permanecem.
 */
const COLUNAS_PUBLICAS_CURSO =
  'id, title, description, content_topics, investment_options, format_text, certificate_included, thumbnail_url, is_featured, price, original_price';
const COLUNAS_PUBLICAS_AGENDA = 'id, date, time, location, available_spots';

export async function GET() {
  try {
    const { data: courses, error } = await supabaseAdmin
      .from('academy_vip_courses')
      .select(COLUNAS_PUBLICAS_CURSO)
      .eq('is_published', true)
      .order('is_featured', { ascending: false });

    if (error) throw error;

    // Fetch all active schedules regardless of course
    const { data: allSchedules, error: schedulesError } = await supabaseAdmin
      .from('academy_vip_schedules')
      .select(COLUNAS_PUBLICAS_AGENDA)
      .eq('is_active', true)
      .order('date', { ascending: true });

    if (schedulesError) throw schedulesError;

    const activeSchedules =
      allSchedules?.filter((s: any) => new Date(s.date) > new Date()) || [];

    // Inject the same universal free dates into every course
    const filteredCourses =
      courses?.map((c: any) => ({
        ...c,
        schedules: activeSchedules,
      })) || [];

    return NextResponse.json(filteredCourses);
  } catch (error) {
    console.error(
      '[api/public/cursos-vip] Erro ao buscar cursos:',
      error instanceof Error ? error.message : 'erro desconhecido'
    );
    return NextResponse.json({ error: 'Erro ao buscar cursos.' }, { status: 500 });
  }
}
