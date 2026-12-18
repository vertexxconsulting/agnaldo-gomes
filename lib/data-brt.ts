/**
 * Helper único de data/hora do Studio — fuso America/Sao_Paulo (BRT).
 *
 * Motivo: `new Date().toISOString().split('T')[0]` é a data em UTC. No
 * servidor (Vercel roda em UTC) e no navegador depois das 21h BRT, isso
 * "vira amanhã" 3 horas antes da meia-noite local: a agenda abria no dia
 * seguinte e o relatório do dia saía errado (auditoria 2026-12-17).
 *
 * Regras:
 * - "Hoje", mês atual, períodos e formatação para exibição passam por aqui.
 * - Datas de calendário já gravadas como `YYYY-MM-DD` (coluna `date`) são
 *   tratadas como texto puro, sem conversão de fuso (somarDias etc.).
 * - Timestamps (`created_at`, `paid_at`) são instantes: para saber a que
 *   dia/mês BRT pertencem, use dataBRTde/mesBRTde — nunca `.slice(0, 10)`.
 * - Não hardcodar UTC-3: o Brasil já teve horário de verão e pode voltar;
 *   quem resolve o offset é o Intl com o fuso nomeado.
 */

export const FUSO_BRT = 'America/Sao_Paulo';

export interface PartesBRT {
  ano: number;
  mes: number; // 1..12
  dia: number; // 1..31
  hora: number; // 0..23
  minuto: number; // 0..59
  segundo: number; // 0..59
  diaSemana: number; // 0 = domingo .. 6 = sábado
  /** YYYY-MM-DD no fuso BRT */
  dataISO: string;
  /** HH:MM no fuso BRT */
  horaHHMM: string;
}

const fmtPartes = new Intl.DateTimeFormat('en-US', {
  timeZone: FUSO_BRT,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
  weekday: 'short',
});

const DIA_SEMANA: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** Decompõe um instante nas partes do relógio de parede BRT. */
export function partesBRT(instante: Date = new Date()): PartesBRT {
  const partes: Record<string, string> = {};
  for (const p of fmtPartes.formatToParts(instante)) {
    if (p.type !== 'literal') partes[p.type] = p.value;
  }
  const ano = Number(partes.year);
  const mes = Number(partes.month);
  const dia = Number(partes.day);
  // hourCycle h23 pode devolver "24" à meia-noite em alguns motores.
  const hora = Number(partes.hour) % 24;
  const minuto = Number(partes.minute);
  const segundo = Number(partes.second);
  return {
    ano,
    mes,
    dia,
    hora,
    minuto,
    segundo,
    diaSemana: DIA_SEMANA[partes.weekday] ?? 0,
    dataISO: `${ano}-${pad(mes)}-${pad(dia)}`,
    horaHHMM: `${pad(hora)}:${pad(minuto)}`,
  };
}

/** Agora no relógio BRT (partes + dataISO + horaHHMM). */
export function agoraBRT(instante: Date = new Date()): PartesBRT {
  return partesBRT(instante);
}

/** Hoje em BRT como YYYY-MM-DD. Substitui toISOString().split('T')[0]. */
export function hojeBRT(instante: Date = new Date()): string {
  return partesBRT(instante).dataISO;
}

/** Mês atual em BRT como YYYY-MM. Substitui toISOString().slice(0, 7). */
export function mesBRT(instante: Date = new Date()): string {
  const p = partesBRT(instante);
  return `${p.ano}-${pad(p.mes)}`;
}

/**
 * Dia BRT (YYYY-MM-DD) a que um instante pertence.
 * Aceita Date, timestamp ISO ou epoch ms. Retorna '' para entrada inválida.
 * Se a entrada já for só a data (YYYY-MM-DD), devolve ela mesma.
 */
export function dataBRTde(instante: Date | string | number | null | undefined): string {
  if (instante == null || instante === '') return '';
  if (typeof instante === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(instante)) return instante;
  const d = instante instanceof Date ? instante : new Date(instante);
  if (Number.isNaN(d.getTime())) return '';
  return partesBRT(d).dataISO;
}

/** Mês BRT (YYYY-MM) a que um instante pertence. '' se inválido. */
export function mesBRTde(instante: Date | string | number | null | undefined): string {
  return dataBRTde(instante).slice(0, 7);
}

/** Hora atual BRT em HH:MM. */
export function horaAtualBRT(instante: Date = new Date()): string {
  return partesBRT(instante).horaHHMM;
}

/**
 * Soma dias a uma data de calendário YYYY-MM-DD (aritmética pura, sem fuso:
 * meio-dia UTC nunca cruza a virada por offset).
 */
