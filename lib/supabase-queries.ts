/**
 * Queries Supabase para o Sistema de Gestão.
 * Centraliza todas as chamadas ao backend.
 *
 * IMPORTANTE: o banco real usa o schema `supabase_schema_full.sql` — tabelas
 * `salon_*` com colunas em inglês. Esta camada traduz entre os tipos do app
 * (gestao-types, em português) e as tabelas reais, para que as telas não
 * precisem conhecer o schema físico.
 */
import { supabase } from './supabase';
import { ordenarProfissionais } from './profissionais-ordem';
import type {
  Cliente, Profissional, Servico, ProfissionalServico,
  Agendamento, BloqueioAgenda, StatusAgendamento, CanalAgendamento,
  ProdutoEstoque, MovimentacaoEstoque, ServicoProduto,
  RegraComissao, Comissao, ParcelaComissao, FormaPagamento,
  InsumoAtendimento, ItemComanda, PaymentFee, ConfigTaxas,
  PeriodoRecebimentoComissao, ComandaMultiProfissional, ProcedimentoComanda
} from './gestao-types';

export function isUUID(str: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str);
}

// Função auxiliar para silenciar erros esperados de tabelas não criadas ou IDs não-UUID (fallback para mock)
function logSupabaseError(context: string, error: any) {
  if (
    error?.message?.includes('Could not find the table') || 
    error?.code === '42P01' || 
    error?.code === '22P02' ||
    error?.message?.includes('invalid input syntax for type uuid')
  ) return;
  console.error(context, error?.message || error);
}

// ── TABELAS REAIS (schema full) ────────────────────────────
const TBL = {
  clientes: 'salon_customers',
  profissionais: 'salon_professionals',
  servicos: 'salon_services',
  profServicos: 'salon_professional_services',
  agendamentos: 'salon_appointments',
  bloqueios: 'salon_schedule_blocks',
  appointment_items: 'salon_appointment_items',
} as const;

// ── ENUMS (DB usa UPPERCASE, app usa minúsculas) ───────────
const STATUS_TO_DB: Record<StatusAgendamento, string> = {
  pendente: 'PENDING',
  confirmado: 'CONFIRMED',
  em_atendimento: 'IN_PROGRESS',
  concluido: 'COMPLETED',
  cancelado: 'CANCELLED',
  no_show: 'NO_SHOW',
};
const STATUS_FROM_DB: Record<string, StatusAgendamento> = {
  PENDING: 'pendente',
  CONFIRMED: 'confirmado',
  IN_PROGRESS: 'em_atendimento',
  COMPLETED: 'concluido',
  CANCELLED: 'cancelado',
  NO_SHOW: 'no_show',
};
const CANAL_TO_DB: Record<CanalAgendamento, string> = {
  online: 'ONLINE',
  recepcao: 'RECEPTION',
  manual: 'MANUAL',
};
const CANAL_FROM_DB: Record<string, CanalAgendamento> = {
  ONLINE: 'online',
  RECEPTION: 'recepcao',
  MANUAL: 'manual',
};

function horaCurta(t: string | null | undefined): string {
  if (!t) return '';
  return t.slice(0, 5);
}

// ── MAPPERS row → app type ─────────────────────────────────

type Row = Record<string, any>;

function mapCliente(r: Row): Cliente {
  return {
    id: r.id,
    codigo: r.codigo,
    nome: r.name ?? '',
    telefone: r.phone ?? '',
    email: r.email ?? null,
    cpf: r.cpf ?? null,
    endereco: r.address ?? null,
    nascimento: r.birth_date ?? r.data_nascimento ?? null,
    observacoes: r.notes ?? null,
    criado_em: r.created_at ?? '',
    atualizado_em: r.updated_at ?? undefined,
    loyalty_points: r.loyalty_points ?? 0,
  };
}

function mapProfissional(r: Row): Profissional {
  const schedBruta = (r.weekly_schedule ?? {}) as any;
  const metaPin = schedBruta?._meta?.stock_pin;
  // PIN de estoque nunca vai para o objeto do front (fase 4): a validação
  // é no servidor (POST /api/admin/estoque/pin). Sai stock_pin e o
  // _meta.stock_pin da jornada; fica só o booleano stock_pin_definido.
  const sched = { ...schedBruta };
  if (sched._meta && typeof sched._meta === 'object') {
    const { stock_pin: _metaPinOmitido, ...metaResto } = sched._meta;
    sched._meta = metaResto;
  }
  const stockPinDefinido = Boolean(r.stock_pin_definido ?? metaPin ?? r.stock_pin);
  const metaPeriodo = sched?._meta?.periodo_recebimento;
  const rawCat = r.categoria ?? r.category ?? null;
  const dbCategoria = typeof rawCat === 'string' && rawCat.trim() ? rawCat.trim() : null;
  const cargoVal = r.cargo ?? r.role_title ?? sched?._meta?.role_title ?? sched?._meta?.cargo ?? null;
  const catIsExplicitNonAux = Boolean(
    dbCategoria &&
    dbCategoria.toLowerCase() !== 'cabelo' &&
    !dbCategoria.toLowerCase().includes('auxiliar')
  );
  const isAux = Boolean(
    (dbCategoria && dbCategoria.toLowerCase().includes('auxiliar')) ||
    (!catIsExplicitNonAux && (
      r.is_auxiliar ||
      sched?._meta?.is_auxiliar ||
      (typeof cargoVal === 'string' && cargoVal.toLowerCase().includes('auxiliar')) ||
      (Array.isArray(r.specialties) && r.specialties.some((s: string) => typeof s === 'string' && s.toLowerCase().includes('auxiliar')))
    ))
  );
  const finalCategoria = dbCategoria
    ? (isAux && dbCategoria.toLowerCase() === 'cabelo' ? 'Auxiliar (Cabelo)' : dbCategoria)
    : (isAux ? 'Auxiliar (Cabelo)' : null);
  return {
    id: r.id,
    nome: r.name ?? r.nome ?? '',
    foto_url: r.photo_url ?? r.foto_url ?? r.avatar_url ?? null,
    avatar_url: r.avatar_url ?? r.photo_url ?? r.foto_url ?? null,
    categoria: finalCategoria,
    especialidades: r.specialties ?? r.especialidades ?? [],
    ativo: r.active ?? r.ativo ?? true,
    jornada_semanal: sched as Profissional['jornada_semanal'],
    stock_pin: null,
    stock_pin_definido: stockPinDefinido,
    periodo_recebimento: (r.commission_frequency || metaPeriodo || 'semanal') as PeriodoRecebimentoComissao,
    criado_em: r.created_at ?? '',
    atualizado_em: r.updated_at ?? undefined,
    user_id: r.user_id ?? r.profile_id ?? null,
    email: r.email ?? null,
    cargo: isAux ? 'Auxiliar (Cabelo)' : (dbCategoria || cargoVal),
    role_title: r.role_title ?? (isAux ? 'Auxiliar (Cabelo)' : (dbCategoria || cargoVal)),
    is_auxiliar: isAux,
    comissao_padrao: r.comissao_padrao != null ? Number(r.comissao_padrao) : undefined,
    product_commission_pct: (r.product_commission_pct != null && Number(r.product_commission_pct) > 0) ? Number(r.product_commission_pct) : 10,
    // stock_pin_definido ainda não está no tipo Profissional (gestao-types);
    // as telas leem via (prof as any).stock_pin_definido.
  } as Profissional;
}

function mapServico(r: Row): Servico {
  return {
    id: r.id,
    nome: r.name ?? '',
    categoria: r.category ?? 'Geral',
    duracao_min: r.duration_minutes ?? 30,
    preco: Number(r.price ?? 0),
    preco_maximo: r.price_max != null ? Number(r.price_max) : null,
    preco_variavel: r.is_variable_price ?? false,
    ativo: r.active ?? true,
    visivel_app: r.visible_in_app ?? true,
    points_reward: r.points_reward ?? 0,
    points_cost: r.points_cost ?? 0,
    is_addon: r.is_addon ?? false,
  };
}

function mapProfServico(r: Row): ProfissionalServico {
  return { profissional_id: r.professional_id, servico_id: r.service_id };
}

function mapAgendamento(r: Row): Agendamento {
  const rawSubs = Array.isArray(r.sub_services) ? r.sub_services : [];
  const metaObj = rawSubs.find((s: any) => s?._meta) || {};
  const metaAllowOverlap = Boolean(metaObj.allow_overlap);
  const cleanSubs = rawSubs.filter((s: any) => !s?._meta);

  // Status financeiro: PENDING_CONFIRMATION (Pré-fechamento pela secretaria) ou CONFIRMED (Confirmado pela gestão)
  let finStatus = 'PENDING_CONFIRMATION';
  if (r.financial_status === 'CONFIRMED' || metaObj.financial_status === 'CONFIRMED') {
    finStatus = 'CONFIRMED';
  } else if (r.financial_status === 'PENDING_CONFIRMATION' || metaObj.financial_status === 'PENDING_CONFIRMATION') {
    finStatus = 'PENDING_CONFIRMATION';
  } else if (r.payment_method && r.status === 'COMPLETED') {
    finStatus = 'CONFIRMED';
  }

  // Auxiliares (assistant_ids na coluna dedicada ou em _meta.auxiliares_ids)
  const auxiliares: string[] = Array.isArray(r.assistant_ids) && r.assistant_ids.length > 0
    ? r.assistant_ids
    : (Array.isArray(metaObj.auxiliares_ids) ? metaObj.auxiliares_ids : []);

  const prodCost = r.product_cost != null 
    ? Number(r.product_cost) 
    : (metaObj.product_cost != null ? Number(metaObj.product_cost) : 0);

  const insumosDet = Array.isArray(metaObj.insumos_procedimento) 
    ? metaObj.insumos_procedimento 
    : [];

  return {
    id: r.id,
    cliente_id: r.customer_id,
    profissional_id: r.professional_id,
    servico_id: r.service_id,
    sub_servicos: cleanSubs,
    auxiliares_ids: auxiliares,
    allow_overlap: Boolean(r.allow_overlap || metaAllowOverlap),
    is_fixed: Boolean(r.is_fixed),
    recurrence_type: r.recurrence_type || null,
    recurrence_custom_day: r.recurrence_custom_day != null ? Number(r.recurrence_custom_day) : null,
    data: r.date ?? '',
    hora_inicio: horaCurta(r.start_time),
    hora_fim: horaCurta(r.end_time),
    status: STATUS_FROM_DB[r.status] ?? 'pendente',
    canal: CANAL_FROM_DB[r.channel] ?? 'online',
    payment_method: r.payment_method ?? null,
    total_amount: r.total_amount != null ? Number(r.total_amount) : null,
    product_cost: prodCost,
    insumos_detalhes: insumosDet,
    split_comissao: metaObj.split_comissao || undefined,
    comanda_unificada: metaObj.comanda_unificada || undefined,
    unificado_em_id: metaObj.unificado_em_id || null,
    financial_status: finStatus,
    desconto_valor: metaObj.desconto_valor != null ? Number(metaObj.desconto_valor) : undefined,
    desconto_pct: metaObj.desconto_pct != null ? Number(metaObj.desconto_pct) : undefined,
    pacote_utilizado_id: metaObj.pacote_utilizado_id || undefined,
    pacote_nome: metaObj.pacote_nome || undefined,
    descontado_pacote: Boolean(metaObj.descontado_pacote),
    agnaldo_recebe_comissao: metaObj.agnaldo_recebe_comissao !== undefined ? Boolean(metaObj.agnaldo_recebe_comissao) : true,
    pre_fechado_por: metaObj.pre_fechado_por || null,
    pre_fechado_em: metaObj.pre_fechado_em || null,
    confirmed_at: r.confirmed_at || metaObj.confirmed_at || null,
    confirmed_by: r.confirmed_by || metaObj.confirmed_by || null,
    observacoes: null,
    criado_em: r.created_at ?? '',
    atualizado_em: r.updated_at ?? undefined,
  };
}

function mapBloqueio(r: Row): BloqueioAgenda {
  return {
    id: r.id,
    profissional_id: r.professional_id,
    data_inicio: (r.start_time ?? '').slice(0, 10),
    data_fim: (r.end_time ?? '').slice(0, 10),
    motivo: r.reason ?? '',
    criado_em: r.created_at ?? '',
  };
}

// ── CLIENTES ─────────────────────────────────────────────

export async function fetchClientes(): Promise<Cliente[]> {
  try {
    const res = await fetch('/api/clientes');
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data)) {
        return data.map(mapCliente);
      }
    }
  } catch (err) {
    console.warn('[fetchClientes] API server falhou, tentando client-side:', err);
  }

  const { count, error: countErr } = await supabase
    .from(TBL.clientes)
    .select('*', { count: 'exact', head: true });

  if (countErr) {
    logSupabaseError('[supabase] fetchClientes count error:', countErr);
    return [];
  }

  const total = count || 0;
  const pages = Math.ceil(total / 1000);

  const promises = Array.from({ length: pages }, (_, i) => {
    const from = i * 1000;
    return supabase
      .from(TBL.clientes)
      .select('*')
      .order('name')
      .range(from, from + 999);
  });

  const results = await Promise.all(promises);
  let all: any[] = [];
  for (const res of results) {
    if (res.error) {
      logSupabaseError('[supabase] fetchClientes batch error:', res.error);
    } else {
      all = all.concat(res.data || []);
    }
  }

  return all.map(mapCliente);
}

