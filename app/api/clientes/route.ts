import { NextResponse } from 'next/server';
import { upsertClienteMae } from '@/lib/crm-sync';
import { requireModulePermission, requireStudioGestao } from '@/lib/api-auth';
import { getSupabaseServiceClient } from '@/lib/supabase/server';

export async function GET(req: Request) {
  const auth = await requireModulePermission('clientes', 'read', { profissional: 'read', auxiliar: 'read' });
  if (auth.error) return auth.error;

  const { searchParams } = new URL(req.url);
  const search = searchParams.get('search');
  // fields=basico: telas que só mostram nomes não baixam CPF/e-mail/endereço
  const colunas = searchParams.get('fields') === 'basico' ? 'id, name, phone, birth_date' : '*';

  try {
    const supabase = await getSupabaseServiceClient();

    if (search && search.trim()) {
      const termo = search.trim();
      const cleanPhone = termo.replace(/\D/g, '');
      let query = supabase.from('salon_customers').select(colunas);
      if (cleanPhone.length >= 4) {
        query = query.or(`name.ilike.%${termo}%,phone.ilike.%${cleanPhone}%,cpf.ilike.%${termo}%`);
      } else {
        query = query.ilike('name', `%${termo}%`);
      }
      const { data, error } = await query.order('name').limit(100);
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
      return NextResponse.json(data || []);
    }

    // Conta o total de clientes para buscar as páginas concorrentemente
    const { count, error: countErr } = await supabase
      .from('salon_customers')
      .select('*', { count: 'exact', head: true });

    if (countErr) {
      console.error('[api/clientes] Erro ao contar clientes:', countErr);
      return NextResponse.json({ error: countErr.message }, { status: 500 });
    }

    const total = count || 0;
    const pages = Math.ceil(total / 1000);

    const promises = Array.from({ length: pages }, (_, i) => {
      const from = i * 1000;
      return supabase
        .from('salon_customers')
        .select(colunas)
        .order('name')
        .range(from, from + 999);
    });

    const results = await Promise.all(promises);
    
    let all: any[] = [];
    for (const res of results) {
      if (res.error) {
        console.error('[api/clientes] Erro em um dos lotes:', res.error);
      } else {
        all = all.concat(res.data || []);
      }
    }

    return NextResponse.json(all);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Erro interno';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(req: Request) {
  // Escrita completa: gestão ou secretária com clientes=write.
  // Profissional/auxiliar: só o cadastro rápido do meu-painel (nome+telefone,
  // sem id) e sem sobrescrever cadastro existente (permitirAtualizacao false).
  const authWrite = await requireModulePermission('clientes', 'write');
  let cadastroRapido = false;
  if (authWrite.error) {
    const authProf = await requireModulePermission('clientes', 'read', { profissional: 'read', auxiliar: 'read' });
    if (authProf.error || !authProf.user ||
        (authProf.user.role !== 'studio_profissional' && authProf.user.role !== 'studio_auxiliar')) {
      return authWrite.error;
    }
    cadastroRapido = true;
  }

  try {
    const body = await req.json();
    const { id, codigo, nome, telefone, email, cpf, endereco, nascimento, observacoes } = body;
    if (cadastroRapido && (id || codigo || email || cpf || endereco || nascimento || observacoes)) {
      return NextResponse.json({ error: 'Acesso negado: permissão insuficiente neste módulo' }, { status: 403 });
    }

    if (!nome || !telefone) {
      return NextResponse.json({ error: 'Nome e Telefone são obrigatórios.' }, { status: 400 });
    }

    const clienteSalvo = await upsertClienteMae({
      id,
      codigo: codigo ? parseInt(codigo, 10) : undefined,
      nome,
      telefone,
      email,
      cpf,
      endereco,
      nascimento,
      observacoes,
    }, { permitirAtualizacao: !cadastroRapido }); // cadastro rápido não sobrescreve cliente existente

    return NextResponse.json({ success: true, cliente: clienteSalvo });
  } catch (err) {
    console.error('[api/clientes] Erro ao salvar cliente no sistema mãe:', err);
    const message = err instanceof Error ? err.message : 'Erro interno';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function DELETE(req: Request) {
  const auth = await requireStudioGestao();
  if (auth.error) return auth.error;

  try {
    const { searchParams } = new URL(req.url);
    const id = searchParams.get('id');

    if (!id) {
      return NextResponse.json({ error: 'ID do cliente é obrigatório.' }, { status: 400 });
    }

    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    if (!isUUID) {
      return NextResponse.json({ error: 'ID do cliente inválido.' }, { status: 400 });
    }

    const supabase = await getSupabaseServiceClient();

    // Fase 5A — escolha documentada: BLOQUEIO com histórico, sem soft
    // delete. Apagar cliente apagava todos os agendamentos (e, em
    // cascata lógica, comissões/caixa ligados a eles). Soft delete foi
    // descartado por ora: não há coluna deleted_at e as listagens
    // (fetchClientes/GET) não filtram — o cliente "apagado" reapareceria.
    // Cliente com qualquer agendamento (histórico/financeiro) ou
    // registro de noiva não é apagado; sem histórico, apaga de verdade.
    const [agRes, noivaRes] = await Promise.all([
      supabase
        .from('salon_appointments')
        .select('id', { count: 'exact', head: true })
        .eq('customer_id', id),
      supabase
        .from('salon_bride_appointments')
        .select('id', { count: 'exact', head: true })
        .eq('customer_id', id),
    ]);
    if (agRes.error) {
      console.error('[api/clientes] Erro ao verificar histórico do cliente:', agRes.error);
      return NextResponse.json({ error: 'Não foi possível verificar o histórico do cliente.' }, { status: 500 });
    }
    // Tabela de noivas pode não existir em banco antigo: só bloqueia se contou.
    const qtdAgendamentos = agRes.count ?? 0;
    const qtdNoivas = noivaRes.error ? 0 : (noivaRes.count ?? 0);
    if (qtdAgendamentos > 0 || qtdNoivas > 0) {
      return NextResponse.json(
        {
          error: 'Cliente com histórico não pode ser apagado (agendamentos/financeiro seriam perdidos). Cancele os agendamentos futuros e mantenha o cadastro.',
          agendamentos: qtdAgendamentos,
          registros_noiva: qtdNoivas,
        },
        { status: 409 },
      );
    }

    const { data: apagados, error } = await supabase
      .from('salon_customers')
      .delete()
      .eq('id', id)
      .select('id');

    if (error) {
      console.error('[api/clientes] Erro ao excluir cliente:', error);
      return NextResponse.json({ error: 'Não foi possível excluir o cliente.' }, { status: 500 });
    }
    if (!apagados || apagados.length === 0) {
      return NextResponse.json({ error: 'Cliente não encontrado.' }, { status: 404 });
    }

    return NextResponse.json({ success: true, excluidos: apagados.length });
  } catch (err) {
    console.error('[api/clientes] Erro inesperado ao excluir:', err);
    return NextResponse.json({ error: 'Erro interno ao excluir cliente.' }, { status: 500 });
  }
}

export async function PATCH(req: Request) {
  const auth = await requireModulePermission('clientes', 'write');
  if (auth.error) return auth.error;

  try {
    const { id, telefone } = await req.json();
    if (!id || !telefone) {
      return NextResponse.json({ error: 'ID e Telefone são obrigatórios.' }, { status: 400 });
    }

    const { getSupabaseServiceClient } = await import('@/lib/supabase/server');
    const supabase = await getSupabaseServiceClient();

    const { data, error } = await supabase
      .from('salon_customers')
      .update({ phone: telefone })
      .eq('id', id)
      .select('id, name, phone')
      .single();

    if (error) throw error;

    return NextResponse.json({ success: true, cliente: data });
  } catch (err: any) {
    console.error('[api/clientes PATCH]', err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
