/**
 * Regras puras da agenda (fase 5A) — sem banco, testáveis em memória.
 *
 * Decisões (auditoria 17/12/2026, frente agenda):
 * - Status que OCUPAM horário: PENDING, CONFIRMED, IN_PROGRESS. Os mesmos
 *   no público e no admin. REQUESTED (solicitação pública sem horário
 *   definido — a secretaria define data/hora depois), CANCELLED, COMPLETED
 *   e NO_SHOW não ocupam.
 * - Solicitação pública: o passo de data está oculto e o front envia
 *   "hoje 00:00". Isso NÃO é um horário: grava status REQUESTED com
 *   start_time = end_time = 00:00 (duração zero) + _meta
 *   solicitacao_sem_horario. Não bloqueia slot, não gera 409 na 2ª do dia.
 *   Antes da migration do enum, o servidor grava PENDING + _meta (a
 *   duração zero + a exclusão nas checagens garantem o mesmo efeito).
 * - Transições: CANCELLED e COMPLETED são terminais (não ressuscitam —
 *   reabrir concluído quebraria comissão/caixa já lançados; correção é
 *   criar novo agendamento). NO_SHOW pode voltar a CONFIRMED/IN_PROGRESS
 *   (cliente chegou atrasado). Mesmo status = no-op válido (idempotente).
 * - hora_fim é calculada no servidor a partir do início exato (fora da
 *   grade continua livre) + duração: duração explícita da gestão
 *   (duracao_min) > duração implícita no hora_fim informado pela gestão
 *   (campo legítimo do modal) > duração do serviço + sub-serviços.
 *   Virada de meia-noite: end_time é TIME (não passa de 23:59); o fim é
 *   limitado a 23:59 e a duração real fica em _meta.duracao_real_min.
 * - Jornada/dia fechado: validados no servidor para o PÚBLICO (horários
 *   padrão do salão + weekly_schedule do profissional). Gestão/secretaria
 *   autenticada pode lançar retroativo e fora da jornada (encaixe);
 *   profissional/auxiliar restrito NÃO lança retroativo. Bloqueios/férias
 *   valem para público e admin (admin só fura com forcar_bloqueio=true
 *   explícito, nunca pelo allow_overlap automático de invasão).
 */

export const STATUS_OCUPAM_HORARIO = ['PENDING', 'CONFIRMED', 'IN_PROGRESS'] as const;

export type StatusDb =
  | 'REQUESTED' | 'PENDING' | 'CONFIRMED' | 'IN_PROGRESS'
  | 'COMPLETED' | 'CANCELLED' | 'NO_SHOW';