export async function fetchClientePorId(id: string): Promise<Cliente | null> {
  const { data, error } = await supabase
    .from(TBL.clientes)
    .select('*')
    .eq('id', id)
    .single();

  if (error) {
    console.error('[supabase] fetchClientePorId error for id', id, ':', error.message);
    return null;
  }
  return mapCliente(data);
}

// ── PROFISSIONAIS ────────────────────────────────────────

export async function fetchProfissionais(): Promise<Profissional[]> {
  try {
    const res = await fetch('/api/profissionais');
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data)) {
        return ordenarProfissionais(data.map(mapProfissional));
      }
    }
  } catch (err) {
    console.warn('[fetchProfissionais] API server falhou, tentando client-side:', err);
  }

  // Fallback client-side: colunas explícitas, SEM a coluna stock_pin.
  // RESÍDUO conhecido: weekly_schedule ainda vem inteiro porque a jornada
  // (dias/_meta de período e auxiliar) mora nele, e o _meta pode carregar
  // o PIN (hasheado após a migração; texto puro legado até a 1ª validação
  // ou redefinição). mapProfissional remove o PIN do objeto entregue às
  // telas, mas quem lê a resposta crua do Supabase com sessão válida ainda
  // enxerga o _meta — fechar isso é a fase de RLS/view sem _meta.
  const { data, error } = await supabase
    .from(TBL.profissionais)
    .select('id, name, photo_url, categoria, specialties, active, weekly_schedule, created_at, updated_at, user_id, email, role_title, product_commission_pct, commission_frequency')
    .order('name');

  if (error) {
    logSupabaseError('[supabase] fetchProfissionais error:', error);
    return [];
  }
  return ordenarProfissionais((data ?? []).map(mapProfissional));
}

export async function fetchProfissionalPorId(id: string): Promise<Profissional | null> {
  const { data, error } = await supabase
    .from(TBL.profissionais)
    .select('id, name, photo_url, categoria, specialties, active, weekly_schedule, created_at, updated_at, user_id, email, role_title, product_commission_pct, commission_frequency')
    .eq('id', id)
    .single();

  if (error) {
    console.error('[supabase] fetchProfissionalPorId error for id', id, ':', error.message);
    return null;
  }
  return mapProfissional(data);
}

// ── SERVIÇOS ─────────────────────────────────────────────

export async function fetchServicos(ativoOnly = false): Promise<Servico[]> {
  try {
    const res = await fetch('/api/servicos');
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data)) {
        let list = data.map(mapServico);
        if (ativoOnly) list = list.filter(s => s.ativo);
        return list;
      }
    }
  } catch (err) {
    console.warn('[fetchServicos] API server falhou, tentando client-side:', err);
  }

  let query = supabase.from(TBL.servicos).select('*').order('category').order('name');
  if (ativoOnly) query = query.eq('active', true);

  const { data, error } = await query;
  if (error) {
    logSupabaseError('[supabase] fetchServicos error:', error);
    return [];
  }
  return (data ?? []).map(mapServico);
}

export async function fetchServicoPorId(id: string): Promise<Servico | null> {
  const { data, error } = await supabase
    .from(TBL.servicos)
    .select('*')
    .eq('id', id)
    .single();

  if (error) {
    console.error('[supabase] fetchServicoPorId error for id', id, ':', error.message);
    return null;
  }
  return mapServico(data);
}

// ── VÍNCULO PROFISSIONAL ↔ SERVIÇO ───────────────────────

export async function fetchProfissionalServico(): Promise<ProfissionalServico[]> {
  const { data, error } = await supabase.from(TBL.profServicos).select('*');
  if (error) {
    logSupabaseError('[supabase] fetchProfissionalServico error:', error);
    return [];
  }
  return (data ?? []).map(mapProfServico);
}

// ── AGENDAMENTOS ─────────────────────────────────────────

export async function fetchAgendamentos(filtro?: {
  data?: string;
  profissional_id?: string;
  status?: string;
}): Promise<Agendamento[]> {
  try {
    let url = '/api/agendamentos/admin';
    const params = new URLSearchParams();
    if (filtro?.data) params.append('data', filtro.data);
    if (filtro?.profissional_id) params.append('profissional_id', filtro.profissional_id);
    const qs = params.toString();
    if (qs) url += `?${qs}`;

    const res = await fetch(url);
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data)) {
        let list = data.map(mapAgendamento);
        if (filtro?.status) list = list.filter(a => a.status === filtro.status);
        return list;
      }
    }
  } catch (err) {
    console.warn('[fetchAgendamentos] API server falhou, tentando client-side:', err);
  }

  let query = supabase.from(TBL.agendamentos).select('*')
    .order('date', { ascending: false })
    .order('start_time');

  if (filtro?.data) query = query.eq('date', filtro.data);
  if (filtro?.profissional_id) query = query.eq('professional_id', filtro.profissional_id);
  if (filtro?.status) {
    const st = STATUS_TO_DB[filtro.status as StatusAgendamento];
    if (st) query = query.eq('status', st);
  }

  const { data, error } = await query;
  if (error) {
    logSupabaseError('[supabase] fetchAgendamentos error:', error);
    return [];
  }
  return (data ?? []).map(mapAgendamento);
}

export async function fetchPendenciasAgendamentosProfissional(profId: string): Promise<Agendamento[]> {
  try {
    const hoje = new Date().toISOString().split('T')[0];
    const { data, error } = await supabase
      .from(TBL.agendamentos)
      .select('*')
      .eq('professional_id', profId)
      .lt('date', hoje)
      .in('status', ['IN_PROGRESS', 'CONFIRMED', 'PENDING'])
      .order('date', { ascending: false });

    if (error) {
      logSupabaseError('[fetchPendenciasAgendamentosProfissional] error:', error);
      return [];
    }
    return (data ?? []).map(mapAgendamento);
  } catch (err) {
    console.warn('[fetchPendenciasAgendamentosProfissional] erro:', err);
    return [];
  }
}

export async function fetchAgendamentoPorId(id: string): Promise<Agendamento | null> {
  try {
    const res = await fetch(`/api/agendamentos/admin?id=${encodeURIComponent(id)}`);
    if (res.ok) {
      const data = await res.json();
      if (data) return mapAgendamento(data);
    }
  } catch (err) {
    console.warn('[fetchAgendamentoPorId] API server falhou, tentando client-side:', err);
  }

  const { data, error } = await supabase
    .from(TBL.agendamentos)
    .select(`
      *,
      cliente:${TBL.clientes}(id, name, phone, email),
      profissional:${TBL.profissionais}(id, name),
      servico:${TBL.servicos}(id, name, price, duration_minutes)
    `)
    .eq('id', id)
    .single();

  if (error) {
    logSupabaseError(`[supabase] fetchAgendamentoPorId(${id}) error:`, error);
    return null;
  }
  return mapAgendamento(data);
}

// ── BLOQUEIOS ────────────────────────────────────────────

export async function fetchBloqueios(data?: string): Promise<BloqueioAgenda[]> {
  try {
    const res = await fetch('/api/agendamentos/bloqueios');
    if (res.ok) {
      const dbData = await res.json();
      if (Array.isArray(dbData)) {
        let lista = dbData.map(mapBloqueio);
        if (data) lista = lista.filter(b => b.data_inicio === data || b.data_fim === data ||
          (b.data_inicio <= data && b.data_fim >= data));
        return lista;
      }
    }
  } catch (err) {
    console.warn('[fetchBloqueios] API server falhou, tentando client-side:', err);
  }

  let query = supabase.from(TBL.bloqueios).select('*').order('start_time');

  const { data: bloqueios, error } = await query;
  if (error) {
    logSupabaseError('[supabase] fetchBloqueios error:', error);
    return [];
  }
  let lista: BloqueioAgenda[] = (bloqueios ?? []).map(mapBloqueio);
  // Filtro por data é aplicado no app (coluna real é timestamptz)
  if (data) lista = lista.filter(b => b.data_inicio === data || b.data_fim === data ||
    (b.data_inicio <= data && b.data_fim >= data));
  return lista;
}

// ── MUTATIONS ────────────────────────────────────────────

export async function criarAgendamento(payload: {
  cliente_id: string;
  profissional_id: string;
  servico_id: string;
  data: string;
  hora_inicio: string;
  hora_fim: string;
  canal?: 'online' | 'recepcao';
  status?: StatusAgendamento | string;
  allow_overlap?: boolean;
  auxiliares_ids?: string[];
  sub_servicos?: any[];
}): Promise<{ id: string; allow_overlap?: boolean } | null> {
  try {
    const res = await fetch('/api/agendamentos/admin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res.ok) {
      const resp = await res.json();
      if (resp?.agendamento?.id) {
        return {
          id: resp.agendamento.id,
          allow_overlap: Boolean(resp.agendamento.allow_overlap ?? payload.allow_overlap),
        };
      }
      if (Array.isArray(resp?.agendamentos) && resp.agendamentos[0]?.id) {
        return {
          id: resp.agendamentos[0].id,
          allow_overlap: Boolean(resp.agendamentos[0].allow_overlap ?? payload.allow_overlap),
        };
      }
    }
  } catch (err) {
    console.warn('[criarAgendamento] API server falhou, tentando client-side:', err);
  }

  const dbStatus = payload.status
    ? (STATUS_TO_DB[payload.status as StatusAgendamento] ?? payload.status)
    : 'CONFIRMED';

  const insertRow: Row = {
    customer_id: payload.cliente_id,
    professional_id: payload.profissional_id,
    service_id: payload.servico_id,
    date: payload.data,
    start_time: payload.hora_inicio,
    end_time: payload.hora_fim,
    channel: CANAL_TO_DB[payload.canal || 'recepcao'],
    status: dbStatus,
    allow_overlap: Boolean(payload.allow_overlap),
  };

  if (Array.isArray(payload.auxiliares_ids) && payload.auxiliares_ids.length > 0) {
    insertRow.assistant_ids = payload.auxiliares_ids;
  }

  if (payload.allow_overlap || (Array.isArray(payload.auxiliares_ids) && payload.auxiliares_ids.length > 0)) {
    const subs = Array.isArray(payload.sub_servicos) ? [...payload.sub_servicos] : [];
    const meta: Record<string, any> = { _meta: true };
    if (payload.allow_overlap) meta.allow_overlap = true;
    if (Array.isArray(payload.auxiliares_ids) && payload.auxiliares_ids.length > 0) {
      meta.auxiliares_ids = payload.auxiliares_ids;
    }
    insertRow.sub_services = [...subs.filter((s: any) => !s?._meta), meta];
  } else if (Array.isArray(payload.sub_servicos) && payload.sub_servicos.length > 0) {
    insertRow.sub_services = payload.sub_servicos;
  }

  const { data, error } = await supabase.from(TBL.agendamentos).insert(insertRow).select('id').single();

  if (error) {
    logSupabaseError('[supabase] criarAgendamento error:', error);
    return null;
  }
  return { id: data.id, allow_overlap: Boolean(payload.allow_overlap) };
}

export async function atualizarStatusAgendamento(id: string, status: string): Promise<boolean> {
  try {
    const res = await fetch('/api/agendamentos/admin', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, status }),
    });
    if (res.ok) return true;
  } catch (err) {
    console.warn('[atualizarStatusAgendamento] API server falhou, tentando client-side:', err);
  }

  const dbStatus = STATUS_TO_DB[status as StatusAgendamento] ?? status;
  const patch: Row = { status: dbStatus };

  if (dbStatus === 'CANCELLED') {
    patch.cancelado_em = new Date().toISOString();
  }

  const { error } = await supabase
    .from(TBL.agendamentos)
    .update(patch)
    .eq('id', id);

  if (error) {
    logSupabaseError(`[supabase] atualizarStatusAgendamento(${id}) error:`, error);
    return false;
  }
  return true;
}

export async function atualizarProcedimentoCadeiraAgendamento(params: {
  id: string;
  servico_id: string;
  sub_servicos?: any[];
  total_amount?: number;
  product_cost?: number;
}): Promise<boolean> {
  try {
    const res = await fetch('/api/agendamentos/admin', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
    if (res.ok) return true;
  } catch (err) {
    console.warn('[atualizarProcedimentoCadeiraAgendamento] API server falhou:', err);
  }

  // Buscar agendamento atual para preservar _meta (insumos_procedimento) nos sub_services
  let metaItems: any[] = [];
  try {
    const { data: current } = await supabase
      .from(TBL.agendamentos)
      .select('sub_services')
      .eq('id', params.id)
      .maybeSingle();
    if (current?.sub_services && Array.isArray(current.sub_services)) {
      metaItems = current.sub_services.filter((s: any) => s?._meta);
    }
  } catch (err) {
    console.warn('[atualizarProcedimentoCadeiraAgendamento] não foi possível ler _meta atual:', err);
  }

  const subServicosComMeta = params.sub_servicos ? [...params.sub_servicos, ...metaItems] : undefined;

  const patch: Row = {
    service_id: params.servico_id,
  };
  if (subServicosComMeta) patch.sub_services = subServicosComMeta;
  if (params.total_amount != null) patch.total_amount = params.total_amount;
  if (params.product_cost != null) patch.product_cost = params.product_cost;

  const { error } = await supabase.from(TBL.agendamentos).update(patch).eq('id', params.id);
  return !error;
}

export async function atualizarConfiguracaoAgendamentoCadeira(params: {
  id: string;
  allow_overlap?: boolean;
  auxiliares_ids?: string[];
}): Promise<boolean> {
  try {
    const res = await fetch('/api/agendamentos/admin', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: params.id, allow_overlap: params.allow_overlap, auxiliares_ids: params.auxiliares_ids }),
    });
    if (res.ok) return true;
  } catch (err) {
    console.warn('[atualizarConfiguracaoAgendamentoCadeira] API server falhou:', err);
  }

  const patch: Row = {};
  if (params.allow_overlap !== undefined) patch.allow_overlap = params.allow_overlap;
  if (params.auxiliares_ids !== undefined) patch.assistant_ids = params.auxiliares_ids;

  const { error } = await supabase.from(TBL.agendamentos).update(patch).eq('id', params.id);
  return !error;
}