export function somarDias(iso: string, dias: number): string {
  const d = new Date(`${iso.slice(0, 10)}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
}

/** Dia da semana (0=domingo) de uma data de calendário YYYY-MM-DD. */
export function diaSemanaDe(iso: string): number {
  return new Date(`${iso.slice(0, 10)}T12:00:00Z`).getUTCDay();
}

export interface PeriodoISO {
  inicio: string; // YYYY-MM-DD
  fim: string; // YYYY-MM-DD
}

/** Primeiro e último dia de um mês (mes 1..12). */
export function periodoDoMes(ano: number, mes: number): PeriodoISO & { ano: number; mes: number } {
  const ultimoDia = new Date(Date.UTC(ano, mes, 0)).getUTCDate();
  return {
    ano,
    mes,
    inicio: `${ano}-${pad(mes)}-01`,
    fim: `${ano}-${pad(mes)}-${pad(ultimoDia)}`,
  };
}

/**
 * Mês BRT deslocado por offset (0 = mês atual, -1 = mês anterior fechado,
 * +1 = próximo). É o que o relatório mensal do dia 1 usa: offset -1.
 */
export function periodoMesBRT(offset = 0, instante: Date = new Date()) {
  const p = partesBRT(instante);
  const total = p.ano * 12 + (p.mes - 1) + offset;
  const ano = Math.floor(total / 12);
  const mes = (total % 12) + 1;
  return periodoDoMes(ano, mes);
}

/**
 * Semana BRT que contém o instante. `primeiroDia`: 0 = domingo (relatório
 * semanal), 1 = segunda (fechamento de comissões).
 */
export function periodoSemanaBRT(
  instante: Date = new Date(),
  primeiroDia: 0 | 1 = 0,
): PeriodoISO {
  const p = partesBRT(instante);
  const retroceder = (p.diaSemana - primeiroDia + 7) % 7;
  const inicio = somarDias(p.dataISO, -retroceder);
  return { inicio, fim: somarDias(inicio, 6) };
}

/** Offset do fuso BRT (ms) no instante dado — sem hardcodar -3h. */
function offsetBRTms(instante: Date): number {
  const p = partesBRT(instante);
  const comoUTC = Date.UTC(p.ano, p.mes - 1, p.dia, p.hora, p.minuto, p.segundo);
  // Trunca os ms do instante para comparar na mesma precisão das partes.
  return comoUTC - Math.floor(instante.getTime() / 1000) * 1000;
}

/**
 * Instante (Date) da meia-noite BRT de uma data YYYY-MM-DD
 * (padrão: hoje BRT). Para filtros `gte/lte` em colunas timestamptz.
 */
export function inicioDoDiaBRT(iso: string = hojeBRT()): Date {
  const [ano, mes, dia] = iso.slice(0, 10).split('-').map(Number);
  const chute = new Date(Date.UTC(ano, mes - 1, dia, 3, 0, 0));
  return new Date(Date.UTC(ano, mes - 1, dia) - offsetBRTms(chute));
}

/** Instante do último milissegundo do dia BRT (23:59:59.999). */
export function fimDoDiaBRT(iso: string = hojeBRT()): Date {
  return new Date(inicioDoDiaBRT(somarDias(iso, 1)).getTime() - 1);
}

/** YYYY-MM-DD -> DD/MM/AAAA (texto puro, sem fuso). */
export function formatarDataBR(iso: string | null | undefined): string {
  if (!iso) return '';
  const [ano, mes, dia] = iso.slice(0, 10).split('-');
  if (!ano || !mes || !dia) return iso;
  return `${dia}/${mes}/${ano}`;
}

/** YYYY-MM-DD -> DD/MM (texto puro, sem fuso). */
export function formatarDiaMesBR(iso: string | null | undefined): string {
  if (!iso) return '';
  const [, mes, dia] = iso.slice(0, 10).split('-');
  if (!mes || !dia) return iso;
  return `${dia}/${mes}`;
}

/** Instante -> "DD/MM/AAAA às HH:MM" no fuso BRT. */
export function formatarDataHoraBRT(instante: Date | string | number = new Date()): string {
  const d = instante instanceof Date ? instante : new Date(instante);
  if (Number.isNaN(d.getTime())) return '';
  const p = partesBRT(d);
  return `${pad(p.dia)}/${pad(p.mes)}/${p.ano} às ${p.horaHHMM}`;
}

/** Nome do mês em pt-BR (ex.: "dezembro"), a partir de ano/mês ou de um instante BRT. */
export function nomeMesBR(anoOuInstante: number | Date, mes?: number): string {
  let ano: number;
  let m: number;
  if (anoOuInstante instanceof Date) {
    const p = partesBRT(anoOuInstante);
    ano = p.ano;
    m = p.mes;
  } else {
    ano = anoOuInstante;
    m = mes ?? 1;
  }
  // Meio-dia UTC: o nome do mês não depende do fuso do navegador/servidor.
  return new Intl.DateTimeFormat('pt-BR', { month: 'long', timeZone: 'UTC' })
    .format(new Date(Date.UTC(ano, m - 1, 15, 12)));
}

const fmtMoeda = new Intl.NumberFormat('pt-BR', {
  style: 'currency',
  currency: 'BRL',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/**
 * Valor monetário pt-BR: 1234.5 -> "R$ 1.234,50".
 * Substitui `R$ ${valor.toFixed(2)}` (que exibia "R$ 1234.50").
 */
export function formatarMoedaBRL(valor: number | string | null | undefined): string {
  const n = Number(valor ?? 0);
  // Intl usa espaço não-quebrável após R$; normaliza para espaço comum
  // (PDF/WhatsApp não renderizam NBSP de forma consistente).
  return fmtMoeda.format(Number.isFinite(n) ? n : 0).replace(/\u00a0/g, ' ');
}
