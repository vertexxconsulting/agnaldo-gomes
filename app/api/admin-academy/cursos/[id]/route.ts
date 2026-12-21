import { NextResponse } from 'next/server';
import { requireAcademyAuth } from '@/lib/api-auth';
import { getSupabaseServiceClient } from '@/lib/supabase/server';

function extractHotmartCode(url?: string | null): string | null {
  const clean = (url || '').trim();
  if (!clean) return null;
  const offMatch = clean.match(/[?&]off=([A-Za-z0-9_-]+)/i);
  if (offMatch?.[1]) return offMatch[1];
  const pathMatch = clean.match(/hotmart\.com\/([A-Za-z0-9_-]+)/i);
  if (pathMatch?.[1]) return pathMatch[1];
  return null;
}

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAcademyAuth();
  if (auth.error) return auth.error;

  const { id } = await params;

  try {
    const serviceClient = await getSupabaseServiceClient();
    const [{ data, error }, { data: mapping }] = await Promise.all([
      auth.supabase!.from('courses').select('*').eq('id', id).single(),
      serviceClient
        .from('hotmart_product_mapping')
        .select('*')
        .eq('course_id', id)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]);

    if (error) {
      console.error('[api/admin-academy/cursos/[id]] Erro ao buscar curso:', error);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({
      ...data,
      hotmart_link: data.hotmart_link || mapping?.hotmart_link || '',
      hotmart_product_id: data.hotmart_product_id || mapping?.hotmart_product_id || '',
      hotmart_offer_id: data.hotmart_offer_id || mapping?.hotmart_offer_id || '',
      hotmart_mapped: Boolean(
        data.hotmart_link ||
        data.hotmart_product_id ||
        (mapping && mapping.active !== false)
      ),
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
    const {
      title,
      description,
      thumbnail_url,
      duration_hours,
      tags,
      stripe_payment_link,
      hotmart_link,
      hotmart_product_id,
      hotmart_offer_id,
      price,
      current_price,
      original_price,
      certificate_bg_url,
      status,
    } = body;

    const payload: Record<string, unknown> = {};
    if (title !== undefined) payload.title = String(title).trim();
    if (description !== undefined) payload.description = description;
    if (thumbnail_url !== undefined) payload.thumbnail_url = thumbnail_url;
    // duration_hours nao existe em courses: ignorar para nao derrubar o update inteiro.
    void duration_hours;
    if (tags !== undefined) payload.tags = Array.isArray(tags) ? tags : [];
    if (stripe_payment_link !== undefined) payload.stripe_payment_link = stripe_payment_link;
    if (price !== undefined) payload.price = Number(price) || 0;
    if (current_price !== undefined) payload.current_price = current_price !== null ? Number(current_price) : null;
    if (original_price !== undefined) payload.original_price = original_price !== null ? Number(original_price) : null;
    if (certificate_bg_url !== undefined) payload.certificate_bg_url = certificate_bg_url;
    if (status !== undefined && ['DRAFT', 'PUBLISHED', 'ARCHIVED'].includes(status)) {
      payload.status = status;
    }

    const hasHotmartFields =
      hotmart_link !== undefined || hotmart_product_id !== undefined || hotmart_offer_id !== undefined;

    const cleanLink = hotmart_link !== undefined ? String(hotmart_link || '').trim() : undefined;
    const cleanProdId = hotmart_product_id !== undefined ? String(hotmart_product_id || '').trim() : undefined;
    const extractedCode = cleanLink !== undefined ? extractHotmartCode(cleanLink) : null;
    const cleanOfferId =
      hotmart_offer_id !== undefined && String(hotmart_offer_id || '').trim() !== ''
        ? String(hotmart_offer_id).trim()
        : extractedCode || (cleanLink === '' ? '' : undefined);

    if (cleanLink !== undefined) payload.hotmart_link = cleanLink;
    if (cleanProdId !== undefined) payload.hotmart_product_id = cleanProdId;
    if (cleanOfferId !== undefined) payload.hotmart_offer_id = cleanOfferId;

    let { data, error } = await auth.supabase!
      .from('courses')
      .update(payload)
      .eq('id', id)
      .select('*')
      .single();

    // Fallback seguro caso as colunas hotmart_* / current_price ainda não existam em `courses`
    if (error && /column .* does not exist/i.test(error.message)) {
      const safePayload = { ...payload };
      delete safePayload.hotmart_link;
      delete safePayload.hotmart_product_id;
      delete safePayload.hotmart_offer_id;
      delete safePayload.current_price;
      delete safePayload.original_price;
      delete safePayload.duration_hours;

      const retry = await auth.supabase!
        .from('courses')
        .update(safePayload)
        .eq('id', id)
        .select('*')
        .single();
      data = retry.data;
      error = retry.error;
    }

    if (error) {
      console.error('[api/admin-academy/cursos/[id]] Erro ao atualizar curso:', error);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    // Sincronizar automaticamente na tabela `hotmart_product_mapping`
    if (hasHotmartFields) {
      const serviceClient = await getSupabaseServiceClient();
      const { data: existingMap } = await serviceClient
        .from('hotmart_product_mapping')
        .select('id, hotmart_product_id, hotmart_offer_id')
        .eq('course_id', id)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      const nextProd = cleanProdId !== undefined ? (cleanProdId || null) : existingMap?.hotmart_product_id || null;
      const nextOffer = cleanOfferId !== undefined ? (cleanOfferId || null) : existingMap?.hotmart_offer_id || null;
      const hasAnyValue = Boolean(cleanLink || nextProd || nextOffer);

      if (existingMap?.id) {
        const updateMap: Record<string, any> = {
          hotmart_product_id: nextProd,
          hotmart_offer_id: nextOffer,
          active: hasAnyValue,
        };
        if (cleanLink !== undefined) updateMap.hotmart_link = cleanLink || null;

        const { error: mapErr } = await serviceClient
          .from('hotmart_product_mapping')
          .update(updateMap)
          .eq('id', existingMap.id);

        if (mapErr && /column .*hotmart_link.* does not exist/i.test(mapErr.message)) {
          delete updateMap.hotmart_link;
          await serviceClient.from('hotmart_product_mapping').update(updateMap).eq('id', existingMap.id);
        }
      } else if (hasAnyValue) {
        const insertMap: Record<string, any> = {
          course_id: id,
          hotmart_product_id: nextProd,
          hotmart_offer_id: nextOffer,
          hotmart_link: cleanLink || null,
          active: true,
        };
        const { error: mapErr } = await serviceClient.from('hotmart_product_mapping').insert(insertMap);
        if (mapErr && /column .*hotmart_link.* does not exist/i.test(mapErr.message)) {
          delete insertMap.hotmart_link;
          await serviceClient.from('hotmart_product_mapping').insert(insertMap);
        }
      }
    }

    return NextResponse.json({
      success: true,
      curso: {
        ...data,
        hotmart_link: cleanLink ?? data?.hotmart_link ?? '',
        hotmart_product_id: cleanProdId ?? data?.hotmart_product_id ?? '',
        hotmart_offer_id: cleanOfferId ?? data?.hotmart_offer_id ?? '',
      },
    });
  } catch (err) {
    console.error('[api/admin-academy/cursos/[id]] Erro inesperado:', err);
    const message = err instanceof Error ? err.message : 'Erro interno';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAcademyAuth();
  if (auth.error) return auth.error;

  const { id } = await params;

  try {
    const body = await req.json();
    const { status } = body;

    if (!status || !['DRAFT', 'PUBLISHED', 'ARCHIVED'].includes(status)) {
      return NextResponse.json(
        { error: 'Status inválido. Utilize DRAFT, PUBLISHED ou ARCHIVED.' },
        { status: 400 }
      );
    }

    const { data, error } = await auth.supabase!
      .from('courses')
      .update({ status, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select('*')
      .single();

    if (error) {
      console.error('[api/admin-academy/cursos/[id]] Erro no PATCH:', error);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ success: true, curso: data });
  } catch (err) {
    console.error('[api/admin-academy/cursos/[id]] Erro inesperado no PATCH:', err);
    const message = err instanceof Error ? err.message : 'Erro interno';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAcademyAuth();
  if (auth.error) return auth.error;

  const { id } = await params;

  try {
    // Fase 6: delete transacional via RPC (sql fase6_academy.sql).
    // Sem a RPC, fallback em ordem segura CHECANDO cada etapa — antes os
    // erros intermediários eram ignorados e sobrava curso pela metade.
    const serviceClient = await getSupabaseServiceClient();
    const rpc = await serviceClient.rpc('delete_course_cascade', { p_course_id: id });
    if (!rpc.error) return NextResponse.json({ success: true });
    if (!/delete_course_cascade|PGRST202|42883/.test(`${rpc.error.code} ${rpc.error.message}`)) {
      return NextResponse.json({ error: rpc.error.message }, { status: 500 });
    }
    const { data: modules, error: modErr } = await auth.supabase!.from('modules').select('id').eq('course_id', id);
    if (modErr) return NextResponse.json({ error: modErr.message }, { status: 500 });
    if (modules && modules.length > 0) {
      const moduleIds = modules.map((m: { id: string }) => m.id);
      const { error: e1 } = await auth.supabase!.from('lessons').delete().in('module_id', moduleIds);
      if (e1) return NextResponse.json({ error: `Erro ao excluir aulas: ${e1.message}` }, { status: 500 });
      const { error: e2 } = await auth.supabase!.from('modules').delete().in('id', moduleIds);
      if (e2) return NextResponse.json({ error: `Erro ao excluir módulos: ${e2.message}` }, { status: 500 });
    }
    const { error } = await auth.supabase!.from('courses').delete().eq('id', id);
    if (error) {
      console.error('[api/admin-academy/cursos/[id]] ERRO DETALHADO AO EXCLUIR:', JSON.stringify(error, null, 2));
      return NextResponse.json({ error: error.message, details: error }, { status: 500 });
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error('[api/admin-academy/cursos/[id]] Erro inesperado:', err);
    const message = err instanceof Error ? err.message : 'Erro interno';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