export async function excluirAgendamentoAdmin(id: string): Promise<boolean> {
  try {
    const res = await fetch('/api/agendamentos/admin', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, modo: 'apenas_dia', excluir_atual: true }),
    });
    if (res.ok) return true;
  } catch (err) {
    console.warn('[excluirAgendamentoAdmin] API server falhou:', err);
  }
  const { error } = await supabase.from(TBL.agendamentos).delete().eq('id', id);
  return !error;
}

export async function finalizarRecebimentoAgendamento(params: {
  id: string;
  paymentMethod: string;
  installments?: number;
  totalAmount: number;
  productCost?: number;
  insumosDetalhes?: InsumoAtendimento[] | any[];
  splitComissao?: Record<string, number>;
  auxiliaresIds?: string[];
  comandaUnificada?: ComandaMultiProfissional;
  unificadoEmId?: string;
  financialStatus?: 'PENDING_CONFIRMATION' | 'CONFIRMED';
  descontoValor?: number;
  descontoPct?: number;
  pacoteUtilizadoId?: string;
  pacoteNome?: string;
  descontadoPacote?: boolean;
  agnaldoRecebeComissao?: boolean;
  preFechadoPor?: string;
}): Promise<boolean> {
  const finStatus = params.financialStatus || 'PENDING_CONFIRMATION';

  // Buscar subs atuais para anexar _meta
  const { data: current } = await supabase
    .from(TBL.agendamentos)
    .select('sub_services')
    .eq('id', params.id)
    .maybeSingle();

  const currentSubs = Array.isArray(current?.sub_services) ? current.sub_services : [];
  const metaObj = currentSubs.find((s: any) => s?._meta) || { _meta: true };
  metaObj.financial_status = finStatus;
  metaObj.product_cost = params.productCost || 0;
  if (params.insumosDetalhes && params.insumosDetalhes.length > 0) {
    metaObj.insumos_procedimento = params.insumosDetalhes;
  }
  if (params.splitComissao) {
    metaObj.split_comissao = params.splitComissao;
  }
  if (params.auxiliaresIds && params.auxiliaresIds.length > 0) {
    metaObj.auxiliares_ids = params.auxiliaresIds;
  }
  if (params.comandaUnificada) {
    metaObj.comanda_unificada = params.comandaUnificada;
    metaObj.comanda_multi_profissional = true;
  }
  if (params.unificadoEmId) {
    metaObj.unificado_em_id = params.unificadoEmId;
  }
  if (params.descontoValor != null) metaObj.desconto_valor = params.descontoValor;
  if (params.descontoPct != null) metaObj.desconto_pct = params.descontoPct;
  if (params.pacoteUtilizadoId) metaObj.pacote_utilizado_id = params.pacoteUtilizadoId;
  if (params.pacoteNome) metaObj.pacote_nome = params.pacoteNome;
  if (params.descontadoPacote != null) metaObj.descontado_pacote = params.descontadoPacote;
  if (params.agnaldoRecebeComissao != null) metaObj.agnaldo_recebe_comissao = params.agnaldoRecebeComissao;

  if (finStatus === 'CONFIRMED') {
    metaObj.confirmed_at = new Date().toISOString();
    metaObj.confirmed_by = 'Gestão';
  } else {
    metaObj.pre_fechado_em = new Date().toISOString();
    metaObj.pre_fechado_por = params.preFechadoPor || 'Profissional';
  }

  const cleanSubs = currentSubs.filter((s: any) => !s?._meta);
  cleanSubs.push(metaObj);

  const patch: Row = {
    status: 'COMPLETED',
    payment_method: params.paymentMethod,
    installments: params.installments || 1,
    total_amount: params.totalAmount,
    product_cost: params.productCost || 0,
    sub_services: cleanSubs,
  };

  if (params.auxiliaresIds && params.auxiliaresIds.length > 0) {
    patch.assistant_ids = params.auxiliaresIds;
  }

  try {
    const res = await fetch('/api/agendamentos/admin', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: params.id, ...patch }),
    });
    if (res.ok) return true;
  } catch (err) {
    console.warn('[finalizarRecebimentoAgendamento] API server falhou, tentando client-side:', err);
  }

  const { error } = await supabase
    .from(TBL.agendamentos)
    .update(patch)
    .eq('id', params.id);

  if (error) {
    if (error.message?.includes('assistant_ids') || error.message?.includes('product_cost')) {
      const fallbackPatch = { ...patch };
      delete fallbackPatch.assistant_ids;
      delete fallbackPatch.product_cost;
      const { error: errRetry } = await supabase
        .from(TBL.agendamentos)
        .update(fallbackPatch)
        .eq('id', params.id);
      if (errRetry) {
        logSupabaseError(`[supabase] finalizarRecebimentoAgendamento retry(${params.id}) error:`, errRetry);
        return false;
      }
      return true;
    }
    logSupabaseError(`[supabase] finalizarRecebimentoAgendamento(${params.id}) error:`, error);
    return false;
  }
  return true;
}

export async function confirmarFechamentoGestao(params: {
  id: string;
  paymentMethod?: string;
  totalAmount?: number;
  confirmedBy?: string;
  agendamentosUnificadosIds?: string[];
}): Promise<{ ok: boolean; alreadyConfirmed?: boolean; error?: string }> {
  // Confirmação SÓ pela rota do servidor (trava de estado, valor/método
  // conferidos, auth pagamentos=write). Sem fallback direto no Supabase:
  // um 403/409/422 aqui é decisão do servidor, não falha a contornar.
  try {
    const res = await fetch('/api/admin/pagamentos/confirmar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { ok: false, error: data?.error || `Erro ${res.status} ao confirmar fechamento` };
    }
    return { ok: true, alreadyConfirmed: data?.alreadyConfirmed === true };
  } catch (err: any) {
    console.warn('[confirmarFechamentoGestao] Falha de rede:', err);
    return { ok: false, error: 'Falha de comunicação ao confirmar. Tente novamente.' };
  }
}
function traduzirErro(error: any): string {
  const msg: string = error?.message ?? String(error);
  if (msg.includes('row-level security') || msg.includes('permission denied')) {
    return 'Permissão negada pelo banco. Faça login no painel (/login) com uma conta ADMIN.';
  }
  if (msg.includes('duplicate key')) return 'Já existe um registro com esses dados.';
  if (msg.includes('Could not find the table')) return 'Tabela não encontrada no banco — rode o schema SQL.';
  return msg;
}

export async function criarCliente(payload: {
  nome: string;
  telefone: string;
  email?: string | null;
  nascimento?: string | null;
  observacoes?: string | null;
}): Promise<{ id?: string; error?: string }> {
  try {
    const res = await fetch('/api/clientes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) return { error: data.error || 'Erro ao criar cliente' };
    return { id: data.cliente?.id };
  } catch (err: any) {
    return { error: err?.message || 'Erro de conexão' };
  }
}

export async function atualizarCliente(id: string, payload: Partial<{
  nome: string;
  telefone: string;
  email: string | null;
  nascimento: string | null;
  observacoes: string | null;
}>): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch('/api/clientes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, ...payload }),
    });
    const data = await res.json();
    if (!res.ok) return { ok: false, error: data.error || 'Erro ao atualizar cliente' };
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Erro de conexão' };
  }
}

export async function excluirCliente(id: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(`/api/clientes?id=${id}`, { method: 'DELETE' });
    const data = await res.json();
    if (!res.ok) return { ok: false, error: data.error || 'Erro ao excluir cliente' };
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Erro de conexão' };
  }
}

// ── PROFISSIONAIS MUTATIONS ──────────────────────────────

export async function criarProfissional(payload: {
  nome: string;
  foto_url?: string | null;
  categoria?: string | null;
  especialidades?: string[];
  ativo?: boolean;
  jornada_semanal?: Record<number, { inicio: string; fim: string }> | any;
  product_commission_pct?: number;
  stock_pin?: string | null;
  periodo_recebimento?: PeriodoRecebimentoComissao | null;
  profile_id?: string | null;
  cargo?: string | null;
  role_title?: string | null;
  is_auxiliar?: boolean;
}): Promise<{ id?: string; error?: string }> {
  try {
    const res = await fetch('/api/profissionais', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (res.ok && data.profissional?.id) {
      return { id: data.profissional.id };
    }
  } catch (err) {
    console.warn('[criarProfissional] API route falhou, tentando client-side:', err);
  }

  const sched = (payload.jornada_semanal ?? {}) as any;
  // PIN nunca é gravado pelo client (texto puro): só via PUT
  // /api/admin/estoque/pin (gestão, hasheado no servidor).
  if (sched._meta?.stock_pin) { const { stock_pin: _omitido, ...meta } = sched._meta; sched._meta = meta; }
  if (payload.periodo_recebimento) {
    sched._meta = { ...sched._meta, periodo_recebimento: payload.periodo_recebimento };
  }
  if (payload.is_auxiliar !== undefined) {
    sched._meta = { ...sched._meta, is_auxiliar: payload.is_auxiliar, cargo: payload.is_auxiliar ? 'auxiliar' : null, role_title: payload.is_auxiliar ? 'Auxiliar (Cabelo)' : (payload.role_title || payload.cargo || null) };
  }

  const insert: Row = {
    name: payload.nome,
    photo_url: payload.foto_url ?? null,
    categoria: payload.categoria ?? null,
    specialties: payload.especialidades ?? [],
    active: payload.ativo ?? true,
    weekly_schedule: sched,
    product_commission_pct: payload.product_commission_pct ?? 10,
  };
  if (payload.role_title || payload.cargo || payload.is_auxiliar) {
    insert.role_title = payload.is_auxiliar ? 'Auxiliar (Cabelo)' : (payload.role_title || payload.cargo);
  }
  if (payload.stock_pin) insert.stock_pin = payload.stock_pin;
  if (payload.periodo_recebimento) insert.commission_frequency = payload.periodo_recebimento;
  if (payload.profile_id) insert.user_id = payload.profile_id;

  let { data, error } = await supabase
    .from(TBL.profissionais)
    .insert(insert)
    .select('id')
    .single();

  if (error && (error.message?.includes('stock_pin') || error.message?.includes('commission_frequency') || error.message?.includes('role_title'))) {
    delete insert.stock_pin;
    delete insert.commission_frequency;
    if (error.message?.includes('role_title')) delete insert.role_title;
    const retry = await supabase.from(TBL.profissionais).insert(insert).select('id').single();
    data = retry.data;
    error = retry.error;
  }

  if (error) {
    logSupabaseError('[supabase] criarProfissional error:', error);
    return { error: traduzirErro(error) };
  }
  return { id: data.id };
}

export async function atualizarProfissional(id: string, payload: Partial<{
  nome: string;
  foto_url: string | null;
  categoria: string | null;
  especialidades: string[];
  ativo: boolean;
  jornada_semanal: Record<number, { inicio: string; fim: string }> | any;
  product_commission_pct: number;
  stock_pin: string | null;
  periodo_recebimento: PeriodoRecebimentoComissao;
  cargo: string | null;
  role_title: string | null;
  is_auxiliar: boolean;
}>): Promise<{ ok: boolean; error?: string }> {
  if (!isUUID(id)) {
    return { ok: true };
  }

  try {
    const res = await fetch('/api/profissionais', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, ...payload }),
    });
    if (res.ok) return { ok: true };
  } catch (err) {
    console.warn('[atualizarProfissional] API route falhou, tentando client-side:', err);
  }

  const patch: Row = {};
  if (payload.nome !== undefined) patch.name = payload.nome;
  if (payload.foto_url !== undefined) patch.photo_url = payload.foto_url;
  if (payload.categoria !== undefined) patch.categoria = payload.categoria;
  if (payload.especialidades !== undefined) patch.specialties = payload.especialidades;
  if (payload.ativo !== undefined) patch.active = payload.ativo;
  if (payload.product_commission_pct !== undefined) patch.product_commission_pct = payload.product_commission_pct;

  if (payload.jornada_semanal !== undefined || payload.stock_pin !== undefined || payload.periodo_recebimento !== undefined) {
    const sched = (payload.jornada_semanal ? { ...payload.jornada_semanal } : {}) as any;
    // stock_pin ignorado no fallback: PIN só via rota do servidor (hash).
    if (payload.periodo_recebimento !== undefined) {
      sched._meta = { ...sched._meta, periodo_recebimento: payload.periodo_recebimento };
      patch.commission_frequency = payload.periodo_recebimento;
    }
    patch.weekly_schedule = sched;
  }

  let { error } = await supabase
    .from(TBL.profissionais)
    .update(patch)
    .eq('id', id);

  if (error && (error.message?.includes('stock_pin') || error.message?.includes('commission_frequency'))) {
    delete patch.stock_pin;
    delete patch.commission_frequency;
    const retry = await supabase.from(TBL.profissionais).update(patch).eq('id', id);
    error = retry.error;
  }

  if (error) {
    logSupabaseError(`[supabase] atualizarProfissional(${id}) error:`, error);
    if (error.code === '22P02' || error.message?.includes('invalid input syntax for type uuid')) {
      return { ok: true };
    }
    return { ok: false, error: traduzirErro(error) };
  }
  return { ok: true };
}

