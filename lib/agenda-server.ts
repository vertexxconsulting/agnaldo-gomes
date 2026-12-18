/**
 * Acesso ao banco da agenda (fase 5A): checagens fail-closed e inserção
 * com trava contra corrida.
 *
 * Trava: RPC `agenda_criar_agendamentos` (migration
 * supabase_migration_agenda_fase5.sql) faz advisory_xact_lock por
 * profissional+data (titular e auxiliares), confere conflito/bloqueio e
 * insere — tudo na mesma transação. Sem a migration aplicada, o código
 * cai para insert direto APÓS as mesmas checagens em memória (janela de
 * corrida residual, documentada) e tolera colunas/enum ainda ausentes
 * (idempotency_key, assistant_ids, allow_overlap, sub_services,
 * status REQUESTED -> PENDING + _meta).
 *
 * Erro em qualquer consulta de checagem = falha (nunca "prossegue sem
 * validar", que era como bloqueios eram ignorados: a rota pública lia
 * colunas start_date/end_date que não existem em salon_schedule_blocks —
 * as reais são start_time/end_time timestamptz).
 */
import { conflitosDeHorario, bloqueioConflitante } from './agenda-regras';

export class AgendaErro extends Error {
  status: number;
  constructor(message: string, status = 500) {
    super(message);
    this.status = status;
  }
}

const COLUNAS_CHECAGEM =
  'id, date, start_time, end_time, status, professional_id, assistant_ids, sub_services, allow_overlap';

function colunaAusente(error: any, coluna: string): boolean {
  const msg = String(error?.message || '');
  return msg.includes(coluna) && (msg.includes('does not exist') || msg.includes('schema cache') || msg.includes('column'));
}

/** Agendamentos das datas (para conflito). Erro = AgendaErro (fail-closed). */
export async function buscarAgendamentosDasDatas(supabase: any, datas: string[]): Promise<any[]> {
  const unicas = [...new Set(datas)];
  let { data, error } = await supabase
    .from('salon_appointments')
    .select(COLUNAS_CHECAGEM)
    .in('date', unicas);
  if (error && (colunaAusente(error, 'assistant_ids') || colunaAusente(error, 'allow_overlap'))) {
    ({ data, error } = await supabase
      .from('salon_appointments')
      .select('id, date, start_time, end_time, status, professional_id, sub_services')
      .in('date', unicas));
  }
  if (error) {
    console.error('[agenda] Falha ao consultar agendamentos p/ conflito:', error.message);
    throw new AgendaErro('Não foi possível validar a disponibilidade. Tente novamente.', 500);
  }
  return data || [];
}

/** Bloqueios/férias dos profissionais no intervalo de datas. Erro = falha. */
export async function buscarBloqueios(
  supabase: any, profissionaisIds: string[], datas: string[],
): Promise<any[]> {
  const ordenadas = [...new Set(datas)].sort();
  const { data, error } = await supabase
    .from('salon_schedule_blocks')
    .select('id, professional_id, start_time, end_time, reason')
    .in('professional_id', [...new Set(profissionaisIds)])
    .lt('start_time', `${ordenadas[ordenadas.length - 1]}T23:59:59-03:00`)
    .gt('end_time', `${ordenadas[0]}T00:00:00-03:00`);
  if (error) {
    console.error('[agenda] Falha ao consultar bloqueios:', error.message);
    throw new AgendaErro('Não foi possível validar a disponibilidade. Tente novamente.', 500);
  }
  return data || [];
}

export interface CandidatoAgenda {
  data: string;
  horaInicio: string;
  horaFim: string;
  profissionaisIds: string[];
  ignorarId?: string;
}

/**
 * Checagem completa (conflito + bloqueio) em memória. Lança AgendaErro
 * 409 no primeiro problema, salvo `permitirSobreposicao` (encaixe da
 * gestão: conflito vira allow_overlap, decidido pelo chamador) e
 * `forcarBloqueio` (gestão assumindo furar férias/bloqueio).
 * Retorna os conflitantes (para o admin marcar encaixe).
 */
export async function checarDisponibilidade(
  supabase: any,
  candidatos: CandidatoAgenda[],
  opts: { permitirSobreposicao?: boolean; forcarBloqueio?: boolean } = {},
): Promise<{ conflitantes: any[] }> {
  const datas = candidatos.map((c) => c.data);
  const profs = candidatos.flatMap((c) => c.profissionaisIds);
  const [existentes, bloqueios] = await Promise.all([
    buscarAgendamentosDasDatas(supabase, datas),
    buscarBloqueios(supabase, profs, datas),
  ]);

  const conflitantes: any[] = [];
  for (const candidato of candidatos) {
    if (!opts.forcarBloqueio) {
      const bloqueio = bloqueioConflitante(candidato, bloqueios);
      if (bloqueio) {
        throw new AgendaErro(
          'Profissional com agenda bloqueada neste horário (folga/férias/bloqueio).',
          409,
        );
      }
    }
    const conflitos = conflitosDeHorario(candidato, existentes);
    if (conflitos.length > 0) {
      if (!opts.permitirSobreposicao) {
        throw new AgendaErro('Este horário já está ocupado. Escolha outro horário.', 409);
      }
      conflitantes.push(...conflitos);
    }
  }
  return { conflitantes };
}

