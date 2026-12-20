import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase-admin';
import { normalizarWhatsapp } from '@/lib/academy-curso-publico';

/**
 * Vitrine pública de um curso online (consumidor:
 * app/academy/curso/[slug]/page.tsx). Só curso PUBLISHED e só colunas
 * de exibição — nada de campo interno/administrativo. A grade
 * curricular traz títulos e durações das aulas, nunca o conteúdo
 * (vídeo/texto) da aula.
 *
 * O parâmetro aceita slug ou id (links antigos e cards usam os dois).
 */
// Só colunas comprovadas em produção (mesmo conjunto que a vitrine
// app/academy/page.tsx seleciona ao vivo). duration_hours/level NÃO
// existem em courses (nenhuma migração as cria; só código client as
// pedia) — incluí-las fazia o PostgREST recusar a query inteira e a
// rota respondia 500 para todo curso. Vão como null na resposta.
const COLUNAS_CURSO =
  'id, slug, title, description, thumbnail_url, price, current_price, original_price, hotmart_link';

export async function GET(_req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const chave = decodeURIComponent(slug || '').trim();
  if (!chave) {
    return NextResponse.json({ error: 'Curso não encontrado.' }, { status: 404 });
  }

  try {
    // UUID não é slug válido de cadastro; tenta pela coluna certa.
    const ehUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(chave);
    let query = supabaseAdmin.from('courses').select(COLUNAS_CURSO).eq('status', 'PUBLISHED');
    query = ehUuid ? query.eq('id', chave) : query.eq('slug', chave);
    const { data: curso, error } = await query.maybeSingle();

    if (error) throw error;
    if (!curso) {
      return NextResponse.json({ error: 'Curso não encontrado.' }, { status: 404 });
    }

    const [{ data: modulos }, { data: loja }] = await Promise.all([
      supabaseAdmin
        .from('modules')
        .select('id, title, order_index, lessons (id, title, duration_minutes, order_index)')
        .eq('course_id', curso.id)
        .order('order_index', { ascending: true }),
      supabaseAdmin.from('loja_settings').select('whatsapp_contato').limit(1).maybeSingle(),
    ]);

    const grade = (modulos || []).map((m: any) => ({
      id: m.id,
      title: m.title,
      aulas: [...(m.lessons || [])]
        .sort((a: any, b: any) => (a.order_index ?? 0) - (b.order_index ?? 0))
        .map((l: any) => ({ id: l.id, title: l.title, duration_minutes: l.duration_minutes ?? null })),
    }));

    return NextResponse.json(
      {
        curso: { ...curso, duration_hours: null, level: null },
        modulos: grade,
        whatsapp_contato: normalizarWhatsapp(loja?.whatsapp_contato),
      },
      { headers: { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300' } }
    );
  } catch (error) {
    console.error(
      '[api/public/curso-online] Erro ao buscar curso:',
      error instanceof Error ? error.message : 'erro desconhecido'
    );
    return NextResponse.json({ error: 'Erro ao buscar curso.' }, { status: 500 });
  }
}