export async function atualizarPeriodoRecebimentoProfissional(
  id: string,
  periodo: PeriodoRecebimentoComissao
): Promise<{ ok: boolean; error?: string }> {
  try {
    const { data: current } = await supabase
      .from(TBL.profissionais)
      .select('weekly_schedule')
      .eq('id', id)
      .maybeSingle();

    const sched = (current?.weekly_schedule ? { ...current.weekly_schedule } : {}) as any;
    sched._meta = { ...(sched._meta || {}), periodo_recebimento: periodo };

    return atualizarProfissional(id, {
      jornada_semanal: sched,
      periodo_recebimento: periodo,
    });
  } catch (err: any) {
    console.error('Erro ao atualizar período de recebimento:', err);
    return { ok: false, error: err?.message || 'Erro inesperado' };
  }
}

export async function excluirProfissional(id: string): Promise<{ ok: boolean; error?: string }> {
  if (!isUUID(id)) {
    return { ok: true };
  }

  try {
    const res = await fetch(`/api/profissionais?id=${id}`, { method: 'DELETE' });
    if (res.ok) return { ok: true };
  } catch (err) {
    console.warn('[excluirProfissional] API route falhou, tentando client-side:', err);
  }

  // Remove vínculos antes (FK em salon_professional_services)
  await supabase.from(TBL.profServicos).delete().eq('professional_id', id);

  const { error } = await supabase
    .from(TBL.profissionais)
    .delete()
    .eq('id', id);

  if (error) {
    logSupabaseError(`[supabase] excluirProfissional(${id}) error:`, error);
    if (error.code === '22P02' || error.message?.includes('invalid input syntax for type uuid')) {
      return { ok: true };
    }
    return { ok: false, error: traduzirErro(error) };
  }
  return { ok: true };
}

export async function vincularProfissionalServicos(profissionalId: string, servicoIds: string[]): Promise<{ ok: boolean; error?: string }> {
  if (!isUUID(profissionalId)) {
    return { ok: true };
  }

  // Tenta via API Server-side com service_role (garante sucesso independente de RLS)
  try {
    const res = await fetch('/api/profissionais/vinculos', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profissionalId, servicoIds }),
    });
    if (res.ok) {
      return { ok: true };
    }
  } catch (apiErr) {
    console.warn('[vincularProfissionalServicos] Tentativa via API falhou, tentando fallback client:', apiErr);
  }

  // Fallback client-side
  const { error: deleteError } = await supabase
    .from(TBL.profServicos)
    .delete()
    .eq('professional_id', profissionalId);

  if (deleteError && deleteError.code !== '22P02' && deleteError.code !== '42501') {
    logSupabaseError(`[supabase] vincularProfissionalServicos delete error:`, deleteError);
  }

  const validServicoIds = servicoIds.filter(isUUID);
  if (validServicoIds.length > 0) {
    const vinculos = validServicoIds.map(service_id => ({
      professional_id: profissionalId,
      service_id,
    }));

    const { error: insertError } = await supabase
      .from(TBL.profServicos)
      .insert(vinculos);

    if (insertError && insertError.code !== '22P02') {
      logSupabaseError(`[supabase] vincularProfissionalServicos insert error:`, insertError);
      return { ok: false, error: traduzirErro(insertError) };
    }
  }

  return { ok: true };
}

// ── SERVIÇOS MUTATIONS ───────────────────────────────────

export async function criarServico(payload: {
  nome: string;
  categoria: string;
  duracao_min: number;
  preco: number;
  ativo?: boolean;
  visivel_app?: boolean;
  points_reward?: number;
  points_cost?: number;
  preco_variavel?: boolean;
  preco_maximo?: number | null;
  default_commission_pct?: number;
  is_addon?: boolean;
}): Promise<{ id?: string; error?: string }> {
  try {
    const res = await fetch('/api/servicos', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (res.ok && data.servico?.id) {
      return { id: data.servico.id };
    }
  } catch (err) {
    console.warn('[criarServico] API route falhou, tentando client-side:', err);
  }

  const insertPayload: any = {
    name: payload.nome,
    category: payload.categoria,
    duration_minutes: payload.duracao_min,
    price: payload.preco,
    active: payload.ativo ?? true,
    visible_in_app: payload.visivel_app ?? true,
  };
  if (payload.points_reward !== undefined) insertPayload.points_reward = payload.points_reward;
  if (payload.points_cost !== undefined) insertPayload.points_cost = payload.points_cost;
  if (payload.preco_variavel !== undefined) insertPayload.preco_variavel = payload.preco_variavel;
  if (payload.preco_maximo !== undefined) insertPayload.preco_maximo = payload.preco_maximo;
  if (payload.default_commission_pct !== undefined) insertPayload.default_commission_pct = payload.default_commission_pct;
  if (payload.is_addon !== undefined) insertPayload.is_addon = payload.is_addon;

  const { data, error } = await supabase
    .from(TBL.servicos)
    .insert(insertPayload)
    .select('id')
    .single();

  if (error) {
    logSupabaseError('[supabase] criarServico error:', error);
    return { error: traduzirErro(error) };
  }
  return { id: data.id };
}

export async function atualizarServico(id: string, payload: Partial<{
  nome: string;
  categoria: string;
  duracao_min: number;
  preco: number;
  ativo: boolean;
  visivel_app: boolean;
  points_reward: number;
  points_cost: number;
  preco_variavel: boolean;
  preco_maximo: number | null;
  default_commission_pct: number;
  is_addon: boolean;
}>): Promise<{ ok: boolean; error?: string }> {
  if (!isUUID(id)) {
    return { ok: true };
  }

  try {
    const res = await fetch('/api/servicos', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, ...payload }),
    });
    if (res.ok) return { ok: true };
  } catch (err) {
    console.warn('[atualizarServico] API route falhou, tentando client-side:', err);
  }

  const patch: Row = {};
  if (payload.nome !== undefined) patch.name = payload.nome;
  if (payload.categoria !== undefined) patch.category = payload.categoria;
  if (payload.duracao_min !== undefined) patch.duration_minutes = payload.duracao_min;
  if (payload.preco !== undefined) patch.price = payload.preco;
  if (payload.ativo !== undefined) patch.active = payload.ativo;
  if (payload.visivel_app !== undefined) patch.visible_in_app = payload.visivel_app;
  if (payload.points_reward !== undefined) patch.points_reward = payload.points_reward;
  if (payload.points_cost !== undefined) patch.points_cost = payload.points_cost;
  if (payload.preco_variavel !== undefined) patch.preco_variavel = payload.preco_variavel;
  if (payload.preco_maximo !== undefined) patch.preco_maximo = payload.preco_maximo;
  if (payload.default_commission_pct !== undefined) patch.default_commission_pct = payload.default_commission_pct;
  if (payload.is_addon !== undefined) patch.is_addon = payload.is_addon;

  const { error } = await supabase
    .from(TBL.servicos)
    .update(patch)
    .eq('id', id);

  if (error) {
    logSupabaseError(`[supabase] atualizarServico(${id}) error:`, error);
    if (error.code === '22P02' || error.message?.includes('invalid input syntax for type uuid')) {
      return { ok: true };
    }
    return { ok: false, error: traduzirErro(error) };
  }
  return { ok: true };
}

export async function excluirServico(id: string): Promise<{ ok: boolean; error?: string }> {
  if (!isUUID(id)) {
    return { ok: true };
  }

  try {
    const res = await fetch(`/api/servicos?id=${id}`, { method: 'DELETE' });
    if (res.ok) return { ok: true };
  } catch (err) {
    console.warn('[excluirServico] API route falhou, tentando client-side:', err);
  }

  // Remove vínculos antes (FK em salon_professional_services)
  await supabase.from(TBL.profServicos).delete().eq('service_id', id);

  const { error } = await supabase
    .from(TBL.servicos)
    .delete()
    .eq('id', id);

  if (error) {
    logSupabaseError(`[supabase] excluirServico(${id}) error:`, error);
    if (error.code === '22P02' || error.message?.includes('invalid input syntax for type uuid')) {
      return { ok: true };
    }
    return { ok: false, error: traduzirErro(error) };
  }
  return { ok: true };
}

// ══════════════════════════════════════════════════════════════
// ESTOQUE DO SALÃO
// ══════════════════════════════════════════════════════════════

const TBL_INV = {
  inventory: 'salon_inventory',
  movements: 'salon_inventory_movements',
  serviceProducts: 'salon_service_products',
} as const;

function mapProdutoEstoque(r: Row): ProdutoEstoque {
  return {
    id: r.id,
    name: r.name ?? '',
    brand: r.brand ?? null,
    category: r.category ?? 'Geral',
    unit: r.unit ?? 'g',
    stock_qty: Number(r.stock_qty ?? 0),
    stock_alert_qty: r.stock_alert_qty != null ? Number(r.stock_alert_qty) : null,
    cost_price: Number(r.cost_price ?? 0),
    sale_price: r.sale_price != null ? Number(r.sale_price) : null,
    price_per_gram: r.price_per_gram != null ? Number(r.price_per_gram) : null,
    allow_sale: r.allow_sale ?? false,
    allow_procedure_use: r.allow_procedure_use ?? true,
    active: r.active ?? true,
    image_url: r.image_url ?? null,
    notes: r.notes ?? null,
    created_at: r.created_at ?? '',
    updated_at: r.updated_at ?? undefined,
    points_cost: r.points_cost != null ? Number(r.points_cost) : null,
  };
}

function mapMovimentacao(r: Row): MovimentacaoEstoque {
  return {
    id: r.id,
    inventory_id: r.inventory_id,
    type: r.type,
    qty: Number(r.qty ?? 0),
    unit_cost: r.unit_cost != null ? Number(r.unit_cost) : null,
    appointment_id: r.appointment_id ?? null,
    notes: r.notes ?? null,
    created_by: r.created_by ?? null,
    created_at: r.created_at ?? '',
  };
}

function mapServicoProduto(r: Row): ServicoProduto {
  return {
    id: r.id,
    service_id: r.service_id,
    inventory_id: r.inventory_id,
    default_qty_g: Number(r.default_qty_g ?? 0),
    is_required: r.is_required ?? false,
  };
}

/** Lista todos os produtos do estoque */
export async function fetchEstoque(apenasAtivos = false): Promise<ProdutoEstoque[]> {
  try {
    const url = `/api/admin/estoque${apenasAtivos ? '?apenasAtivos=true' : ''}`;
    const res = await fetch(url);
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data)) {
        return data.map(mapProdutoEstoque);
      }
    }
  } catch (err) {
    console.warn('[fetchEstoque] API server falhou, tentando client-side:', err);
  }

  let q = supabase.from(TBL_INV.inventory).select('*').order('name');
  if (apenasAtivos) q = q.eq('active', true);
  const { data, error } = await q;
  if (error) { logSupabaseError('[fetchEstoque]', error); return []; }
  return (data ?? []).map(mapProdutoEstoque);
}

/** Busca produto por ID */
export async function fetchProdutoEstoqueById(id: string): Promise<ProdutoEstoque | null> {
  const { data, error } = await supabase.from(TBL_INV.inventory).select('*').eq('id', id).single();
  if (error) { logSupabaseError('[fetchProdutoEstoqueById]', error); return null; }
  return data ? mapProdutoEstoque(data) : null;
}

/** Cria ou atualiza produto no estoque */
export async function salvarProdutoEstoque(
  payload: Omit<ProdutoEstoque, 'id' | 'created_at' | 'updated_at'>,
  id?: string
): Promise<{ ok: boolean; id?: string; error?: string }> {
  const row = {
    name: payload.name,
    brand: payload.brand,
    category: payload.category,
    unit: payload.unit,
    stock_qty: payload.stock_qty,
    stock_alert_qty: payload.stock_alert_qty,
    cost_price: payload.cost_price,
    sale_price: payload.sale_price,
    price_per_gram: payload.price_per_gram,
    allow_sale: payload.allow_sale,
    allow_procedure_use: payload.allow_procedure_use,
    active: payload.active,
    image_url: payload.image_url,
    notes: payload.notes,
    points_cost: payload.points_cost,
  };

  if (id) {
    try {
      const res = await fetch('/api/admin/estoque', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, ...row }),
      });
      if (res.ok) return { ok: true, id };
    } catch (err) {
      console.warn('[salvarProdutoEstoque update] API server falhou, tentando client-side:', err);
    }
    const { error } = await supabase.from(TBL_INV.inventory).update(row).eq('id', id);
    if (error) { logSupabaseError('[salvarProdutoEstoque update]', error); return { ok: false, error: error.message }; }
    return { ok: true, id };
  }
  try {
    const res = await fetch('/api/admin/estoque', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(row),
    });
    if (res.ok) {
      const json = await res.json();
      return { ok: true, id: json.id };
    }
  } catch (err) {
    console.warn('[salvarProdutoEstoque insert] API server falhou, tentando client-side:', err);
  }
  const { data, error } = await supabase.from(TBL_INV.inventory).insert(row).select('id').single();
  if (error) { logSupabaseError('[salvarProdutoEstoque insert]', error); return { ok: false, error: error.message }; }
  return { ok: true, id: data?.id };
}

