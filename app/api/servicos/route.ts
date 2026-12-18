import { NextResponse } from 'next/server';
import { requireModulePermission } from '@/lib/api-auth';
import { supabaseAdmin } from '@/lib/supabase-admin';

export async function GET() {
  const auth = await requireModulePermission('servicos', 'read', { profissional: 'read', auxiliar: 'read' });
  if (auth.error) return auth.error;

  try {
    const { data, error } = await supabaseAdmin
      .from('salon_services')
      .select('*')
      .order('name');

    if (error) {
      console.error('[api/servicos] Erro ao buscar serviços:', error);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json(data || []);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Erro interno';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(req: Request) {
  const auth = await requireModulePermission('servicos', 'write');
  if (auth.error) return auth.error;

  try {
    const body = await req.json();
    const { id, nome, categoria, duracao_min, preco, preco_maximo, preco_variavel, ativo, visivel_app, points_reward, points_cost, is_addon } = body;

    if (!nome || preco === undefined) {
      return NextResponse.json({ error: 'Nome e Preço são obrigatórios.' }, { status: 400 });
    }

    const payload: any = {
      name: String(nome).trim(),
      category: String(categoria || 'Geral').trim(),
      duration_minutes: Number(duracao_min) || 60,
      price: Number(preco),
      price_max: preco_maximo != null ? Number(preco_maximo) : null,
      is_variable_price: preco_variavel ?? false,
      active: ativo ?? true,
      visible_in_app: visivel_app ?? true,
    };

    if (is_addon !== undefined) payload.is_addon = is_addon;

    if (is_addon !== undefined) payload.is_addon = is_addon;

    if (is_addon !== undefined) payload.is_addon = is_addon;

    if (points_reward !== undefined) payload.points_reward = Number(points_reward);
    if (points_cost !== undefined) payload.points_cost = Number(points_cost);

    const isUUID = id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

    if (isUUID) {
      const { data, error } = await supabaseAdmin
        .from('salon_services')
        .update(payload)
        .eq('id', id)
        .select('*')
        .single();

      if (error) {
        console.error('[api/servicos] Erro ao atualizar serviço:', error);
        return NextResponse.json({ error: error.message }, { status: 500 });
      }
      return NextResponse.json({ success: true, servico: data });
    } else {
      const { data, error } = await supabaseAdmin
        .from('salon_services')
        .insert(payload)
        .select('*')
        .single();

      if (error) {
        console.error('[api/servicos] Erro ao criar serviço:', error);
        return NextResponse.json({ error: error.message }, { status: 500 });
      }
      return NextResponse.json({ success: true, servico: data });
    }
  } catch (err) {
    console.error('[api/servicos] Erro inesperado:', err);
    const message = err instanceof Error ? err.message : 'Erro interno';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function DELETE(req: Request) {
  const auth = await requireModulePermission('servicos', 'write');
  if (auth.error) return auth.error;

  try {
    const { searchParams } = new URL(req.url);
    const id = searchParams.get('id');

    if (!id) {
      return NextResponse.json({ error: 'ID do serviço é obrigatório.' }, { status: 400 });
    }

    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    if (!isUUID) {
      return NextResponse.json({ success: true, message: 'Mock id ignorado' });
    }

    // 1. Remove vínculos primeiro
    await supabaseAdmin.from('salon_professional_services').delete().eq('service_id', id);

    // 2. Remove o serviço
    const { error } = await supabaseAdmin
      .from('salon_services')
      .delete()
      .eq('id', id);

    if (error) {
      console.error('[api/servicos] Erro ao excluir serviço:', error);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error('[api/servicos] Erro inesperado ao excluir serviço:', err);
    const message = err instanceof Error ? err.message : 'Erro interno';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}