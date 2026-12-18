import { NextResponse } from 'next/server';
import { requireModulePermission, getMeuProfissionalId } from '@/lib/api-auth';
import {
  agoraSaoPaulo, auxiliaresDoAgendamento as auxiliaresRegra, calcularHoraFim,
  dataValida, ehSolicitacaoSemHorario, horaParaMinutos, metaDoAgendamento,
  statusParaDb, statusTerminal, transicaoValida, STATUS_OCUPAM_HORARIO,
} from '@/lib/agenda-regras';
import { AgendaErro, checarDisponibilidade, inserirAgendamentosComTrava } from '@/lib/agenda-server';

// Matriz agenda: secretária/gestão com agenda=write mexem em todos;
// profissional/auxiliar só nos próprios atendimentos (titular ou auxiliar,
// via assistant_ids ou _meta.auxiliares_ids em sub_services).
const auxiliaresDoAgendamento = auxiliaresRegra;

function ehDonoDoAgendamento(app: any, meuId: string | null): boolean {
  if (!meuId || !app) return false;
  return app.professional_id === meuId || auxiliaresDoAgendamento(app).includes(meuId);
}

const negadoAgenda = () =>
  NextResponse.json({ error: 'Acesso negado: permissão insuficiente neste módulo' }, { status: 403 });

/** Escrita na agenda: agenda=write livre; profissional/auxiliar restrito ao próprio. */
async function authAgendaEscrita(): Promise<{ error: NextResponse | null; meuId: string | null; restrito: boolean }> {
  const authWrite = await requireModulePermission('agenda', 'write');
  if (!authWrite.error) return { error: null, meuId: null, restrito: false };
  const authProf = await requireModulePermission('agenda', 'read', { profissional: 'read', auxiliar: 'read' });
  if (authProf.error || !authProf.user ||
      (authProf.user.role !== 'studio_profissional' && authProf.user.role !== 'studio_auxiliar')) {
    return { error: authWrite.error, meuId: null, restrito: false };
  }
  const meuId = await getMeuProfissionalId(authProf.user);
  if (!meuId) return { error: negadoAgenda(), meuId: null, restrito: false };
  return { error: null, meuId, restrito: true };
}
import { getSupabaseServiceClient } from '@/lib/supabase/server';