export async function atualizarProdutoEstoqueParcial(id: string, payload: Partial<ProdutoEstoque>): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch('/api/admin/estoque', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, ...payload }),
    });
    if (res.ok) return { ok: true };
  } catch (err) {
    console.warn('[atualizarProdutoEstoqueParcial] API server falhou, tentando client-side:', err);
  }
  const { error } = await supabase.from(TBL_INV.inventory).update(payload).eq('id', id);
  if (error) { logSupabaseError('[atualizarProdutoEstoqueParcial]', error); return { ok: false, error: error.message }; }
  return { ok: true };
}

/** Registra movimentação de estoque e atualiza stock_qty */
export async function registrarMovimentacao(
  inventoryId: string,
  type: MovimentacaoEstoque['type'],
  qty: number,
  opts?: { appointmentId?: string; notes?: string; createdBy?: string; unitCost?: number }
): Promise<{ ok: boolean; error?: string }> {
  // Calcula delta: IN = positivo, saídas = negativo
  const delta = type === 'IN' ? qty : -Math.abs(qty);

  const movRow: any = {
    inventory_id: inventoryId,
    type,
    qty: Math.abs(qty),
    unit_cost: opts?.unitCost ?? null,
    appointment_id: opts?.appointmentId ?? null,
    notes: opts?.notes ?? null,
    created_by: opts?.createdBy ?? null,
  };

  let { error: movErr } = await supabase.from(TBL_INV.movements).insert(movRow);
  if (movErr && movErr.message?.includes('created_by')) {
    delete movRow.created_by;
    if (opts?.createdBy) {
      movRow.notes = movRow.notes ? `[Resp: ${opts.createdBy}] ${movRow.notes}` : `[Resp: ${opts.createdBy}]`;
    }
    const retry = await supabase.from(TBL_INV.movements).insert(movRow);
    movErr = retry.error;
  }

  if (movErr) { logSupabaseError('[registrarMovimentacao insert]', movErr); return { ok: false, error: movErr.message }; }

  // Atualiza stock
  const { error: updErr } = await supabase.rpc('increment_inventory_stock', {
    p_id: inventoryId,
    p_delta: delta,
  }).maybeSingle();

  // Se RPC não existe, faz update manual
  if (updErr) {
    const { data: current } = await supabase.from(TBL_INV.inventory).select('stock_qty').eq('id', inventoryId).single();
    const newQty = Math.max(0, Number(current?.stock_qty ?? 0) + delta);
    await supabase.from(TBL_INV.inventory).update({ stock_qty: newQty }).eq('id', inventoryId);
  }
  return { ok: true };
}

/**
 * Valida o PIN de estoque do profissional NO SERVIDOR (fase 4).
 * Antes comparava no navegador contra o PIN exposto na lista de
 * profissionais e aceitava senhas universais — removido. Agora chama
 * POST /api/admin/estoque/pin, que confere o PIN individual (hash) com
 * rate limit. Fail-closed: qualquer erro de rede/servidor retorna false.
 * ATENÇÃO chamadores: é async — usar `await validarSenhaProfissional(...)`.
 */
export async function validarSenhaProfissional(prof?: Profissional | null, senhaInformada?: string): Promise<boolean> {
  if (!prof?.id || !senhaInformada?.trim()) return false;
  try {
    const res = await fetch('/api/admin/estoque/pin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profissionalId: prof.id, pin: senhaInformada.trim() }),
    });
    if (!res.ok) return false;
    const data = await res.json().catch(() => ({}));
    return data?.ok === true;
  } catch {
    return false;
  }
}

/** Busca movimentações de um produto */
export async function fetchMovimentacoes(inventoryId?: string): Promise<MovimentacaoEstoque[]> {
  let q = supabase.from(TBL_INV.movements).select('*').order('created_at', { ascending: false }).limit(200);
  if (inventoryId) q = q.eq('inventory_id', inventoryId);
  const { data, error } = await q;
  if (error) { logSupabaseError('[fetchMovimentacoes]', error); return []; }
  return (data ?? []).map(mapMovimentacao);
}

/** Produtos vinculados a um serviço (para pesagem no checkout) */
export async function fetchServicoProdutos(serviceId: string): Promise<ServicoProduto[]> {
  const { data, error } = await supabase
    .from(TBL_INV.serviceProducts)
    .select('*')
    .eq('service_id', serviceId);
  if (error) { logSupabaseError('[fetchServicoProdutos]', error); return []; }
  return (data ?? []).map(mapServicoProduto);
}

/** Todos os vínculos serviço-produto (para o formulário de serviços) */
export async function fetchTodosServicoProdutos(): Promise<ServicoProduto[]> {
  const { data, error } = await supabase.from(TBL_INV.serviceProducts).select('*');
  if (error) { logSupabaseError('[fetchTodosServicoProdutos]', error); return []; }
  return (data ?? []).map(mapServicoProduto);
}

/** Vincula produto ao serviço com pesagem */
export async function vincularProdutoServico(
  serviceId: string, inventoryId: string, defaultQtyG: number, isRequired: boolean
): Promise<{ ok: boolean; error?: string }> {
  const { error } = await supabase.from(TBL_INV.serviceProducts).upsert({
    service_id: serviceId,
    inventory_id: inventoryId,
    default_qty_g: defaultQtyG,
    is_required: isRequired,
  }, { onConflict: 'service_id,inventory_id' });
  if (error) { logSupabaseError('[vincularProdutoServico]', error); return { ok: false, error: error.message }; }
  return { ok: true };
}

/** Remove vínculo produto-serviço */
export async function desvincularProdutoServico(id: string): Promise<{ ok: boolean; error?: string }> {
  const { error } = await supabase.from(TBL_INV.serviceProducts).delete().eq('id', id);
  if (error) { logSupabaseError('[desvincularProdutoServico]', error); return { ok: false, error: error.message }; }
  return { ok: true };
}

// ══════════════════════════════════════════════════════════════
// COMISSÕES DOS PROFISSIONAIS
// ══════════════════════════════════════════════════════════════

const TBL_COM = {
  rules: 'salon_commission_rules',
  commissions: 'salon_commissions',
  installments: 'salon_commission_installments',
} as const;

function mapRegraComissao(r: Row): RegraComissao {
  return {
    id: r.id,
    professional_id: r.professional_id,
    service_id: r.service_id ?? null,
    commission_pct: Number(r.commission_pct ?? 0),
    active: r.active ?? true,
    notes: r.notes ?? null,
    created_at: r.created_at ?? '',
  };
}

function mapComissao(r: Row): Comissao {
  return {
    id: r.id,
    appointment_id: r.appointment_id,
    professional_id: r.professional_id,
    total_amount: Number(r.total_amount ?? 0),
    commission_pct: Number(r.commission_pct ?? 0),
    total_commission: Number(r.total_commission ?? 0),
    installments: Number(r.installments ?? 1),
    payment_method: r.payment_method as FormaPagamento,
    status: r.status ?? 'PENDING',
    created_at: r.created_at ?? '',
    updated_at: r.updated_at ?? undefined,
  };
}

function mapParcela(r: Row): ParcelaComissao {
  return {
    id: r.id,
    commission_id: r.commission_id,
    installment_number: Number(r.installment_number ?? 1),
    amount: Number(r.amount ?? 0),
    due_date: r.due_date ?? '',
    paid_at: r.paid_at ?? null,
    status: r.status ?? 'PENDING',
    notes: r.notes ?? null,
    created_at: r.created_at ?? '',
  };
}

/** Busca regras de comissão (todas ou de um profissional) */
export async function fetchRegrasComissao(professionalId?: string): Promise<RegraComissao[]> {
  try {
    const url = '/api/admin/comissoes' + (professionalId ? `?professional_id=${encodeURIComponent(professionalId)}` : '');
    const res = await fetch(url);
    if (res.ok) {
      const json = await res.json();
      if (Array.isArray(json.rules)) {
        return json.rules.map(mapRegraComissao);
      }
    }
  } catch (e) {
    // Continua para fallback direto no supabase
  }

  let q = supabase.from(TBL_COM.rules).select('*').eq('active', true).order('created_at');
  if (professionalId) q = q.eq('professional_id', professionalId);
  const { data, error } = await q;
  if (error) { logSupabaseError('[fetchRegrasComissao]', error); return []; }
  return (data ?? []).map(mapRegraComissao);
}

/** Retorna % de comissão para um profissional+serviço (regra específica por serviço) */
export async function getComissaoPct(professionalId: string, serviceId: string): Promise<number> {
  const { data } = await supabase
    .from(TBL_COM.rules)
    .select('commission_pct, service_id')
    .eq('professional_id', professionalId)
    .eq('active', true);
  if (!data || data.length === 0) return 0;
  // Regra específica para o serviço
  const especifica = data.find((r: any) => r.service_id === serviceId);
  return especifica ? Number(especifica.commission_pct) : 0;
}

/** Salva ou atualiza uma regra de comissão via API e com fallback seguro */
export async function salvarRegraComissao(
  payload: Omit<RegraComissao, 'id' | 'created_at'>,
  id?: string
): Promise<{ ok: boolean; id?: string; error?: string }> {
  try {
    const res = await fetch('/api/admin/comissoes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, ...payload }),
    });
    const json = await res.json();
    if (!res.ok) {
      return { ok: false, error: json.error || 'Erro ao salvar regra' };
    }
    return { ok: true, id: json.id };
  } catch (err: any) {
    // Fallback para cliente direto do Supabase com tratamento seguro de conflito
    const row = {
      professional_id: payload.professional_id,
      service_id: payload.service_id ?? null,
      commission_pct: payload.commission_pct,
      active: payload.active,
      notes: payload.notes,
    };
    if (id) {
      const { error } = await supabase.from(TBL_COM.rules).update(row).eq('id', id);
      if (error) { logSupabaseError('[salvarRegraComissao update]', error); return { ok: false, error: traduzirErro(error) }; }
      return { ok: true, id };
    }

    let checkQuery = supabase.from(TBL_COM.rules).select('id').eq('professional_id', row.professional_id);
    if (row.service_id) {
      checkQuery = checkQuery.eq('service_id', row.service_id);
    } else {
      checkQuery = checkQuery.is('service_id', null);
    }
    const { data: existing } = await checkQuery.maybeSingle();

    if (existing?.id) {
      const { error } = await supabase.from(TBL_COM.rules).update(row).eq('id', existing.id);
      if (error) { logSupabaseError('[salvarRegraComissao update]', error); return { ok: false, error: traduzirErro(error) }; }
      return { ok: true, id: existing.id };
    }

    const { data, error } = await supabase.from(TBL_COM.rules).insert(row).select('id').single();
    if (error) { logSupabaseError('[salvarRegraComissao insert]', error); return { ok: false, error: traduzirErro(error) }; }
    return { ok: true, id: data?.id };
  }
}

/** Exclui regra de comissão */
export async function excluirRegraComissao(id: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(`/api/admin/comissoes?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
    const json = await res.json();
    if (!res.ok) {
      return { ok: false, error: json.error || 'Erro ao excluir regra' };
    }
    return { ok: true };
  } catch (e) {
    const { error } = await supabase.from(TBL_COM.rules).delete().eq('id', id);
    if (error) { logSupabaseError('[excluirRegraComissao]', error); return { ok: false, error: traduzirErro(error) }; }
    return { ok: true };
  }
}

// ══════════════════════════════════════════════════════════════
// TAXAS DE PAGAMENTO E MAQUININHAS (GATEWAYS / CARTÕES)
// ══════════════════════════════════════════════════════════════

export interface ResultadoCalculoTaxa {
  regra: PaymentFee | null;
  regraNome: string;
  feePercentage: number;
  feeFixed: number;
  daysToReceive: number;
  valorTaxa: number;
  valorLiquido: number;
}

/**
 * Busca todas as regras de taxas de maquininhas e configurações gerais.
 * Erro de leitura LANÇA: antes retornava taxas fictícias (Pix 0,99%, débito
 * 1,99%...) que viravam valor financeiro na tela sem ninguém perceber.
 */
export async function fetchTaxasPagamento(): Promise<{ taxas: PaymentFee[]; config: ConfigTaxas }> {
  let apiErro: string | null = null;
  try {
    const res = await fetch('/api/admin/taxas');
    if (res.ok) {
      const data = await res.json();
      return {
        taxas: data.taxas ?? [],
        config: data.config ?? { descontarTaxaComissao: true },
      };
    }
    apiErro = `API de taxas respondeu ${res.status}`;
  } catch (e: any) {
    apiErro = e?.message || 'falha de rede na API de taxas';
  }

  // Fallback de leitura direta via Supabase client (mesma fonte, sem mock)
  const { data, error } = await supabase
    .from('payment_fees')
    .select('*')
    .order('active', { ascending: false })
    .order('payment_type', { ascending: true })
    .order('fee_percentage', { ascending: true });
  if (!error && data) {
    return {
      taxas: data as PaymentFee[],
      config: { descontarTaxaComissao: true },
    };
  }

  throw new Error(
    `Não foi possível carregar as taxas de pagamento (${apiErro || 'erro desconhecido'}${error ? `; leitura direta: ${error.message}` : ''}). Nenhuma taxa fictícia foi aplicada.`
  );
}

/** Cria ou atualiza uma regra de taxa de maquininha */
export async function salvarTaxaPagamento(taxa: Partial<PaymentFee>): Promise<{ ok: boolean; taxa?: PaymentFee; error?: string }> {
  try {
    const res = await fetch('/api/admin/taxas', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(taxa),
    });
    const json = await res.json();
    if (!res.ok) {
      return { ok: false, error: json.error || 'Erro ao salvar regra de taxa.' };
    }
    return { ok: true, taxa: json.taxa };
  } catch (e: any) {
    return { ok: false, error: e?.message || 'Erro ao conectar ao servidor.' };
  }
}

/** Exclui uma regra de taxa de maquininha */
export async function excluirTaxaPagamento(id: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(`/api/admin/taxas?id=${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    const json = await res.json();
    if (!res.ok) {
      return { ok: false, error: json.error || 'Erro ao excluir regra de taxa.' };
    }
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message || 'Erro ao excluir taxa.' };
  }
}