const TRANSICOES: Record<string, readonly string[]> = {
  REQUESTED: ['PENDING', 'CONFIRMED', 'CANCELLED'],
  PENDING: ['CONFIRMED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED', 'NO_SHOW'],
  CONFIRMED: ['PENDING', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED', 'NO_SHOW'],
  IN_PROGRESS: ['COMPLETED', 'CANCELLED', 'CONFIRMED'],
  NO_SHOW: ['CONFIRMED', 'IN_PROGRESS', 'CANCELLED'],
  COMPLETED: [],
  CANCELLED: [],
};

export function transicaoValida(de: string | null | undefined, para: string): boolean {
  if (!de || de === para) return true;
  const permitidas = TRANSICOES[de];
  // Status desconhecido/legado: não trava a operação por falta de mapa.
  if (!permitidas) return true;
  return permitidas.includes(para);
}

export function statusTerminal(status: string | null | undefined): boolean {
  return status === 'CANCELLED' || status === 'COMPLETED';
}

/** Normaliza status vindo do front (pt/en) para o enum do banco. null = inválido. */
export function statusParaDb(status: unknown): StatusDb | null {
  const s = String(status ?? '').trim().toLowerCase();
  switch (s) {
    case 'solicitado': case 'requested': case 'solicitacao': return 'REQUESTED';
    case 'pendente': case 'pending': return 'PENDING';
    case 'confirmado': case 'confirmed': return 'CONFIRMED';
    case 'em_atendimento': case 'in_progress': return 'IN_PROGRESS';
    case 'concluido': case 'completed': return 'COMPLETED';
    case 'cancelado': case 'cancelled': case 'canceled': return 'CANCELLED';
    case 'no_show': case 'faltou': return 'NO_SHOW';
    default: return null;
  }
}

export function horaParaMinutos(hora: string | null | undefined): number | null {
  if (!hora) return null;
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(hora).trim());
  if (!m) return null;
  const h = Number(m[1]); const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

export function minutosParaHora(minutos: number): string {
  const limitado = Math.max(0, Math.min(23 * 60 + 59, Math.round(minutos)));
  return `${String(Math.floor(limitado / 60)).padStart(2, '0')}:${String(limitado % 60).padStart(2, '0')}`;
}

export interface HoraFimCalculada {
  horaFim: string;
  duracaoMin: number;
  /** true quando início+duração passa de 23:59 (end_time limitado). */
  viraMeiaNoite: boolean;
}

/**
 * Calcula hora_fim no servidor. `duracaoInformadaMin` (gestão) tem
 * prioridade; depois a duração implícita em `horaFimInformada` (modal da
 * gestão, inclui o campo de duração) se plausível (5–720 min, aceitando
 * virada de meia-noite); por fim a duração do serviço+sub-serviços.
 */
export function calcularHoraFim(params: {
  horaInicio: string;
  duracaoServicoMin: number;
  duracaoInformadaMin?: number | null;
  horaFimInformada?: string | null;
}): HoraFimCalculada | null {
  const inicio = horaParaMinutos(params.horaInicio);
  if (inicio === null) return null;

  let duracao: number | null = null;
  const informada = Number(params.duracaoInformadaMin);
  if (Number.isFinite(informada) && informada >= 5 && informada <= 720) {
    duracao = Math.round(informada);
  } else if (params.horaFimInformada) {
    const fimInf = horaParaMinutos(params.horaFimInformada);
    if (fimInf !== null) {
      let implicita = fimInf - inicio;
      if (implicita <= 0) implicita += 24 * 60; // virada de meia-noite
      if (implicita >= 5 && implicita <= 720) duracao = implicita;
    }
  }
  if (duracao === null) {
    const servico = Number(params.duracaoServicoMin);
    duracao = Number.isFinite(servico) && servico > 0 ? Math.round(servico) : 60;
  }

  const fim = inicio + duracao;
  return {
    horaFim: minutosParaHora(fim),
    duracaoMin: duracao,
    viraMeiaNoite: fim > 23 * 60 + 59,
  };
}

/** Sobreposição em minutos exatos; duração zero (solicitação) nunca sobrepõe. */
export function sobrepoe(
  inicioA: string, fimA: string, inicioB: string, fimB: string,
): boolean {
  const a1 = horaParaMinutos(inicioA); const a2 = horaParaMinutos(fimA);
  const b1 = horaParaMinutos(inicioB); const b2 = horaParaMinutos(fimB);
  if (a1 === null || a2 === null || b1 === null || b2 === null) return false;
  if (a2 <= a1 || b2 <= b1) return false;
  return a1 < b2 && a2 > b1;
}

export function metaDoAgendamento(app: any): Record<string, any> | null {
  if (!Array.isArray(app?.sub_services)) return null;
  return app.sub_services.find((s: any) => s?._meta) ?? null;
}

export function auxiliaresDoAgendamento(app: any): string[] {
  if (Array.isArray(app?.assistant_ids) && app.assistant_ids.length > 0) {
    return app.assistant_ids.filter((x: any) => typeof x === 'string');
  }
  const meta = metaDoAgendamento(app);
  return Array.isArray(meta?.auxiliares_ids) ? meta.auxiliares_ids : [];
}

export function ehSolicitacaoSemHorario(app: any): boolean {
  if (app?.status === 'REQUESTED') return true;
  return metaDoAgendamento(app)?.solicitacao_sem_horario === true;
}

/** Ocupa a grade para fins de conflito (titular ou auxiliar). */
export function ocupaHorario(app: any): boolean {
  if (ehSolicitacaoSemHorario(app)) return false;
  return (STATUS_OCUPAM_HORARIO as readonly string[]).includes(app?.status);
}

export function profissionaisDoAgendamento(app: any): string[] {
  return [app?.professional_id, ...auxiliaresDoAgendamento(app)].filter(Boolean);
}

/**
 * Conflito de um candidato (data/hora/profissionais) com agendamentos
 * existentes já filtrados pela data. Retorna os conflitantes que ocupam.
 */
export function conflitosDeHorario(
  candidato: { data: string; horaInicio: string; horaFim: string; profissionaisIds: string[]; ignorarId?: string },
  existentes: any[],
): any[] {
  return existentes.filter((app) => {
    if (candidato.ignorarId && app.id === candidato.ignorarId) return false;
    if (app.date !== candidato.data) return false;
    if (!ocupaHorario(app)) return false;
    const profs = profissionaisDoAgendamento(app);
    if (!candidato.profissionaisIds.some((id) => profs.includes(id))) return false;
    return sobrepoe(candidato.horaInicio, candidato.horaFim, app.start_time, app.end_time);
  });
}

/**
 * Bloqueio (salon_schedule_blocks: start_time/end_time timestamptz) que
 * sobrepõe o candidato. Horário do salão é America/Sao_Paulo (-03:00,
 * sem horário de verão desde 2019).
 */
export function bloqueioConflitante(
  candidato: { data: string; horaInicio: string; horaFim: string; profissionaisIds: string[] },
  bloqueios: any[],
): any | null {
  const ini = Date.parse(`${candidato.data}T${candidato.horaInicio.slice(0, 5)}:00-03:00`);
  const fimMin = horaParaMinutos(candidato.horaFim);
  const iniMin = horaParaMinutos(candidato.horaInicio);
  if (Number.isNaN(ini) || fimMin === null || iniMin === null) return null;
  const fim = ini + Math.max(0, fimMin - iniMin) * 60_000;
  for (const b of bloqueios) {
    if (!candidato.profissionaisIds.includes(b.professional_id)) continue;
    const bIni = Date.parse(b.start_time);
    const bFim = Date.parse(b.end_time);
    if (Number.isNaN(bIni) || Number.isNaN(bFim)) continue;
    if (ini < bFim && fim > bIni) return b;
  }
  return null;
}

/** Hoje (YYYY-MM-DD) e agora em America/Sao_Paulo, independente do fuso do servidor. */
export function agoraSaoPaulo(agora: Date = new Date()): { data: string; minutos: number } {
  const partes = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(agora);
  const get = (t: string) => partes.find((p) => p.type === t)?.value ?? '00';
  return {
    data: `${get('year')}-${get('month')}-${get('day')}`,
    minutos: (Number(get('hour')) % 24) * 60 + Number(get('minute')),
  };
}

export function dataValida(data: unknown): data is string {
  if (typeof data !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(data)) return false;
  const d = new Date(`${data}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === data;
}

/** 0=domingo … 6=sábado, sem depender do fuso local. */
export function diaDaSemana(data: string): number {
  return new Date(`${data}T12:00:00Z`).getUTCDay();
}

export interface JornadaDia { aberto: boolean; inicio: string; fim: string }

/** Horários padrão do salão (espelho de DEFAULT_HORARIOS_SALAO em lib/ia-config). */
export const JORNADA_PADRAO_SALAO: Record<number, JornadaDia> = {
  0: { aberto: false, inicio: '09:00', fim: '18:00' },
  1: { aberto: false, inicio: '09:00', fim: '19:00' },
  2: { aberto: true, inicio: '09:00', fim: '19:00' },
  3: { aberto: true, inicio: '09:00', fim: '19:00' },
  4: { aberto: true, inicio: '09:00', fim: '19:00' },
  5: { aberto: true, inicio: '09:00', fim: '19:00' },
  6: { aberto: true, inicio: '08:00', fim: '17:00' },
};

const DIAS_CHAVE = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sab'];

/**
 * Jornada efetiva do dia: weekly_schedule do profissional (chave numérica
 * ou dom/seg/…; {ativo,inicio,fim} ou {start,end}) sobre o padrão do
 * salão. Profissional sem jornada cadastrada segue o salão.
 */
export function jornadaDoDia(data: string, weeklySchedule: any): JornadaDia {
  const dia = diaDaSemana(data);
  const base = { ...JORNADA_PADRAO_SALAO[dia] };
  if (!weeklySchedule || typeof weeklySchedule !== 'object') return base;
  const cfg = weeklySchedule[dia] ?? weeklySchedule[String(dia)] ?? weeklySchedule[DIAS_CHAVE[dia]];
  if (!cfg || typeof cfg !== 'object') return base;
  const ativo = cfg.ativo ?? cfg.active ?? cfg.aberto;
  if (ativo === false) return { ...base, aberto: false };
  return {
    aberto: true,
    inicio: cfg.inicio || cfg.start || base.inicio,
    fim: cfg.fim || cfg.end || base.fim,
  };
}

export type ErroJornada = 'dia_fechado' | 'fora_da_jornada' | 'no_passado' | null;

/** Validação pública de data/hora: passado, dia fechado e jornada. */
export function validarHorarioPublico(params: {
  data: string;
  horaInicio: string;
  weeklySchedule?: any;
  agora?: Date;
}): ErroJornada {
  const { data: hoje, minutos: agoraMin } = agoraSaoPaulo(params.agora);
  const inicio = horaParaMinutos(params.horaInicio);
  if (inicio === null) return 'fora_da_jornada';
  if (params.data < hoje || (params.data === hoje && inicio <= agoraMin)) return 'no_passado';
  const jornada = jornadaDoDia(params.data, params.weeklySchedule);
  if (!jornada.aberto) return 'dia_fechado';
  const jIni = horaParaMinutos(jornada.inicio) ?? 0;
  const jFim = horaParaMinutos(jornada.fim) ?? 24 * 60;
  if (inicio < jIni || inicio >= jFim) return 'fora_da_jornada';
  return null;
}

/**
 * Solicitação pública sem horário: sem data/hora, ou o fictício "00:00"
 * que o front envia com o passo de data oculto (00:00 nunca é horário
 * real do salão). A data, se vier futura, é a data pretendida (ex.: noiva).
 */
export function ehSolicitacaoPublica(data: unknown, hora: unknown): boolean {
  if (!data || !hora) return true;
  return horaParaMinutos(String(hora)) === 0;
}