export async function GET(req: Request) {
  const auth = await requireModulePermission('agenda', 'read', { profissional: 'read', auxiliar: 'read' });
  if (auth.error) return auth.error;
  // Profissional/auxiliar só enxergam os próprios atendimentos.
  const restrito = auth.user?.role === 'studio_profissional' || auth.user?.role === 'studio_auxiliar';
  const meuId = restrito && auth.user ? await getMeuProfissionalId(auth.user) : null;

  try {
    const supabase = await getSupabaseServiceClient();
    const { searchParams } = new URL(req.url);
    const id = searchParams.get('id');
    const data = searchParams.get('data');
    const profissional_id = searchParams.get('profissional_id');
    const cliente_id = searchParams.get('cliente_id');
    const futuros_de = searchParams.get('futuros_de');
    const data_inicio = searchParams.get('data_inicio');
    const data_fim = searchParams.get('data_fim');

    if (id) {
      const { data: item, error: errItem } = await supabase
        .from('salon_appointments')
        .select(`
          *,
          cliente:salon_customers(id, name, phone, email),
          profissional:salon_professionals(id, name),
          servico:salon_services(id, name, price, duration_minutes)
        `)
        .eq('id', id)
        .maybeSingle();

      if (errItem) {
        return NextResponse.json({ error: errItem.message }, { status: 500 });
      }
      if (restrito && !ehDonoDoAgendamento(item, meuId)) {
        return NextResponse.json(null);
      }
      return NextResponse.json(item || null);
    }

    let query = supabase
      .from('salon_appointments')
      .select('*');

    if (futuros_de) {
      query = query.order('date', { ascending: true }).order('start_time');
    } else {
      query = query.order('date', { ascending: false }).order('start_time');
    }

    if (data) query = query.eq('date', data);
    if (data_inicio) query = query.gte('date', data_inicio);
    if (data_fim) query = query.lte('date', data_fim);
    if (profissional_id) query = query.eq('professional_id', profissional_id);
    if (cliente_id) query = query.eq('customer_id', cliente_id);
    if (futuros_de) {
      query = query.gt('date', futuros_de).not('status', 'in', '("CANCELLED","COMPLETED")');
    }

    // Pagina até o fim do período (fase 5): sem isso o PostgREST corta
    // em 1000 linhas e o histórico some da tela sem avisar.
    const agendamentos: any[] = [];
    for (let from = 0; ; from += 1000) {
      const { data: lote, error } = await query.range(from, from + 999);
      if (error) {
        console.error('[api/agendamentos/admin] Erro ao buscar agendamentos:', error);
        return NextResponse.json({ error: error.message }, { status: 500 });
      }
      agendamentos.push(...(lote ?? []));
      if (!lote || lote.length < 1000) break;
    }

    const lista = restrito
      ? (agendamentos || []).filter((a: any) => ehDonoDoAgendamento(a, meuId))
      : (agendamentos || []);
    return NextResponse.json(lista);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Erro interno';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

/**
 * Escrita da agenda (fase 5A):
 * - Retroativo e fora da jornada/dia fechado: só gestão/secretaria
 *   (agenda=write). Profissional/auxiliar restrito não lança no passado.
 *   Público nunca (validação na rota pública).
 * - Encaixe preservado: conflito com outro agendamento vira
 *   allow_overlap automaticamente (titular e auxiliares), sem 409 para
 *   a secretaria. Bloqueio/férias NÃO é furado pelo encaixe automático:
 *   409, salvo forcar_bloqueio=true explícito da gestão.
 * - hora_fim calculada no servidor (início exato fora da grade livre;
 *   duracao_min da gestão > hora_fim informada > serviço+sub-serviços).
 * - Idempotência: header Idempotency-Key ou idempotency_key no corpo;
 *   recorrência gera uma chave por ocorrência (chave:data), retry não
 *   duplica as 24 projeções.
 * - Status: transições validadas; CANCELLED/COMPLETED não ressuscitam.
 */

const ehUuid = (v: unknown): v is string =>
  typeof v === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

function idsSubServicos(subServicos: any): string[] {
  if (!Array.isArray(subServicos)) return [];
  return subServicos
    .filter((s: any) => !s?._meta)
    .map((s: any) => (typeof s === 'string' ? s : s?.id))
    .filter((id: any) => typeof id === 'string' && id.trim() !== '');
}

/** Duração serviço+subs validando existência. AgendaErro 400 se faltar. */
async function duracaoServicos(supabase: any, servicoId: string, subIds: string[]): Promise<number> {
  const ids = [...new Set([servicoId, ...subIds])];
  const { data, error } = await supabase
    .from('salon_services')
    .select('id, duration_minutes')
    .in('id', ids);
  if (error) {
    console.error('[api/agendamentos/admin] Falha ao buscar serviços:', error.message);
    throw new AgendaErro('Não foi possível validar o serviço. Tente novamente.', 500);
  }
  const porId = new Map<string, number>((data || []).map((s: any) => [s.id, Number(s.duration_minutes) || 0]));
  if (!porId.has(servicoId)) throw new AgendaErro('Serviço não encontrado.', 400);
  const faltando = subIds.filter((id) => !porId.has(id));
  if (faltando.length > 0) throw new AgendaErro('Sub-serviço não encontrado.', 400);
  return ids.reduce((acc, id) => acc + (porId.get(id) || 0), 0)
    + subIds.filter((id) => id === servicoId).length * (porId.get(servicoId) || 0);
}

async function validarExistencia(
  supabase: any,
  checks: Array<{ tabela: string; id: string; rotulo: string }>,
): Promise<void> {
  for (const c of checks) {
    const { data, error } = await supabase.from(c.tabela).select('id').eq('id', c.id).maybeSingle();
    if (error) {
      console.error(`[api/agendamentos/admin] Falha ao validar ${c.rotulo}:`, error.message);
      throw new AgendaErro('Não foi possível validar os dados. Tente novamente.', 500);
    }
    if (!data) throw new AgendaErro(`${c.rotulo} não encontrado(a).`, 400);
  }
}

function montarMeta(params: {
  metaExistente?: Record<string, any> | null;
  allowOverlap?: boolean;
  auxiliaresIds?: string[];
  solicitacao?: boolean;
  duracaoRealMin?: number | null;
}): Record<string, any> {
  const meta: Record<string, any> = { ...(params.metaExistente || {}), _meta: true };
  if (params.allowOverlap !== undefined) meta.allow_overlap = params.allowOverlap;
  if (params.auxiliaresIds !== undefined) meta.auxiliares_ids = params.auxiliaresIds;
  if (params.solicitacao !== undefined) {
    if (params.solicitacao) meta.solicitacao_sem_horario = true;
    else delete meta.solicitacao_sem_horario;
  }
  if (params.duracaoRealMin) meta.duracao_real_min = params.duracaoRealMin;
  return meta;
}

function datasRecorrencia(
  dataBase: string, recurrenceType: string, customDay: number | null,
): string[] {
  const max = recurrenceType === 'WEEKLY' ? 24
    : recurrenceType === 'BIWEEKLY' ? 12 : 6;
  const [ano, mes, dia] = dataBase.split('-').map(Number);
  const datas: string[] = [];
  for (let i = 0; i < max; i++) {
    let d: Date;
    if (recurrenceType === 'WEEKLY') d = new Date(Date.UTC(ano, mes - 1, dia + 7 * i, 12));
    else if (recurrenceType === 'BIWEEKLY') d = new Date(Date.UTC(ano, mes - 1, dia + 14 * i, 12));
    else {
      // Mensal/custom com clamp: dia 31 em mês curto cai no último dia,
      // sem transbordar para o mês seguinte.
      const alvo = recurrenceType === 'CUSTOM' && customDay ? customDay : dia;
      const ultimoDia = new Date(Date.UTC(ano, mes - 1 + i + 1, 0)).getUTCDate();
      d = new Date(Date.UTC(ano, mes - 1 + i, Math.min(alvo, ultimoDia), 12));
    }
    // Evita domingo(0) e segunda(1) movendo para terça (regra atual)
    while (d.getUTCDay() === 0 || d.getUTCDay() === 1) d.setUTCDate(d.getUTCDate() + 1);
    datas.push(d.toISOString().slice(0, 10));
  }
  return datas;
}

export async function POST(req: Request) {
  const { error: authError, meuId, restrito } = await authAgendaEscrita();
  if (authError) return authError;

  try {
    const supabase = await getSupabaseServiceClient();
    const body = await req.json();
    const {
      cliente_id, profissional_id, servico_id, sub_servicos, auxiliares_ids,
      data, hora_inicio, hora_fim, duracao_min, status, canal, is_fixed,
      recurrence_type, recurrence_custom_day, allow_overlap, forcar_bloqueio,
    } = body;
    const idempotencyKey = String(
      req.headers.get('idempotency-key') || body.idempotency_key || '',
    ).trim().slice(0, 200) || null;

    if (!cliente_id || !profissional_id || !servico_id || !data || !hora_inicio) {
      return NextResponse.json({ error: 'Todos os campos obrigatórios devem ser preenchidos.' }, { status: 400 });
    }
    if (!ehUuid(cliente_id) || !ehUuid(profissional_id) || !ehUuid(servico_id)) {
      return NextResponse.json({ error: 'Cliente, profissional ou serviço inválido.' }, { status: 400 });
    }
    if (!dataValida(data) || horaParaMinutos(String(hora_inicio)) === null) {
      return NextResponse.json({ error: 'Data ou hora inválida.' }, { status: 400 });
    }
    const auxiliares: string[] = Array.isArray(auxiliares_ids)
      ? [...new Set(auxiliares_ids.filter(ehUuid))]
      : [];
    if (Array.isArray(auxiliares_ids) && auxiliares.length !== auxiliares_ids.length) {
      return NextResponse.json({ error: 'Auxiliar inválido.' }, { status: 400 });
    }

    if (restrito && profissional_id !== meuId && !auxiliares.includes(meuId as string)) {
      return negadoAgenda();
    }

    const statusDb = status === undefined || status === null || status === ''
      ? 'CONFIRMED'
      : statusParaDb(status);
    if (!statusDb) {
      return NextResponse.json({ error: 'Status inválido.' }, { status: 400 });
    }
    const solicitacao = statusDb === 'REQUESTED';

    // Retroativo: só gestão/secretaria (agenda=write, não restrito)
    if (restrito && !solicitacao) {
      const agora = agoraSaoPaulo();
      const inicioMin = horaParaMinutos(String(hora_inicio)) ?? 0;
      if (data < agora.data || (data === agora.data && inicioMin < agora.minutos)) {
        return NextResponse.json(
          { error: 'Lançamento retroativo é restrito à gestão/secretaria.' },
          { status: 403 },
        );
      }
    }

    const subIds = idsSubServicos(sub_servicos);
    await validarExistencia(supabase, [
      { tabela: 'salon_customers', id: cliente_id, rotulo: 'Cliente' },
      { tabela: 'salon_professionals', id: profissional_id, rotulo: 'Profissional' },
      ...auxiliares.map((id) => ({ tabela: 'salon_professionals', id, rotulo: 'Auxiliar' })),
    ]);
    const duracaoServico = await duracaoServicos(supabase, servico_id, subIds);

    const horaInicio = solicitacao ? '00:00' : String(hora_inicio).slice(0, 5);
    const fimCalc = solicitacao
      ? { horaFim: '00:00', duracaoMin: 0, viraMeiaNoite: false }
      : calcularHoraFim({
          horaInicio,
          duracaoServicoMin: duracaoServico,
          duracaoInformadaMin: duracao_min ? Number(duracao_min) : null,
          horaFimInformada: hora_fim || null,
        })!;

    const recorrente = Boolean(is_fixed && recurrence_type);
    const datas = recorrente
      ? datasRecorrencia(data, String(recurrence_type), recurrence_custom_day ? parseInt(recurrence_custom_day) : null)
      : [data];
    const profissionaisIds = [profissional_id, ...auxiliares];

    // Bloqueio/férias: 409 (encaixe automático não fura). Conflito com
    // agendamento: encaixe automático preservado.
    const { conflitantes } = solicitacao
      ? { conflitantes: [] as any[] }
      : await checarDisponibilidade(
          supabase,
          datas.map((d) => ({
            data: d, horaInicio, horaFim: fimCalc.horaFim, profissionaisIds,
          })),
          { permitirSobreposicao: true, forcarBloqueio: forcar_bloqueio === true },
        );
    const datasComConflito = new Set(conflitantes.map((c: any) => c.date));

    const subServicosLimpos = Array.isArray(sub_servicos)
      ? sub_servicos.filter((s: any) => !s?._meta && (typeof s === 'string' ? s.trim() !== '' : s?.id?.trim() !== ''))
      : [];

    const payloads = datas.map((d) => {
      const encaixe = Boolean(allow_overlap) || datasComConflito.has(d);
      const meta = montarMeta({
        allowOverlap: encaixe,
        auxiliaresIds: auxiliares.length > 0 ? auxiliares : undefined,
        solicitacao: solicitacao ? true : undefined,
        duracaoRealMin: fimCalc.viraMeiaNoite ? fimCalc.duracaoMin : null,
      });
      const payload: Record<string, any> = {
        customer_id: cliente_id,
        professional_id: profissional_id,
        service_id: servico_id,
        date: d,
        start_time: horaInicio,
        end_time: fimCalc.horaFim,
        status: statusDb,
        channel: (canal === 'online' || canal === 'ONLINE') ? 'ONLINE' : 'RECEPTION',
        is_fixed: Boolean(is_fixed),
        recurrence_type: recurrence_type || null,
        recurrence_custom_day: recurrence_custom_day ? parseInt(recurrence_custom_day) : null,
        allow_overlap: encaixe,
        sub_services: [...subServicosLimpos, meta],
      };
      if (auxiliares.length > 0) payload.assistant_ids = auxiliares;
      if (idempotencyKey) {
        payload.idempotency_key = recorrente ? `admin:${idempotencyKey}:${d}` : `admin:${idempotencyKey}`;
      }
      return payload;
    });

    const { linhas, jaExistia } = await inserirAgendamentosComTrava(supabase, payloads, {
      permitirSobreposicao: true,
      forcarBloqueio: forcar_bloqueio === true,
    });

    // Existentes sobrepostos também constam como encaixe (comportamento
    // atual); falha aqui não desfaz a criação, mas é sinalizada.
    let aviso: string | undefined;
    const idsMarcar = [...new Set(conflitantes.map((c: any) => c.id).filter(Boolean))];
    for (const conflito of conflitantes) {
      if (!idsMarcar.includes(conflito.id)) continue;
      idsMarcar.splice(idsMarcar.indexOf(conflito.id), 1);
      const meta = montarMeta({ metaExistente: metaDoAgendamento(conflito), allowOverlap: true });
      const subs = [
        ...(Array.isArray(conflito.sub_services) ? conflito.sub_services.filter((s: any) => !s?._meta) : []),
        meta,
      ];
      const { error: erroMarcar } = await supabase
        .from('salon_appointments')
        .update({ allow_overlap: true, sub_services: subs })
        .eq('id', conflito.id);
      if (erroMarcar) {
        console.error('[api/agendamentos/admin] Falha ao marcar encaixe no existente:', erroMarcar.message);
        aviso = 'Agendamento salvo; não foi possível marcar o encaixe no atendimento sobreposto.';
      }
    }

    return NextResponse.json({
      success: true,
      agendamento: linhas[0],
      agendamentos: linhas,
      projecoes: linhas.length,
      ...(jaExistia ? { ja_existia: true } : {}),
      ...(aviso ? { aviso } : {}),
    });
  } catch (err) {
    if (err instanceof AgendaErro) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    console.error('[api/agendamentos/admin] Erro inesperado:', err);
    return NextResponse.json({ error: 'Erro interno ao salvar agendamento.' }, { status: 500 });
  }
}

export async function PUT(req: Request) {
  const { error: authError, meuId, restrito } = await authAgendaEscrita();
  if (authError) return authError;

  try {
    const supabase = await getSupabaseServiceClient();
    const body = await req.json();
    const {
      id, cliente_id, profissional_id, servico_id, sub_servicos, auxiliares_ids,
      data, hora_inicio, hora_fim, duracao_min, status, allow_overlap,
      is_fixed, recurrence_type, recurrence_custom_day, replicate_to_future,
      forcar_bloqueio,
    } = body;

    if (!id || !ehUuid(id)) {
      return NextResponse.json({ error: 'ID do agendamento é obrigatório.' }, { status: 400 });
    }
    if (data !== undefined && !dataValida(data)) {
      return NextResponse.json({ error: 'Data inválida.' }, { status: 400 });
    }
    if (hora_inicio !== undefined && horaParaMinutos(String(hora_inicio)) === null) {
      return NextResponse.json({ error: 'Hora inválida.' }, { status: 400 });
    }

    const { data: existente, error: erroExistente } = await supabase
      .from('salon_appointments')
      .select('*')
      .eq('id', id)
      .maybeSingle();
    if (erroExistente) {
      console.error('[api/agendamentos/admin PUT] Falha ao buscar:', erroExistente.message);
      return NextResponse.json({ error: 'Não foi possível validar o agendamento.' }, { status: 500 });
    }
    if (!existente) {
      return NextResponse.json({ error: 'Agendamento não encontrado.' }, { status: 404 });
    }

    const auxiliaresNovos: string[] | undefined = auxiliares_ids === undefined
      ? undefined
      : [...new Set((Array.isArray(auxiliares_ids) ? auxiliares_ids : []).filter(ehUuid))];

    if (restrito) {
      if (!ehDonoDoAgendamento(existente, meuId)) return negadoAgenda();
      const novoTitular = profissional_id || existente.professional_id;
      const novosAuxiliares = auxiliaresNovos ?? auxiliaresDoAgendamento(existente);
      if (novoTitular !== meuId && !novosAuxiliares.includes(meuId as string)) return negadoAgenda();
    }

    const eraSolicitacao = ehSolicitacaoSemHorario(existente);
    const definindoHorario = eraSolicitacao && hora_inicio !== undefined
      && horaParaMinutos(String(hora_inicio)) !== 0;

    // Status: transição válida; definir horário de solicitação confirma
    // por padrão (secretaria marcou), salvo status explícito.
    let statusDb: string | undefined;
    if (status !== undefined && status !== null && status !== '') {
      const convertido = statusParaDb(status);
      if (!convertido) return NextResponse.json({ error: 'Status inválido.' }, { status: 400 });
      statusDb = convertido;
    } else if (definindoHorario) {
      statusDb = 'CONFIRMED';
    }
    if (statusDb && !transicaoValida(existente.status, statusDb)) {
      return NextResponse.json(
        { error: `Transição de status inválida: ${existente.status} não pode virar ${statusDb}.` },
        { status: 409 },
      );
    }

    // Terminal não muda de data/hora/profissional/cliente (correção de
    // serviço/valores continua permitida para ajuste financeiro).
    const mudaAgenda = (data !== undefined && data !== existente.date)
      || (hora_inicio !== undefined && String(hora_inicio).slice(0, 5) !== String(existente.start_time).slice(0, 5))
      || (profissional_id !== undefined && profissional_id !== existente.professional_id)
      || (cliente_id !== undefined && cliente_id !== existente.customer_id);
    if (statusTerminal(existente.status) && mudaAgenda) {
      return NextResponse.json(
        { error: 'Agendamento cancelado/concluído não pode ser remarcado. Crie um novo agendamento.' },
        { status: 409 },
      );
    }

    // Retroativo (mover para o passado): só gestão/secretaria
    const dataFinal = data ?? existente.date;
    const horaInicioFinal = hora_inicio !== undefined
      ? String(hora_inicio).slice(0, 5)
      : String(existente.start_time).slice(0, 5);
    if (restrito && mudaAgenda) {
      const agora = agoraSaoPaulo();
      const inicioMin = horaParaMinutos(horaInicioFinal) ?? 0;
      if (dataFinal < agora.data || (dataFinal === agora.data && inicioMin < agora.minutos)) {
        return NextResponse.json(
          { error: 'Lançamento retroativo é restrito à gestão/secretaria.' },
          { status: 403 },
        );
      }
    }

    // Existência do que mudou
    const checks: Array<{ tabela: string; id: string; rotulo: string }> = [];
    if (cliente_id && cliente_id !== existente.customer_id) {
      if (!ehUuid(cliente_id)) return NextResponse.json({ error: 'Cliente inválido.' }, { status: 400 });
      checks.push({ tabela: 'salon_customers', id: cliente_id, rotulo: 'Cliente' });
    }
    if (profissional_id && profissional_id !== existente.professional_id) {
      if (!ehUuid(profissional_id)) return NextResponse.json({ error: 'Profissional inválido.' }, { status: 400 });
      checks.push({ tabela: 'salon_professionals', id: profissional_id, rotulo: 'Profissional' });
    }
    for (const auxId of auxiliaresNovos ?? []) {
      checks.push({ tabela: 'salon_professionals', id: auxId, rotulo: 'Auxiliar' });
    }
    if (checks.length > 0) await validarExistencia(supabase, checks);

    // hora_fim no servidor quando início/serviço/subs/duração mudam
    const servicoFinal = servico_id || existente.service_id;
    const subIds = sub_servicos !== undefined
      ? idsSubServicos(sub_servicos)
      : idsSubServicos(existente.sub_services);
    let horaFimFinal: string | undefined;
    let duracaoRealMin: number | null = null;
    const recalculaFim = hora_inicio !== undefined || servico_id !== undefined
      || sub_servicos !== undefined || duracao_min !== undefined || hora_fim !== undefined;
    if (recalculaFim && !(eraSolicitacao && !definindoHorario && hora_inicio === undefined)) {
      const duracaoServico = await duracaoServicos(supabase, servicoFinal, subIds);
      const fimCalc = calcularHoraFim({
        horaInicio: horaInicioFinal,
        duracaoServicoMin: duracaoServico,
        duracaoInformadaMin: duracao_min ? Number(duracao_min) : null,
        horaFimInformada: hora_fim || null,
      })!;
      horaFimFinal = fimCalc.horaFim;
      if (fimCalc.viraMeiaNoite) duracaoRealMin = fimCalc.duracaoMin;
    }

    const patch: Record<string, any> = { updated_at: new Date().toISOString() };
    if (cliente_id) patch.customer_id = cliente_id;
    if (profissional_id) patch.professional_id = profissional_id;
    if (servico_id) patch.service_id = servico_id;
    if (data !== undefined) patch.date = data;
    if (hora_inicio !== undefined) patch.start_time = horaInicioFinal;
    if (horaFimFinal !== undefined) patch.end_time = horaFimFinal;
    if (auxiliaresNovos !== undefined) patch.assistant_ids = auxiliaresNovos;
    if (statusDb) patch.status = statusDb;
    if (statusDb === 'CANCELLED' && existente.status !== 'CANCELLED') {
      patch.cancelado_em = new Date().toISOString();
    }
    if (body.payment_method !== undefined) patch.payment_method = body.payment_method;
    if (body.installments !== undefined) patch.installments = body.installments;
    if (body.total_amount !== undefined) patch.total_amount = body.total_amount;
    if (body.product_cost !== undefined) patch.product_cost = body.product_cost;
    if (is_fixed !== undefined) patch.is_fixed = Boolean(is_fixed);
    if (recurrence_type !== undefined) patch.recurrence_type = recurrence_type || null;
    if (recurrence_custom_day !== undefined) {
      patch.recurrence_custom_day = recurrence_custom_day ? parseInt(recurrence_custom_day) : null;
    }

    // Conflito/bloqueio quando a posição na grade muda ou o status passa
    // a ocupar horário. Encaixe automático preservado; bloqueio só fura
    // com forcar_bloqueio explícito.
    const statusFinal = statusDb ?? existente.status;
    const passaAOcupar = (STATUS_OCUPAM_HORARIO as readonly string[]).includes(statusFinal)
      && !(STATUS_OCUPAM_HORARIO as readonly string[]).includes(existente.status);
    const posicaoMudou = mudaAgenda || auxiliaresNovos !== undefined || horaFimFinal !== undefined;
    let encaixeAutomatico = false;
    if ((posicaoMudou || passaAOcupar || definindoHorario)
        && (STATUS_OCUPAM_HORARIO as readonly string[]).includes(statusFinal)
        && horaParaMinutos(horaInicioFinal) !== 0) {
      const profissionaisIds = [
        profissional_id || existente.professional_id,
        ...(auxiliaresNovos ?? auxiliaresDoAgendamento(existente)),
      ];
      const { conflitantes } = await checarDisponibilidade(supabase, [{
        data: dataFinal,
        horaInicio: horaInicioFinal,
        horaFim: horaFimFinal ?? String(existente.end_time).slice(0, 5),
        profissionaisIds,
        ignorarId: id,
      }], { permitirSobreposicao: true, forcarBloqueio: forcar_bloqueio === true });
      encaixeAutomatico = conflitantes.length > 0;
    }

    const allowOverlapFinal = allow_overlap !== undefined
      ? Boolean(allow_overlap) || encaixeAutomatico
      : (encaixeAutomatico ? true : undefined);
    if (allowOverlapFinal !== undefined) patch.allow_overlap = allowOverlapFinal;

    // sub_services preservando o _meta existente (financeiro, insumos…)
    if (sub_servicos !== undefined || allowOverlapFinal !== undefined
        || auxiliaresNovos !== undefined || definindoHorario || duracaoRealMin) {
      const meta = montarMeta({
        metaExistente: metaDoAgendamento(existente),
        allowOverlap: allowOverlapFinal,
        auxiliaresIds: auxiliaresNovos,
        solicitacao: definindoHorario ? false : undefined,
        duracaoRealMin,
      });
      const subsBase = sub_servicos !== undefined
        ? sub_servicos.filter((s: any) => !s?._meta && (typeof s === 'string' ? s.trim() !== '' : s?.id?.trim() !== ''))
        : (Array.isArray(existente.sub_services)
            ? existente.sub_services.filter((s: any) => !s?._meta)
            : []);
      patch.sub_services = [...subsBase, meta];
    }

    // Update tolerante a coluna pré-migration (assistant_ids etc.)
    let atualizado: any = null;
    const patchAtual = { ...patch };
    for (let tentativa = 0; tentativa < 6 && !atualizado; tentativa++) {
      const { data: row, error } = await supabase
        .from('salon_appointments')
        .update(patchAtual)
        .eq('id', id)
        .select('*')
        .maybeSingle();
      if (!error) {
        if (!row) {
          return NextResponse.json({ error: 'Agendamento não encontrado.' }, { status: 404 });
        }
        atualizado = row;
        break;
      }
      const msg = String(error.message || '');
      if (msg.includes('REQUESTED') && patchAtual.status === 'REQUESTED') {
        patchAtual.status = 'PENDING';
        continue;
      }
      const coluna = ['assistant_ids', 'allow_overlap', 'sub_services', 'cancelado_em']
        .find((c) => msg.includes(c) && c in patchAtual);
      if (coluna) {
        delete patchAtual[coluna];
        continue;
      }
      console.error('[api/agendamentos/admin PUT] Falha ao atualizar:', msg);
      return NextResponse.json({ error: 'Não foi possível salvar as alterações. Tente novamente.' }, { status: 500 });
    }
    if (!atualizado) {
      return NextResponse.json({ error: 'Não foi possível salvar as alterações. Tente novamente.' }, { status: 500 });
    }

    // Replicar serviço para futuros ocupando horário do mesmo cliente
    let futurosAtualizados = 0;
    let futurosFalharam = 0;
    if (replicate_to_future && cliente_id && data && servico_id) {
      let futureQuery = supabase
        .from('salon_appointments')
        .select('id, date, start_time, end_time, status, professional_id')
        .eq('customer_id', cliente_id)
        .gt('date', data)
        .in('status', [...STATUS_OCUPAM_HORARIO]);
      if (restrito) futureQuery = futureQuery.eq('professional_id', meuId);
      else if (profissional_id) futureQuery = futureQuery.eq('professional_id', profissional_id);

      const { data: futureAppts, error: errFut } = await futureQuery;
      if (errFut) {
        console.error('[api/agendamentos/admin PUT] Falha ao buscar futuros:', errFut.message);
        futurosFalharam = -1;
      } else if (futureAppts && futureAppts.length > 0) {
        const duracaoServico = await duracaoServicos(supabase, servico_id, subIds);
        for (const fut of futureAppts) {
          const inicioFut = String(fut.start_time).slice(0, 5);
          const fimFut = calcularHoraFim({
            horaInicio: inicioFut,
            duracaoServicoMin: duracaoServico,
            duracaoInformadaMin: duracao_min ? Number(duracao_min) : null,
          })!.horaFim;
          const futurePatch: Record<string, any> = {
            service_id: servico_id,
            end_time: fimFut,
            updated_at: new Date().toISOString(),
          };
          if (patch.sub_services !== undefined) futurePatch.sub_services = patch.sub_services;
          if (patch.assistant_ids !== undefined) futurePatch.assistant_ids = patch.assistant_ids;
          const { error: errUpdateFut } = await supabase
            .from('salon_appointments')
            .update(futurePatch)
            .eq('id', fut.id);
          if (errUpdateFut) futurosFalharam++;
          else futurosAtualizados++;
        }
      }
    }

    return NextResponse.json({
      success: true,
      agendamento: atualizado,
      futuros_atualizados: futurosAtualizados,
      ...(futurosFalharam !== 0 ? { futuros_falharam: futurosFalharam } : {}),
    });
  } catch (err) {
    if (err instanceof AgendaErro) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    console.error('[api/agendamentos/admin PUT] Erro inesperado:', err);
    return NextResponse.json({ error: 'Erro interno ao atualizar agendamento.' }, { status: 500 });
  }
}

export async function DELETE(req: Request) {
  const { error: authError, meuId, restrito } = await authAgendaEscrita();
  if (authError) return authError;

  try {
    const supabase = await getSupabaseServiceClient();
    const url = new URL(req.url);
    let body: any = {};
    try {
      body = await req.json();
    } catch {
      // corpo vazio: usa query params
    }

    const id = body.id || url.searchParams.get('id');
    const modo = body.modo || url.searchParams.get('modo') || 'apenas_dia';
    const excluirAtual = Boolean(body.excluir_atual);

    if (!id || !ehUuid(id)) {
      return NextResponse.json({ error: 'ID do agendamento é obrigatório' }, { status: 400 });
    }
    if (!['apenas_dia', 'cancelar_futuros', 'excluir_futuros', 'excluir_tudo'].includes(modo)) {
      return NextResponse.json({ error: 'Modo de exclusão inválido.' }, { status: 400 });
    }
    // Massa (futuros) só agenda=write; profissional/auxiliar só o dia, no próprio.
    if (restrito && modo !== 'apenas_dia') return negadoAgenda();

    const { data: appt, error: errAppt } = await supabase
      .from('salon_appointments')
      .select('id, customer_id, date, status, professional_id, assistant_ids, sub_services')
      .eq('id', id)
      .maybeSingle();
    if (errAppt) {
      console.error('[api/agendamentos/admin DELETE] Falha ao buscar:', errAppt.message);
      return NextResponse.json({ error: 'Não foi possível validar o agendamento.' }, { status: 500 });
    }
    if (!appt) {
      return NextResponse.json({ error: 'Agendamento não encontrado' }, { status: 404 });
    }
    if (restrito && !ehDonoDoAgendamento(appt, meuId)) return negadoAgenda();
    // Concluído é histórico financeiro: restrito não exclui nem cancela.
    if (restrito && appt.status === 'COMPLETED') return negadoAgenda();
    if (!excluirAtual && appt.status === 'COMPLETED') {
      return NextResponse.json(
        { error: 'Agendamento concluído não pode ser cancelado.' },
        { status: 409 },
      );
    }

    // Futuros do mesmo cliente: cancelar ignora já cancelados/concluídos
    // (contagem honesta); excluir limpa a grade exceto concluídos.
    let futureIds: string[] = [];
    if (appt.customer_id && appt.date && modo !== 'apenas_dia') {
      const { data: futs, error: errFuts } = await supabase
        .from('salon_appointments')
        .select('id, status')
        .eq('customer_id', appt.customer_id)
        .gt('date', appt.date)
        .neq('status', 'COMPLETED');
      if (errFuts) {
        console.error('[api/agendamentos/admin DELETE] Falha ao buscar futuros:', errFuts.message);
        return NextResponse.json({ error: 'Não foi possível validar os agendamentos futuros.' }, { status: 500 });
      }
      futureIds = (futs || [])
        .filter((f: any) => modo === 'cancelar_futuros' ? f.status !== 'CANCELLED' : true)
        .map((f: any) => f.id);
    }

    const agoraIso = new Date().toISOString();
    let cancelados = 0;
    let excluidos = 0;

    // Cada ação é UMA instrução (atômica) e a contagem vem das linhas
    // realmente afetadas (.select), nunca do tamanho da lista pedida.
    const cancelarIds = async (ids: string[]): Promise<number> => {
      if (ids.length === 0) return 0;
      let { data, error } = await supabase
        .from('salon_appointments')
        .update({ status: 'CANCELLED', cancelado_em: agoraIso })
        .in('id', ids)
        .neq('status', 'CANCELLED')
        .neq('status', 'COMPLETED')
        .select('id');
      if (error && String(error.message || '').includes('cancelado_em')) {
        ({ data, error } = await supabase
          .from('salon_appointments')
          .update({ status: 'CANCELLED' })
          .in('id', ids)
          .neq('status', 'CANCELLED')
          .neq('status', 'COMPLETED')
          .select('id'));
      }
      if (error) throw new AgendaErro('Não foi possível cancelar. Tente novamente.', 500);
      return data?.length ?? 0;
    };
    const excluirIds = async (ids: string[]): Promise<number> => {
      if (ids.length === 0) return 0;
      const { data, error } = await supabase
        .from('salon_appointments')
        .delete()
        .in('id', ids)
        .select('id');
      if (error) throw new AgendaErro('Não foi possível excluir. Tente novamente.', 500);
      return data?.length ?? 0;
    };

    try {
      if (modo === 'apenas_dia') {
        if (excluirAtual) excluidos += await excluirIds([id]);
        else cancelados += await cancelarIds([id]);
      } else if (modo === 'cancelar_futuros') {
        if (excluirAtual) {
          excluidos += await excluirIds([id]);
          cancelados += await cancelarIds(futureIds);
        } else {
          // Atual + futuros numa instrução só
          cancelados += await cancelarIds([id, ...futureIds]);
        }
      } else if (modo === 'excluir_futuros') {
        if (excluirAtual) {
          excluidos += await excluirIds([id, ...futureIds]);
        } else {
          cancelados += await cancelarIds([id]);
          excluidos += await excluirIds(futureIds);
        }
      } else {
        // excluir_tudo
        excluidos += await excluirIds([id, ...futureIds]);
      }
    } catch (err) {
      // Parcial honesto: informa o que já foi feito antes da falha.
      if (err instanceof AgendaErro && (cancelados > 0 || excluidos > 0)) {
        return NextResponse.json(
          { error: err.message, parcial: true, modo, cancelados, excluidos },
          { status: err.status },
        );
      }
      throw err;
    }

    return NextResponse.json({
      success: true,
      modo,
      cancelados,
      excluidos,
      future_count: futureIds.length,
    });
  } catch (err) {
    if (err instanceof AgendaErro) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    console.error('[api/agendamentos/admin DELETE] Erro:', err);
    return NextResponse.json({ error: 'Erro ao processar cancelamento/exclusão' }, { status: 500 });
  }
}