/** Atualiza configuração global (ex: descontar ou não taxa da comissão) */
export async function salvarConfigTaxas(config: ConfigTaxas): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch('/api/admin/taxas', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(config),
    });
    const json = await res.json();
    if (!res.ok) {
      return { ok: false, error: json.error || 'Erro ao salvar configuração.' };
    }
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message || 'Erro ao salvar configuração.' };
  }
}

/** Alterna status ativo/inativo de uma regra de taxa */
export async function alternarStatusTaxa(id: string, active: boolean): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch('/api/admin/taxas', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, active }),
    });
    const json = await res.json();
    if (!res.ok) {
      return { ok: false, error: json.error || 'Erro ao alterar status da taxa.' };
    }
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message || 'Erro ao conectar.' };
  }
}

/** Calcula a taxa administrativa/maquininha com base na forma de pagamento e regras */
export function calcularTaxaMaquininha(
  method: FormaPagamento | string,
  parcelas: number = 1,
  valorBruto: number = 0,
  taxasCustom?: PaymentFee[]
): ResultadoCalculoTaxa {
  const normMethod = String(method || '').toUpperCase();
  const numParc = Math.max(1, parcelas || 1);

  if (normMethod === 'DINHEIRO') {
    return {
      regra: null,
      regraNome: 'Dinheiro',
      feePercentage: 0,
      feeFixed: 0,
      daysToReceive: 0,
      valorTaxa: 0,
      valorLiquido: valorBruto,
    };
  }

  // Se foram passadas regras customizadas (ou ativas carregadas do banco)
  if (taxasCustom && taxasCustom.length > 0) {
    const ativas = taxasCustom.filter(t => t.active);
    let matched: PaymentFee | undefined;

    if (normMethod === 'PIX') {
      matched = ativas.find(t => t.payment_type === 'pix');
    } else if (normMethod === 'DEBITO') {
      matched = ativas.find(t => t.payment_type === 'debito');
    } else if (normMethod === 'CREDITO') {
      if (numParc > 1) {
        matched = ativas.find(t => t.payment_type === 'credito' && /parcel/i.test(t.name))
          || ativas.filter(t => t.payment_type === 'credito').sort((a, b) => b.fee_percentage - a.fee_percentage)[0];
      } else {
        matched = ativas.find(t => t.payment_type === 'credito' && /vista/i.test(t.name))
          || ativas.find(t => t.payment_type === 'credito');
      }
    } else if (normMethod === 'BOLETO') {
      matched = ativas.find(t => t.payment_type === 'boleto');
    }

    if (matched) {
      const valorTaxa = Number(((valorBruto * (matched.fee_percentage / 100)) + (matched.fee_fixed || 0)).toFixed(2));
      const valorLiquido = Math.max(0, Number((valorBruto - valorTaxa).toFixed(2)));
      return {
        regra: matched,
        regraNome: matched.name,
        feePercentage: Number(matched.fee_percentage),
        feeFixed: Number(matched.fee_fixed || 0),
        daysToReceive: matched.days_to_receive,
        valorTaxa,
        valorLiquido,
      };
    }
  }

  // Sem regra cadastrada para a forma de pagamento: taxa zero e explícita.
  // Antes havia percentuais fictícios (Pix 0,99%, crédito 3,19%...) que
  // apareciam como se fossem a taxa real da maquininha. Só o prazo de
  // vencimento mantém a convenção (crédito D+30, débito D+1).
  const days = normMethod === 'CREDITO' ? 30 : normMethod === 'DEBITO' ? 1 : 0;
  return {
    regra: null,
    regraNome: `${normMethod} (sem regra de taxa cadastrada)`,
    feePercentage: 0,
    feeFixed: 0,
    daysToReceive: days,
    valorTaxa: 0,
    valorLiquido: valorBruto,
  };
}

/** Calcula o percentual de taxa da maquininha (compatibilidade retroativa) */
export function getTaxaCartao(method: FormaPagamento, parcelas: number, taxas?: PaymentFee[]): number {
  return calcularTaxaMaquininha(method, parcelas, 100, taxas).feePercentage;
}

// ── Comissão no servidor (fase 4B) ─────────────────────────
// Cálculo e gravação vivem em lib/comissoes-server.ts, atrás das rotas
// /api/admin/comissoes/sincronizar e /api/admin/comissoes/balcao. O
// navegador só pede; valores calculados no cliente são ignorados pelo
// servidor, que deriva tudo do agendamento gravado no banco. Nenhum insert
// direto em salon_commissions pelo client.

async function postComissaoRoute(path: string, body: Record<string, any>): Promise<any> {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(json?.error || `Erro ${res.status} ao registrar comissão`);
  }
  return json;
}

export interface ComissaoPreviaItem {
  professionalId: string;
  professionalName: string;
  valorServico: number;
  valorProduto: number;
  valorTotal: number;
  pctServico: number;
  pctProduto: number | null;
  commissionId?: string;
  preservada?: boolean;
}

/**
 * Sincroniza as comissões de um agendamento no servidor.
 * Pré-fechamento (PENDING_CONFIRMATION): retorna só a prévia calculada
 * (previa: true), sem gravar comissão pagável. Após a confirmação da
 * gestão: grava/atualiza de forma idempotente, preservando já pagas.
 * Os campos antigos (comissoes, paymentMethod, taxasCustom...) são aceitos
 * por compatibilidade dos chamadores, mas ignorados: o servidor deriva
 * serviço, insumos, produtos, regras, split e taxa do banco.
 */
export async function sincronizarComissoesDoAgendamento(params: {
  appointmentId: string;
  appointmentDate?: string;
  serviceId?: string;
  paymentMethod?: FormaPagamento | string;
  installments?: number;
  taxasCustom?: PaymentFee[];
  comissoes?: Array<{
    professionalId: string;
    serviceId?: string;
    totalAmount: number;
    commissionAmount: number;
    commissionPct: number;
    notes?: string;
  }>;
}): Promise<{ ok: boolean; error?: string; previa?: boolean; comissoes?: ComissaoPreviaItem[] }> {
  try {
    const json = await postComissaoRoute('/api/admin/comissoes/sincronizar', {
      agendamentoId: params.appointmentId,
    });
    return { ok: true, previa: Boolean(json.previa), comissoes: json.comissoes ?? [] };
  } catch (err: any) {
    logSupabaseError('[sincronizarComissoesDoAgendamento]', err);
    return { ok: false, error: err?.message || 'Erro ao sincronizar comissões' };
  }
}

/**
 * Comissão de venda avulsa de produto no balcão (estoque), calculada e
 * gravada no servidor. vendaRef é a chave de idempotência da venda: gerar
 * uma vez ao abrir a venda e reutilizar em retry para não duplicar.
 * O pct vem do cadastro do profissional (product_commission_pct) ou do
 * padrão de 10% — nunca retorna ok sem criar quando houve venda.
 */
export async function criarComissaoBalcao(params: {
  vendaRef: string;
  professionalId: string;
  totalAmount: number;
  paymentMethod: FormaPagamento;
  installments?: number;
  itensResumo?: string;
  clienteNome?: string;
  observacoes?: string;
}): Promise<{ ok: boolean; commissionId?: string; commissionPct?: number; totalComissao?: number; error?: string }> {
  try {
    const json = await postComissaoRoute('/api/admin/comissoes/balcao', { ...params });
    return {
      ok: true,
      commissionId: json.commissionId,
      commissionPct: json.commissionPct,
      totalComissao: json.totalComissao,
    };
  } catch (err: any) {
    logSupabaseError('[criarComissaoBalcao]', err);
    return { ok: false, error: err?.message || 'Erro ao registrar comissão de balcão' };
  }
}

/**
 * Compatibilidade: antes calculava e inseria a comissão no navegador.
 * Agora delega ao servidor — agendamento real vai para a sincronização
 * (prévia no pré-fechamento, gravação após confirmação da gestão) e venda
 * avulsa (serviceId vazio ou appointmentId 'venda-balcao-*') vai para a
 * rota de balcão. Valores/pcts passados pelo cliente são ignorados.
 */
export async function criarComissao(params: {
  appointmentId: string;
  professionalId: string;
  serviceId: string;
  totalAmount: number;
  paymentMethod: FormaPagamento;
  installments: number;
  appointmentDate: string;
  taxasCustom?: PaymentFee[];
  descontarTaxaMaquininha?: boolean;
  customCommissionAmount?: number;
  customPct?: number;
  notes?: string;
}): Promise<{ ok: boolean; commissionId?: string; error?: string }> {
  const isBalcao = !params.serviceId || params.appointmentId.startsWith('venda-balcao-');
  if (isBalcao) {
    const vendaRef = params.appointmentId.startsWith('venda-balcao-')
      ? params.appointmentId.replace('venda-balcao-', 'balcao-')
      : `balcao-${params.appointmentId}`;
    return criarComissaoBalcao({
      vendaRef,
      professionalId: params.professionalId,
      totalAmount: params.totalAmount,
      paymentMethod: params.paymentMethod,
      installments: params.installments,
      observacoes: params.notes,
    });
  }
  const res = await sincronizarComissoesDoAgendamento({ appointmentId: params.appointmentId });
  if (!res.ok) return { ok: false, error: res.error };
  const item = (res.comissoes ?? []).find(c => c.professionalId === params.professionalId);
  return { ok: true, commissionId: item?.commissionId };
}

/**
 * Compatibilidade: atendimento compartilhado (titular + auxiliares) é
 * resolvido pelo servidor na sincronização do agendamento (split em partes
 * iguais sobre serviço − insumos, fórmula da gestão).
 */
export async function criarComissoesAtendimentoCompartilhado(params: {
  appointmentId: string;
  primaryProfessionalId: string;
  assistantIds?: string[];
  serviceId: string;
  totalAmount: number;
  productCost?: number;
  paymentMethod: FormaPagamento;
  installments: number;
  appointmentDate: string;
  taxasCustom?: PaymentFee[];
  descontarTaxaMaquininha?: boolean;
  splitPercentages?: Record<string, number>;
}): Promise<{ ok: boolean; error?: string }> {
  const res = await sincronizarComissoesDoAgendamento({ appointmentId: params.appointmentId });
  return { ok: res.ok, error: res.error };
}

/**
 * Busca comissões com parcelas (todas ou por profissional).
 * Erro de leitura LANÇA: antes retornava comissões fictícias (mock) que
 * apareciam na tela "A Pagar" como se fossem reais.
 */
export async function fetchComissoes(professionalId?: string): Promise<Comissao[]> {
  let q = supabase.from(TBL_COM.commissions).select('*').order('created_at', { ascending: false });
  if (professionalId) q = q.eq('professional_id', professionalId);
  const { data, error } = await q;
  if (error) {
    logSupabaseError('[fetchComissoes]', error);
    throw new Error(`Não foi possível carregar as comissões: ${error.message}`);
  }
  const comissoes = (data ?? []).map(mapComissao);
  if (comissoes.length > 0) {
    const ids = comissoes.map((c: Comissao) => c.id);
    const { data: parcData, error: parcError } = await supabase
      .from(TBL_COM.installments)
      .select('*')
      .in('commission_id', ids)
      .order('installment_number');
    if (parcError) {
      logSupabaseError('[fetchComissoes parcelas]', parcError);
      throw new Error(`Não foi possível carregar as parcelas de comissão: ${parcError.message}`);
    }
    const parcMap = new Map<string, ParcelaComissao[]>();
    (parcData ?? []).forEach((r: any) => {
      const parcela = mapParcela(r);
      if (!parcMap.has(parcela.commission_id)) parcMap.set(parcela.commission_id, []);
      parcMap.get(parcela.commission_id)!.push(parcela);
    });
    comissoes.forEach((c: Comissao) => { c.parcelas = parcMap.get(c.id) ?? []; });
  }
  return comissoes;
}

/**
 * Busca todas as parcelas pendentes (para o painel "A Pagar").
 * Erro de leitura LANÇA (sem parcelas fictícias de mock).
 */
