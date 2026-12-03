import { NextResponse } from 'next/server';
import { requireAcademyAuth, requireAlunoAuth } from '@/lib/api-auth';
import { getSupabaseServiceClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

/** Extrai o código da oferta/HotLink de uma URL Hotmart (ex: ?off=abc123 ou pay.hotmart.com/M123456) */
function extractHotmartCode(url?: string | null): string | null {
  const clean = (url || '').trim();
  if (!clean) return null;
  const offMatch = clean.match(/[?&]off=([A-Za-z0-9_-]+)/i);
  if (offMatch?.[1]) return offMatch[1];
  const pathMatch = clean.match(/hotmart\.com\/([A-Za-z0-9_-]+)/i);
  if (pathMatch?.[1]) return pathMatch[1];
  return null;
}

export async function GET() {
  const auth = await requireAlunoAuth();
  if (auth.error) return auth.error;

  try {
    const serviceClient = await getSupabaseServiceClient();
    const [{ data: courses, error }, { data: mappings }] = await Promise.all([
      auth.supabase!.from('courses').select('*').order('created_at', { ascending: false }),
      serviceClient.from('hotmart_product_mapping').select('*').eq('active', true),
    ]);

    if (error) {
      console.error('[api/admin-academy/cursos] Erro ao buscar cursos:', error);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const mappingByCourse = new Map<string, any>();
    for (const m of mappings || []) {
      if (m.course_id && !mappingByCourse.has(m.course_id)) {
        mappingByCourse.set(m.course_id, m);
      }
    }

    // Contar aulas, matrículas e horas assistidas reais por curso
    const cursosComDadosReais = await Promise.all(
      (courses || []).map(async (c: any) => {
        const [modulesRes, enrollRes] = await Promise.all([
          auth.supabase!.from('modules').select('id').eq('course_id', c.id),
          auth.supabase!.from('course_enrollments').select('*', { count: 'exact', head: true }).eq('course_id', c.id),
        ]);

        const modIds = (modulesRes.data || []).map((m: any) => m.id);
        let totalAulas = 0;
        let horasAssistidas = 0;

        if (modIds.length > 0) {
          const { data: lessonsData, count } = await auth.supabase!
            .from('lessons')
            .select('id, duration_minutes', { count: 'exact' })
            .in('module_id', modIds);
          totalAulas = count || 0;

          const lessonIds = (lessonsData || []).map((l: any) => l.id);
          if (lessonIds.length > 0) {
            const { data: progressData } = await auth.supabase!
              .from('lesson_progress')
              .select('lesson_id, completed')
              .in('lesson_id', lessonIds)
              .eq('completed', true);

            if (progressData && progressData.length > 0) {
              const completedSet = new Set(progressData.map((p: any) => p.lesson_id));
              const totalMinutosAssistidos = (lessonsData || [])
                .filter((l: any) => completedSet.has(l.id))
                .reduce((acc: number, l: any) => acc + (Number(l.duration_minutes) || 15), 0);
              horasAssistidas = Math.round((totalMinutosAssistidos / 60) * 10) / 10;
            }
          }
        }

        const mapped = mappingByCourse.get(c.id);

        return {
          ...c,
          hotmart_link: c.hotmart_link || mapped?.hotmart_link || '',
          hotmart_product_id: c.hotmart_product_id || mapped?.hotmart_product_id || '',
          hotmart_offer_id: c.hotmart_offer_id || mapped?.hotmart_offer_id || '',
          hotmart_mapped: Boolean(c.hotmart_link || c.hotmart_product_id || mapped),
          totalAulas,
          enrollmentsCount: enrollRes.count || 0,
          horasAssistidas,
        };
      })
    );

    return NextResponse.json(cursosComDadosReais);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Erro interno';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(req: Request) {
  const auth = await requireAcademyAuth();
  if (auth.error) return auth.error;

  try {
    const body = await req.json();
    const { title, description, thumbnail_url, price, hotmart_link, hotmart_product_id, hotmart_offer_id } = body;

    if (!title) {
      return NextResponse.json({ error: 'Título do curso é obrigatório.' }, { status: 400 });
    }

    const slug = String(title)
      .trim()
      .toLowerCase()
      .replace(/[\s_]+/g, '-')
      .replace(/[^\w-]+/g, '') + '-' + Date.now().toString().slice(-4);

    const cleanLink = (hotmart_link || '').trim();
    const cleanProdId = (hotmart_product_id || '').trim();
    const cleanOfferId = (hotmart_offer_id || '').trim() || extractHotmartCode(cleanLink) || '';

    const fullPayload: Record<string, any> = {
      title: String(title).trim(),
      slug,
      description: description || '',
      thumbnail_url: thumbnail_url || '',
      price: price !== undefined ? Number(price) || 0 : 0,
      status: 'DRAFT',
    };

    if (cleanLink) fullPayload.hotmart_link = cleanLink;
    if (cleanProdId) fullPayload.hotmart_product_id = cleanProdId;
    if (cleanOfferId) fullPayload.hotmart_offer_id = cleanOfferId;

    let { data, error } = await auth.supabase!
      .from('courses')
      .insert(fullPayload)
      .select('*')
      .single();

    // Fallback caso as colunas hotmart_* ainda não tenham sido criadas em `courses`
    if (error && /column .* does not exist/i.test(error.message)) {
      const basePayload = {
        title: String(title).trim(),
        slug,
        description: description || '',
        thumbnail_url: thumbnail_url || '',
        price: price !== undefined ? Number(price) || 0 : 0,
        status: 'DRAFT',
      };
      const retry = await auth.supabase!.from('courses').insert(basePayload).select('*').single();
      data = retry.data;
      error = retry.error;
    }

    if (error || !data) {
      console.error('[api/admin-academy/cursos] Erro ao criar curso:', error);
      return NextResponse.json({ error: error?.message || 'Erro ao criar curso' }, { status: 500 });
    }

    // Sincronizar vínculo na tabela `hotmart_product_mapping`
    if (cleanLink || cleanProdId || cleanOfferId) {
      const serviceClient = await getSupabaseServiceClient();
      const { data: existingMap } = await serviceClient
        .from('hotmart_product_mapping')
        .select('id')
        .eq('course_id', data.id)
        .maybeSingle();

      const mapPayload: Record<string, any> = {
        course_id: data.id,
        hotmart_product_id: cleanProdId || null,
        hotmart_offer_id: cleanOfferId || null,
        active: true,
      };

      if (existingMap?.id) {
        await serviceClient.from('hotmart_product_mapping').update(mapPayload).eq('id', existingMap.id);
      } else {
        await serviceClient.from('hotmart_product_mapping').insert(mapPayload);
      }
    }

    return NextResponse.json({ success: true, curso: data });
  } catch (err) {
    console.error('[api/admin-academy/cursos] Erro inesperado:', err);
    const message = err instanceof Error ? err.message : 'Erro interno';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