/** Linha existente pela chave de idempotência (null se coluna ainda não existe). */
export async function buscarPorIdempotencyKey(supabase: any, chave: string): Promise<any | null> {
  const { data, error } = await supabase
    .from('salon_appointments')
    .select('*')
    .eq('idempotency_key', chave)
    .maybeSingle();
  if (error) {
    if (colunaAusente(error, 'idempotency_key')) return null;
    console.error('[agenda] Falha ao consultar idempotência:', error.message);
    throw new AgendaErro('Não foi possível validar o agendamento. Tente novamente.', 500);
  }
  return data || null;
}

const COLUNAS_REMOVIVEIS = ['idempotency_key', 'assistant_ids', 'allow_overlap', 'sub_services', 'cancelado_em'];

function ehEnumRequestadoAusente(error: any): boolean {
  const msg = String(error?.message || '');
  return msg.includes('REQUESTED') || msg.includes('appointment_status');
}

function ehViolacaoUnica(error: any): boolean {
  return error?.code === '23505' || String(error?.message || '').includes('duplicate key');
}

/**
 * Insert direto tolerante a schema pré-migration: remove coluna ausente
 * citada no erro e tenta de novo; REQUESTED sem enum vira PENDING
 * (o _meta solicitacao_sem_horario preserva a semântica).
 */
export async function inserirAgendamentosDireto(
  supabase: any, payloads: Record<string, any>[],
): Promise<any[]> {
  let atuais = payloads.map((p) => ({ ...p }));
  for (let tentativa = 0; tentativa < 8; tentativa++) {
    const { data, error } = await supabase
      .from('salon_appointments')
      .insert(atuais)
      .select('*');
    if (!error) return data || [];

    if (ehViolacaoUnica(error)) {
      // Corrida de idempotência: outra requisição com a mesma chave venceu.
      const chave = atuais.find((p) => p.idempotency_key)?.idempotency_key;
      if (chave) {
        const existente = await buscarPorIdempotencyKey(supabase, chave);
        if (existente) return [existente];
      }
      throw new AgendaErro('Agendamento duplicado (mesma chave de idempotência).', 409);
    }
    if (ehEnumRequestadoAusente(error) && atuais.some((p) => p.status === 'REQUESTED')) {
      atuais = atuais.map((p) => (p.status === 'REQUESTED' ? { ...p, status: 'PENDING' } : p));
      continue;
    }
    const coluna = COLUNAS_REMOVIVEIS.find(
      (c) => colunaAusente(error, c) && atuais.some((p) => c in p),
    );
    if (coluna) {
      atuais = atuais.map((p) => {
        const copia = { ...p };
        delete copia[coluna];
        return copia;
      });
      continue;
    }
    console.error('[agenda] Falha ao inserir agendamento:', error.message);
    throw new AgendaErro('Não foi possível salvar o agendamento. Tente novamente.', 500);
  }
  throw new AgendaErro('Não foi possível salvar o agendamento. Tente novamente.', 500);
}

function rpcAusente(error: any): boolean {
  const msg = String(error?.message || '');
  return error?.code === 'PGRST202' || error?.code === '42883'
    || msg.includes('agenda_criar_agendamentos');
}

/**
 * Insere 1..N agendamentos (recorrência = N) com trava anti-corrida via
 * RPC quando a migration está aplicada; sem ela, insert direto (as
 * checagens em memória do chamador já rodaram). Idempotência: payload
 * com idempotency_key já existente devolve a linha original, sem duplicar.
 */
export async function inserirAgendamentosComTrava(
  supabase: any,
  payloads: Record<string, any>[],
  opts: { permitirSobreposicao?: boolean; forcarBloqueio?: boolean } = {},
): Promise<{ linhas: any[]; viaRpc: boolean; jaExistia: boolean }> {
  const { data, error } = await supabase.rpc('agenda_criar_agendamentos', {
    p_payloads: payloads,
    p_permitir_sobreposicao: Boolean(opts.permitirSobreposicao),
    p_forcar_bloqueio: Boolean(opts.forcarBloqueio),
  });

  if (!error) {
    const linhas = Array.isArray(data) ? data : (data ? [data] : []);
    if (linhas.length === 0) {
      throw new AgendaErro('Não foi possível salvar o agendamento. Tente novamente.', 500);
    }
    return { linhas, viaRpc: true, jaExistia: linhas.some((l: any) => l?._ja_existia) };
  }

  const msg = String(error.message || '');
  if (msg.includes('AGENDA_CONFLITO')) {
    throw new AgendaErro('Este horário já está ocupado. Escolha outro horário.', 409);
  }
  if (msg.includes('AGENDA_BLOQUEIO')) {
    throw new AgendaErro('Profissional com agenda bloqueada neste horário (folga/férias/bloqueio).', 409);
  }
  if (!rpcAusente(error)) {
    console.error('[agenda] RPC agenda_criar_agendamentos falhou:', msg);
    throw new AgendaErro('Não foi possível salvar o agendamento. Tente novamente.', 500);
  }

  // Pré-migration: sem trava no banco. Idempotência manual quando a
  // coluna já existe; checagens em memória já feitas pelo chamador.
  const chave = payloads[0]?.idempotency_key;
  if (chave && payloads.length === 1) {
    const existente = await buscarPorIdempotencyKey(supabase, chave);
    if (existente) return { linhas: [existente], viaRpc: false, jaExistia: true };
  }
  const linhas = await inserirAgendamentosDireto(supabase, payloads);
  return { linhas, viaRpc: false, jaExistia: false };
}