export async function fetchParcelasPendentes(professionalId?: string): Promise<(ParcelaComissao & { professional_id: string; professional_name?: string; payment_method?: FormaPagamento; total_amount?: number; commission_pct?: number })[]> {
  const { data, error } = await supabase
    .from(TBL_COM.installments)
    .select('*, salon_commissions(professional_id, payment_method, total_amount, commission_pct)')
    .eq('status', 'PENDING')
    .order('due_date');
  if (error) {
    logSupabaseError('[fetchParcelasPendentes]', error);
    throw new Error(`Não foi possível carregar as parcelas pendentes: ${error.message}`);
  }
  return (data ?? [])
    .map((r: any) => ({
      ...mapParcela(r),
      professional_id: r.salon_commissions?.professional_id ?? '',
      payment_method: (r.salon_commissions?.payment_method ?? 'DINHEIRO') as FormaPagamento,
      total_amount: Number(r.salon_commissions?.total_amount ?? 0),
      commission_pct: Number(r.salon_commissions?.commission_pct ?? 0),
    }))
    .filter((parcela: any) => !professionalId || parcela.professional_id === professionalId);
}

/** Marca parcela como paga */
export async function pagarParcela(parcelaId: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const { error } = await supabase.from(TBL_COM.installments)
      .update({ status: 'PAID', paid_at: new Date().toISOString() })
      .eq('id', parcelaId);
    if (error) { logSupabaseError('[pagarParcela]', error); return { ok: false, error: error.message }; }

    // Verifica se todas as parcelas da comissão foram pagas
    const { data: parc } = await supabase.from(TBL_COM.installments)
      .select('commission_id, status')
      .eq('id', parcelaId)
      .single();
    if (parc?.commission_id) {
      const { data: todas } = await supabase.from(TBL_COM.installments)
        .select('status')
        .eq('commission_id', parc.commission_id);
      const todasPagas = (todas ?? []).every((p: any) => p.status === 'PAID');
      const algumaPaga = (todas ?? []).some((p: any) => p.status === 'PAID');
      await supabase.from(TBL_COM.commissions)
        .update({ status: todasPagas ? 'PAID' : algumaPaga ? 'PARTIAL' : 'PENDING' })
        .eq('id', parc.commission_id);
    }
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err.message };
  }
}

/** Marca um lote de parcelas como pago de uma vez só (Fechamento Semanal) */
export async function pagarLoteParcelas(parcelaIds: string[]): Promise<{ ok: boolean; error?: string }> {
  if (parcelaIds.length === 0) return { ok: true };
  try {
    const now = new Date().toISOString();
    const { error } = await supabase.from(TBL_COM.installments)
      .update({ status: 'PAID', paid_at: now })
      .in('id', parcelaIds);
    if (error) { logSupabaseError('[pagarLoteParcelas]', error); return { ok: false, error: error.message }; }

    const { data: parcs } = await supabase.from(TBL_COM.installments)
      .select('commission_id')
      .in('id', parcelaIds);
    const comIds = Array.from(new Set((parcs ?? []).map((p: any) => p.commission_id).filter(Boolean)));
    for (const comId of comIds) {
      const { data: todas } = await supabase.from(TBL_COM.installments)
        .select('status')
        .eq('commission_id', comId);
      const todasPagas = (todas ?? []).every((p: any) => p.status === 'PAID');
      const algumaPaga = (todas ?? []).some((p: any) => p.status === 'PAID');
      await supabase.from(TBL_COM.commissions)
        .update({ status: todasPagas ? 'PAID' : algumaPaga ? 'PARTIAL' : 'PENDING' })
        .eq('id', comId);
    }
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err.message };
  }
}

/**
 * Busca vales/saques: comissões negativas sem agendamento. O filtro por
 * valor negativo separa o vale da comissão de balcão (positiva, também sem
 * agendamento, identificada por external_ref). Erro de leitura LANÇA.
 */
export async function fetchValesSaque(professionalId?: string): Promise<Comissao[]> {
  let q = supabase
    .from(TBL_COM.commissions)
    .select('*')
    .is('appointment_id', null)
    .lt('total_commission', 0)
    .order('created_at', { ascending: false });
  if (professionalId) q = q.eq('professional_id', professionalId);
  const { data, error } = await q;
  if (error) {
    logSupabaseError('[fetchValesSaque]', error);
    throw new Error(`Não foi possível carregar os vales/saques: ${error.message}`);
  }
  const comissoes = (data ?? []).map(mapComissao);
  if (comissoes.length > 0) {
    const ids = comissoes.map((c: Comissao) => c.id);
    const { data: parcData, error: parcError } = await supabase
      .from(TBL_COM.installments)
      .select('*')
      .in('commission_id', ids)
      .order('installment_number');
    if (parcError) {
      logSupabaseError('[fetchValesSaque parcelas]', parcError);
      throw new Error(`Não foi possível carregar as parcelas dos vales: ${parcError.message}`);
    }
    const parcMap = new Map<string, ParcelaComissao[]>();
    (parcData ?? []).forEach((r: any) => {
      const parcela = mapParcela(r);
      if (!parcMap.has(parcela.commission_id)) parcMap.set(parcela.commission_id, []);
      parcMap.get(parcela.commission_id)!.push(parcela);
    });
    comissoes.forEach((c: Comissao) => { c.parcelas = parcMap.get(c.id) ?? []; });
  }
  return comissoes;
}

/**
 * Registra um vale/saque: comissão negativa que abate do saldo do
 * profissional. Gravado no servidor (rota de balcão, tipo 'vale', exige
 * comissoes=write) — nenhum insert direto pelo client.
 */
export async function salvarValeSaque(params: {
  professionalId: string;
  valor: number;
  observacoes?: string;
  paymentMethod?: FormaPagamento;
}): Promise<{ ok: boolean; error?: string }> {
  try {
    await postComissaoRoute('/api/admin/comissoes/balcao', {
      tipo: 'vale',
      professionalId: params.professionalId,
      valor: params.valor,
      observacoes: params.observacoes,
      paymentMethod: params.paymentMethod || 'DINHEIRO',
    });
    return { ok: true };
  } catch (err: any) {
    logSupabaseError('[salvarValeSaque]', err);
    return { ok: false, error: err?.message || 'Erro ao registrar vale/saque' };
  }
}

// ── COMANDA DIGITAL (PAINEL DO PROFISSIONAL) ───────────────

function mapItemComanda(r: Row, vendedoresMap?: Record<string, { profissional_id?: string; profissional_nome?: string }>, defaultProfId?: string): ItemComanda {
  const vend = vendedoresMap?.[r.inventory_id];
  return {
    id: r.id,
    appointment_id: r.appointment_id,
    inventory_id: r.inventory_id,
    type: r.type,
    qty: Number(r.qty),
    price: Number(r.price),
    profissional_id: vend?.profissional_id || r.profissional_id || r.professional_id || defaultProfId,
    profissional_nome: vend?.profissional_nome || r.profissional_nome,
  };
}

export async function fetchItensComanda(appointmentId: string): Promise<ItemComanda[]> {
  const [{ data, error }, { data: apptData }] = await Promise.all([
    supabase
      .from(TBL.appointment_items)
      .select('*')
      .eq('appointment_id', appointmentId),
    supabase
      .from(TBL.agendamentos)
      .select('sub_services, professional_id')
      .eq('id', appointmentId)
      .maybeSingle(),
  ]);
  if (error) {
    logSupabaseError('[fetchItensComanda]', error);
    return [];
  }
  const currentSubs = Array.isArray(apptData?.sub_services) ? apptData.sub_services : [];
  const metaObj = currentSubs.find((s: any) => s?._meta) || {};
  const vendedoresMap = metaObj.produtos_vendedores || {};
  const defaultProfId = apptData?.professional_id || undefined;
  return (data ?? []).map((r: Row) => mapItemComanda(r, vendedoresMap, defaultProfId));
}

export async function salvarItemComanda(
  appointmentId: string, 
  item: Omit<ItemComanda, 'id' | 'appointment_id'>
): Promise<{ ok: boolean; error?: string }> {
  // Faz um upsert: se o mesmo inventory_id e type já existirem pro appointment_id, atualiza a quantidade
  const payload = {
    appointment_id: appointmentId,
    inventory_id: item.inventory_id,
    type: item.type,
    qty: item.qty,
    price: item.price
  };

  const { error } = await supabase
    .from(TBL.appointment_items)
    .upsert(payload, { onConflict: 'appointment_id,inventory_id,type' });

  if (error) {
    logSupabaseError('[salvarItemComanda]', error);
    return { ok: false, error: error.message };
  }

  // Persistir profissional vendedor em _meta.produtos_vendedores no agendamento
  if (item.type === 'PRODUTO' && item.profissional_id) {
    try {
      const { data: current } = await supabase
        .from(TBL.agendamentos)
        .select('sub_services')
        .eq('id', appointmentId)
        .maybeSingle();
      const currentSubs = Array.isArray(current?.sub_services) ? current.sub_services : [];
      const metaObj = currentSubs.find((s: any) => s?._meta) || { _meta: true };
      metaObj.produtos_vendedores = {
        ...(metaObj.produtos_vendedores || {}),
        [item.inventory_id]: {
          profissional_id: item.profissional_id,
          profissional_nome: item.profissional_nome || undefined,
        },
      };
      const cleanSubs = currentSubs.filter((s: any) => !s?._meta);
      cleanSubs.push(metaObj);
      await supabase
        .from(TBL.agendamentos)
        .update({ sub_services: cleanSubs })
        .eq('id', appointmentId);
    } catch (metaErr) {
      logSupabaseError('[salvarItemComanda meta update]', metaErr);
    }
  }

  return { ok: true };
}

/**
 * Remove um item da comanda de um agendamento.
 */
export async function excluirItemComanda(itemId: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const { error } = await supabase
      .from(TBL.appointment_items)
      .delete()
      .eq('id', itemId);

    if (error) {
      logSupabaseError('[excluirItemComanda]', error);
      return { ok: false, error: error.message };
    }
    return { ok: true };
  } catch (err: any) {
    logSupabaseError('[excluirItemComanda]', err);
    return { ok: false, error: err?.message || 'Erro ao excluir item' };
  }
}

/**
 * Salva um insumo aplicado em TEMPO REAL durante o procedimento (direto pelo profissional ou auxiliar).
 * Atualiza o _meta.insumos_procedimento do agendamento, dá baixa no estoque e sincroniza a comanda.
 */
export async function salvarInsumoTempoRealProcedimento(params: {
  appointmentId: string;
  insumo: InsumoAtendimento;
  nomeProfissional?: string;
  nomeCliente?: string;
}): Promise<{ ok: boolean; insumosAtualizados: InsumoAtendimento[]; productCost: number; error?: string }> {
  try {
    const { data: current } = await supabase
      .from(TBL.agendamentos)
      .select('sub_services, product_cost')
      .eq('id', params.appointmentId)
      .maybeSingle();

    const currentSubs = Array.isArray(current?.sub_services) ? current.sub_services : [];
    const metaObj = currentSubs.find((s: any) => s?._meta) || { _meta: true };
    const curList: InsumoAtendimento[] = Array.isArray(metaObj.insumos_procedimento) 
      ? metaObj.insumos_procedimento 
      : [];

    const nowTime = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    const itemToAdd: InsumoAtendimento = {
      ...params.insumo,
      horario: params.insumo.horario || nowTime,
    };

    const updatedList = [...curList, itemToAdd];
    const totalCost = Number(
      updatedList.reduce((acc, it) => acc + (Number(it.custo_total) || 0), 0).toFixed(2)
    );

    metaObj.insumos_procedimento = updatedList;
    metaObj.product_cost = totalCost;

    const cleanSubs = currentSubs.filter((s: any) => !s?._meta);
    cleanSubs.push(metaObj);

    const patch: any = {
      sub_services: cleanSubs,
      product_cost: totalCost,
    };

    const { error: updErr } = await supabase
      .from(TBL.agendamentos)
      .update(patch)
      .eq('id', params.appointmentId);

    if (updErr) {
      if (updErr.message?.includes('product_cost')) {
        delete patch.product_cost;
        await supabase.from(TBL.agendamentos).update(patch).eq('id', params.appointmentId);
      } else {
        logSupabaseError('[salvarInsumoTempoRealProcedimento agendamento update]', updErr);
        return { ok: false, insumosAtualizados: curList, productCost: 0, error: updErr.message };
      }
    }

    // 1. Dar baixa no estoque em tempo real
    try {
      await registrarMovimentacao(
        params.insumo.inventory_id,
        'OUT_PROCEDURE',
        params.insumo.qty_used,
        {
          appointmentId: params.appointmentId,
          notes: `Aplicação em tempo real (${params.insumo.etapa || 'Procedimento'}) por ${params.nomeProfissional || 'Equipe'} no cliente ${params.nomeCliente || ''}`.trim(),
          createdBy: params.nomeProfissional,
        }
      );
    } catch (movErr) {
      console.warn('[salvarInsumoTempoRealProcedimento] Falha ao decrementar estoque:', movErr);
    }

    // 2. Sincronizar com a comanda de itens
    try {
      const totalQty = updatedList
        .filter(i => i.inventory_id === params.insumo.inventory_id)
        .reduce((sum, i) => sum + i.qty_used, 0);

      await salvarItemComanda(params.appointmentId, {
        inventory_id: params.insumo.inventory_id,
        type: 'INSUMO',
        qty: totalQty,
        price: 0,
      });
    } catch (comandaErr) {
      console.warn('[salvarInsumoTempoRealProcedimento] Falha ao sincronizar comanda:', comandaErr);
    }

    return { ok: true, insumosAtualizados: updatedList, productCost: totalCost };
  } catch (err: any) {
    logSupabaseError('[salvarInsumoTempoRealProcedimento]', err);
    return { ok: false, insumosAtualizados: [], productCost: 0, error: err?.message || 'Erro inesperado' };
  }
}

/**
 * Remove um insumo lançado por engano em tempo real e estorna o estoque correspondente.
 */
export async function removerInsumoTempoRealProcedimento(params: {
  appointmentId: string;
  index: number;
  nomeProfissional?: string;
}): Promise<{ ok: boolean; insumosAtualizados: InsumoAtendimento[]; productCost: number; error?: string }> {
  try {
    const { data: current } = await supabase
      .from(TBL.agendamentos)
      .select('sub_services, product_cost')
      .eq('id', params.appointmentId)
      .maybeSingle();

    const currentSubs = Array.isArray(current?.sub_services) ? current.sub_services : [];
    const metaObj = currentSubs.find((s: any) => s?._meta) || { _meta: true };
    const curList: InsumoAtendimento[] = Array.isArray(metaObj.insumos_procedimento) 
      ? metaObj.insumos_procedimento 
      : [];

    if (params.index < 0 || params.index >= curList.length) {
      return { ok: false, insumosAtualizados: curList, productCost: Number(metaObj.product_cost || 0), error: 'Índice de insumo inválido' };
    }

    const itemRemovido = curList[params.index];
    const updatedList = curList.filter((_, idx) => idx !== params.index);
    const totalCost = Number(
      updatedList.reduce((acc, it) => acc + (Number(it.custo_total) || 0), 0).toFixed(2)
    );

    metaObj.insumos_procedimento = updatedList;
    metaObj.product_cost = totalCost;

    const cleanSubs = currentSubs.filter((s: any) => !s?._meta);
    cleanSubs.push(metaObj);

    const patch: any = {
      sub_services: cleanSubs,
      product_cost: totalCost,
    };

    const { error: updErr } = await supabase
      .from(TBL.agendamentos)
      .update(patch)
      .eq('id', params.appointmentId);

    if (updErr) {
      if (updErr.message?.includes('product_cost')) {
        delete patch.product_cost;
        await supabase.from(TBL.agendamentos).update(patch).eq('id', params.appointmentId);
      } else {
        logSupabaseError('[removerInsumoTempoRealProcedimento]', updErr);
        return { ok: false, insumosAtualizados: curList, productCost: totalCost, error: updErr.message };
      }
    }

    // Estornar estoque
    try {
      await registrarMovimentacao(
        itemRemovido.inventory_id,
        'IN',
        itemRemovido.qty_used,
        {
          appointmentId: params.appointmentId,
          notes: `Estorno de insumo (${itemRemovido.name} - ${itemRemovido.qty_used}${itemRemovido.unit}) removido da aplicação em tempo real`,
          createdBy: params.nomeProfissional,
        }
      );
    } catch (movErr) {
      console.warn('[removerInsumoTempoRealProcedimento] Falha ao estornar estoque:', movErr);
    }

    // Sincronizar comanda
    try {
      const remainingQty = updatedList
        .filter(i => i.inventory_id === itemRemovido.inventory_id)
        .reduce((sum, i) => sum + i.qty_used, 0);

      if (remainingQty > 0) {
        await salvarItemComanda(params.appointmentId, {
          inventory_id: itemRemovido.inventory_id,
          type: 'INSUMO',
          qty: remainingQty,
          price: 0,
        });
      } else {
        await supabase
          .from(TBL.appointment_items)
          .delete()
          .eq('appointment_id', params.appointmentId)
          .eq('inventory_id', itemRemovido.inventory_id)
          .eq('type', 'INSUMO');
      }
    } catch (comandaErr) {
      console.warn('[removerInsumoTempoRealProcedimento] Falha ao sincronizar comanda:', comandaErr);
    }

    return { ok: true, insumosAtualizados: updatedList, productCost: totalCost };
  } catch (err: any) {
    logSupabaseError('[removerInsumoTempoRealProcedimento]', err);
    return { ok: false, insumosAtualizados: [], productCost: 0, error: err?.message || 'Erro inesperado' };
  }
}

/**
 * Edita um insumo já lançado em tempo real no procedimento (quantidade, etapa, produto ou profissional),
 * recalcula o custo e ajusta o estoque (estorno ou débito da diferença).
 */
export async function editarInsumoTempoRealProcedimento(params: {
  appointmentId: string;
  index: number;
  novoInsumo: InsumoAtendimento;
  nomeProfissional?: string;
  nomeCliente?: string;
}): Promise<{ ok: boolean; insumosAtualizados: InsumoAtendimento[]; productCost: number; error?: string }> {
  try {
    const { data: current } = await supabase
      .from(TBL.agendamentos)
      .select('sub_services, product_cost')
      .eq('id', params.appointmentId)
      .maybeSingle();

    const currentSubs = Array.isArray(current?.sub_services) ? current.sub_services : [];
    const metaObj = currentSubs.find((s: any) => s?._meta) || { _meta: true };
    const curList: InsumoAtendimento[] = Array.isArray(metaObj.insumos_procedimento) 
      ? metaObj.insumos_procedimento 
      : [];

    if (params.index < 0 || params.index >= curList.length) {
      return { ok: false, insumosAtualizados: curList, productCost: Number(metaObj.product_cost || 0), error: 'Índice de insumo inválido' };
    }

    const itemAntigo = curList[params.index];
    const itemAtualizado: InsumoAtendimento = {
      ...itemAntigo,
      ...params.novoInsumo,
      horario: itemAntigo.horario || new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }),
    };

    const updatedList = [...curList];
    updatedList[params.index] = itemAtualizado;

    const totalCost = Number(
      updatedList.reduce((acc, it) => acc + (Number(it.custo_total) || 0), 0).toFixed(2)
    );

    metaObj.insumos_procedimento = updatedList;
    metaObj.product_cost = totalCost;

    const cleanSubs = currentSubs.filter((s: any) => !s?._meta);
    cleanSubs.push(metaObj);

    const patch: any = {
      sub_services: cleanSubs,
      product_cost: totalCost,
    };

    const { error: updErr } = await supabase
      .from(TBL.agendamentos)
      .update(patch)
      .eq('id', params.appointmentId);

    if (updErr) {
      if (updErr.message?.includes('product_cost')) {
        delete patch.product_cost;
        await supabase.from(TBL.agendamentos).update(patch).eq('id', params.appointmentId);
      } else {
        logSupabaseError('[editarInsumoTempoRealProcedimento agendamento update]', updErr);
        return { ok: false, insumosAtualizados: curList, productCost: totalCost, error: updErr.message };
      }
    }

    // Ajuste de Estoque
    if (itemAntigo.inventory_id !== itemAtualizado.inventory_id) {
      // Mudou o produto: estorna integralmente o anterior e debita o novo
      try {
        await registrarMovimentacao(
          itemAntigo.inventory_id,
          'IN',
          itemAntigo.qty_used,
          {
            appointmentId: params.appointmentId,
            notes: `Estorno por alteração de insumo no procedimento (${itemAntigo.name})`,
            createdBy: params.nomeProfissional,
          }
        );
        await registrarMovimentacao(
          itemAtualizado.inventory_id,
          'OUT_PROCEDURE',
          itemAtualizado.qty_used,
          {
            appointmentId: params.appointmentId,
            notes: `Aplicação por alteração de insumo no procedimento (${itemAtualizado.name})`,
            createdBy: params.nomeProfissional,
          }
        );
      } catch (movErr) {
        console.warn('[editarInsumoTempoRealProcedimento] Falha ao ajustar estoque de produtos trocados:', movErr);
      }
    } else {
      // Mesmo produto: calcular diferença
      const diff = Number(itemAtualizado.qty_used) - Number(itemAntigo.qty_used);
      if (diff > 0) {
        // Consumiu mais: debita a diferença
        try {
          await registrarMovimentacao(
            itemAtualizado.inventory_id,
            'OUT_PROCEDURE',
            diff,
            {
              appointmentId: params.appointmentId,
              notes: `Acréscimo de consumo de insumo (${itemAtualizado.name} +${diff}${itemAtualizado.unit})`,
              createdBy: params.nomeProfissional,
            }
          );
        } catch (movErr) {
          console.warn('[editarInsumoTempoRealProcedimento] Falha ao debitar acréscimo de estoque:', movErr);
        }
      } else if (diff < 0) {
        // Consumiu menos: estorna a diferença
        try {
          await registrarMovimentacao(
            itemAtualizado.inventory_id,
            'IN',
            Math.abs(diff),
            {
              appointmentId: params.appointmentId,
              notes: `Estorno de insumo por edição (${itemAtualizado.name} -${Math.abs(diff)}${itemAtualizado.unit})`,
              createdBy: params.nomeProfissional,
            }
          );
        } catch (movErr) {
          console.warn('[editarInsumoTempoRealProcedimento] Falha ao estornar decréscimo de estoque:', movErr);
        }
      }
    }

    // Sincronizar comanda de itens
    try {
      if (itemAntigo.inventory_id !== itemAtualizado.inventory_id) {
        const remainingOldQty = updatedList
          .filter(i => i.inventory_id === itemAntigo.inventory_id)
          .reduce((sum, i) => sum + i.qty_used, 0);

        if (remainingOldQty > 0) {
          await salvarItemComanda(params.appointmentId, {
            inventory_id: itemAntigo.inventory_id,
            type: 'INSUMO',
            qty: remainingOldQty,
            price: 0,
          });
        } else {
          await supabase
            .from(TBL.appointment_items)
            .delete()
            .eq('appointment_id', params.appointmentId)
            .eq('inventory_id', itemAntigo.inventory_id)
            .eq('type', 'INSUMO');
        }
      }

      const remainingNewQty = updatedList
        .filter(i => i.inventory_id === itemAtualizado.inventory_id)
        .reduce((sum, i) => sum + i.qty_used, 0);

      if (remainingNewQty > 0) {
        await salvarItemComanda(params.appointmentId, {
          inventory_id: itemAtualizado.inventory_id,
          type: 'INSUMO',
          qty: remainingNewQty,
          price: 0,
        });
      }
    } catch (comandaErr) {
      console.warn('[editarInsumoTempoRealProcedimento] Falha ao sincronizar comanda:', comandaErr);
    }

    return { ok: true, insumosAtualizados: updatedList, productCost: totalCost };
  } catch (err: any) {
    logSupabaseError('[editarInsumoTempoRealProcedimento]', err);
    return { ok: false, insumosAtualizados: [], productCost: 0, error: err?.message || 'Erro inesperado' };
  }
}

// --------------------------------------------------------------------------------
// CONFIGURAÇÕES DO SISTEMA
// --------------------------------------------------------------------------------

export async function fetchSystemSettings(): Promise<{key: string, value: string}[]> {
  const { data, error } = await supabase.from('salon_system_settings').select('*');
  if (error) {
    logSupabaseError('[fetchSystemSettings]', error);
    return [];
  }
  return data || [];
}

export async function updateSystemSetting(key: string, value: string): Promise<{ok: boolean, error?: string}> {
  const { error } = await supabase.from('salon_system_settings').upsert({ key, value }, { onConflict: 'key' });
  if (error) return { ok: false, error: error.message };
  return { ok: true };
}

// --------------------------------------------------------------------------------
// REGRAS DE MARKETING
// --------------------------------------------------------------------------------

export async function fetchMarketingRules(): Promise<any[]> {
  try {
    const res = await fetch('/api/admin/marketing/rules');
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data)) return data;
    }
  } catch (err) {
    console.warn('[fetchMarketingRules] API error, tentando client fallback:', err);
  }

  const { data, error } = await supabase
    .from('salon_marketing_rules')
    .select('*, service:salon_services(name)')
    .order('created_at', { ascending: false });

  if (error) {
    logSupabaseError('[fetchMarketingRules]', error);
    return [];
  }
  return data || [];
}

export async function createMarketingRule(payload: any): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch('/api/admin/marketing/rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const json = await res.json();
    if (res.ok) return { ok: true };
    return { ok: false, error: json.error || 'Erro ao criar regra' };
  } catch (err: any) {
    console.warn('[createMarketingRule] API error, tentando client fallback:', err);
  }

  const { error } = await supabase.from('salon_marketing_rules').insert(payload);
  if (error) {
    logSupabaseError('[createMarketingRule]', error);
    return { ok: false, error: error.message };
  }
  return { ok: true };
}

export async function updateMarketingRule(id: string, payload: any): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch('/api/admin/marketing/rules', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, ...payload }),
    });
    const json = await res.json();
    if (res.ok) return { ok: true };
    return { ok: false, error: json.error || 'Erro ao atualizar regra' };
  } catch (err: any) {
    console.warn('[updateMarketingRule] API error, tentando client fallback:', err);
  }

  const { error } = await supabase.from('salon_marketing_rules').update(payload).eq('id', id);
  if (error) {
    logSupabaseError('[updateMarketingRule]', error);
    return { ok: false, error: error.message };
  }
  return { ok: true };
}

export async function deleteMarketingRule(id: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(`/api/admin/marketing/rules?id=${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    const json = await res.json();
    if (res.ok) return { ok: true };
    return { ok: false, error: json.error || 'Erro ao excluir regra' };
  } catch (err: any) {
    console.warn('[deleteMarketingRule] API error, tentando client fallback:', err);
  }

  const { error } = await supabase.from('salon_marketing_rules').delete().eq('id', id);
  if (error) {
    logSupabaseError('[deleteMarketingRule]', error);
    return { ok: false, error: error.message };
  }
  return { ok: true };
}
