/**
 * Regras de disparo de mensagens dos crons (auditoria fase 6).
 *
 * O que este módulo garante, para TODOS os disparos (reativação, feedback,
 * aniversário, regras de marketing, confirmação/lembrete):
 *
 * 1. JANELA DE ENVIO: nada sai de madrugada. Padrão 08:00–20:00 BRT
 *    (início inclusivo, fim exclusivo). `force=true` manual do admin fura a
 *    janela de propósito (teste/disparo consciente); o cron agendado e o
 *    dispatcher nunca furam.
 * 2. OPT-OUT: quem respondeu PARAR/SAIR/STOP no WhatsApp (webhook
 *    /api/webhooks/evolution) não recebe marketing, reativação, feedback
 *    nem aniversário. Confirmação/lembrete de agendamento são transacionais
 *    (o cliente tem horário marcado) e NÃO são bloqueados por opt-out.
 * 3. COOLDOWN DE REATIVAÇÃO: mínimo de 30 dias entre duas reativações ao
 *    mesmo cliente (antes: todo dia, para sempre).
 * 4. TETO DE MARKETING: no máximo 4 mensagens de marketing por cliente em
 *    30 dias. Contam reativação, regra personalizada, aniversário e
 *    feedback; o teto BLOQUEIA os promocionais (reativação e regra).
 *    Aniversário/feedback contam para o teto mas não são bloqueados por
 *    ele (são relacionamento pós-atendimento, não campanha) — opt-out
 *    bloqueia todos.
 * 5. ANTI-DUPLICAÇÃO EM CONCORRÊNCIA: reserva ANTES do envio na tabela
 *    salon_marketing_dispatches, com UNIQUE em chave_unica. Duas execuções
 *    simultâneas: uma reserva, a outra recebe conflito e pula. Se o envio
 *    falha, a reserva é apagada (pode tentar no próximo ciclo); se o
 *    processo morre depois de enviar e antes de marcar SENT, a reserva
 *    fica e bloqueia o reenvio (lado seguro: não duplica). Reserva
 *    RESERVED com mais de 2h pode ser retomada (crash antes do envio).
 *
 * CONFIGURAÇÃO (sem migration): JSON na chave `marketing_fase6_config` de
 * salon_system_settings, ex.:
 *   {"janela_inicio":"08:00","janela_fim":"20:00",
 *    "reativacao_cooldown_dias":30,"teto_marketing_qtd":4,
 *    "teto_marketing_dias":30}
 * Campo ausente/inválido cai no padrão acima.
 *
 * TOLERÂNCIA A SQL NÃO APLICADO (sql_scripts/fase6_mensagens_cron.sql):
 * sem as tabelas novas, opt-out vive na chave `marketing_optouts` de
 * salon_system_settings (array JSON de telefones normalizados) e o
 * histórico/cooldown/teto são lidos dos logs diários legados
 * `marketing_disparos_YYYY-MM-DD` (que continuam sendo gravados). A única
 * garantia que só existe COM a migration é a reserva atômica
 * anti-concorrência; sem ela vale o anti-duplicação legado (check-then-send).
 */
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { normalizarTelefone, variantesMesmoNumero } from './mensagens';
import { somarDias } from './data-brt';

export interface ConfigFase6 {
  janelaInicio: string; // HH:MM BRT
  janelaFim: string; // HH:MM BRT (exclusivo)
  reativacaoCooldownDias: number;
  tetoMarketingQtd: number;
  tetoMarketingDias: number;
}

export const CONFIG_FASE6_PADRAO: ConfigFase6 = {
  janelaInicio: '08:00',
  janelaFim: '20:00',
  reativacaoCooldownDias: 30,
  tetoMarketingQtd: 4,
  tetoMarketingDias: 30,
};

const SETTING_CONFIG = 'marketing_fase6_config';
const SETTING_OPTOUTS = 'marketing_optouts';
export const TABELA_DISPAROS = 'salon_marketing_dispatches';
export const TABELA_OPTOUTS = 'salon_marketing_optouts';

/** Tipos que contam para o teto de marketing. */
export const TIPOS_MARKETING = ['reativacao', 'regra_personalizada', 'aniversario', 'feedback'] as const;

// ── Funções puras (testáveis em memória) ─────────────────────────────

function horaValida(h: unknown): h is string {
  return typeof h === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(h);
}

export function normalizarConfigFase6(bruto: unknown): ConfigFase6 {
  const p = (bruto && typeof bruto === 'object' ? bruto : {}) as Record<string, unknown>;
  const inteiro = (v: unknown, padrao: number, min: number, max: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= min && n <= max ? Math.floor(n) : padrao;
  };
  const cfg: ConfigFase6 = {
    janelaInicio: horaValida(p.janela_inicio) ? p.janela_inicio : CONFIG_FASE6_PADRAO.janelaInicio,
    janelaFim: horaValida(p.janela_fim) ? p.janela_fim : CONFIG_FASE6_PADRAO.janelaFim,
    reativacaoCooldownDias: inteiro(p.reativacao_cooldown_dias, CONFIG_FASE6_PADRAO.reativacaoCooldownDias, 1, 365),
    tetoMarketingQtd: inteiro(p.teto_marketing_qtd, CONFIG_FASE6_PADRAO.tetoMarketingQtd, 1, 100),
    tetoMarketingDias: inteiro(p.teto_marketing_dias, CONFIG_FASE6_PADRAO.tetoMarketingDias, 1, 365),
  };
  // Janela invertida/vazia é erro de configuração: volta ao padrão seguro
  // em vez de liberar madrugada ou travar tudo.
  if (cfg.janelaInicio >= cfg.janelaFim) {
    cfg.janelaInicio = CONFIG_FASE6_PADRAO.janelaInicio;
    cfg.janelaFim = CONFIG_FASE6_PADRAO.janelaFim;
  }
  return cfg;
}

/** true se HH:MM (BRT) está dentro da janela de envio [início, fim). */
export function dentroJanelaEnvio(horaHHMM: string, cfg: ConfigFase6 = CONFIG_FASE6_PADRAO): boolean {
  return horaValida(horaHHMM) && horaHHMM >= cfg.janelaInicio && horaHHMM < cfg.janelaFim;
}

/**
 * Aniversário do dia. DECISÃO 29/02: em ano não bissexto, quem nasceu em
 * 29/02 recebe em 28/02 (último dia de fevereiro — comemora dentro do mês
 * do nascimento, e nunca fica sem mensagem, que era o bug).
 */
export function ehAniversarioHoje(nascimentoISO: string | null | undefined, hojeISO: string): boolean {
  if (!nascimentoISO || !/^\d{4}-\d{2}-\d{2}/.test(nascimentoISO)) return false;
  const mesDiaNasc = nascimentoISO.slice(5, 10);
  const mesDiaHoje = hojeISO.slice(5, 10);
  if (mesDiaNasc === mesDiaHoje) return true;
  if (mesDiaNasc === '02-29' && mesDiaHoje === '02-28') {
    const ano = Number(hojeISO.slice(0, 4));
    const bissexto = (ano % 4 === 0 && ano % 100 !== 0) || ano % 400 === 0;
    return !bissexto;
  }
  return false;
}

/** Cooldown ativo se a última reativação foi há menos de `dias` dias. */
export function cooldownAtivo(ultimaDataISO: string | null | undefined, hojeISO: string, dias: number): boolean {
  if (!ultimaDataISO) return false;
  const diffMs = new Date(`${hojeISO}T12:00:00Z`).getTime() - new Date(`${ultimaDataISO.slice(0, 10)}T12:00:00Z`).getTime();
  const diffDias = Math.floor(diffMs / 86_400_000);
  return diffDias >= 0 && diffDias < dias;
}

export function tetoAtingido(contagemNoPeriodo: number, cfg: ConfigFase6 = CONFIG_FASE6_PADRAO): boolean {
  return contagemNoPeriodo >= cfg.tetoMarketingQtd;
}

const PALAVRAS_OPT_OUT = new Set([
  'parar', 'sair', 'stop', 'cancelar mensagens', 'parar mensagens',
  'nao quero receber', 'não quero receber', 'descadastrar', 'remover',
]);
const PALAVRAS_OPT_IN = new Set([
  'voltar', 'quero receber', 'receber mensagens', 'start', 'cadastrar',
]);

/**
 * Detecta pedido de opt-out/opt-in numa mensagem recebida. Só a mensagem
 * INTEIRA (aparada, sem pontuação final) conta — "quero parar de remarcar"
 * ou "sair mais cedo" numa conversa normal NÃO descadastra ninguém.
 */
export function detectarOptOut(texto: string | null | undefined): 'opt_out' | 'opt_in' | null {
  if (!texto) return null;
  const limpo = texto.trim().toLowerCase().replace(/[!.\s]+$/u, '');
  if (PALAVRAS_OPT_OUT.has(limpo)) return 'opt_out';
  if (PALAVRAS_OPT_IN.has(limpo)) return 'opt_in';
  return null;
}

/** Rodapé de saída nas mensagens de marketing (se o template já não tiver). */
export function comRodapeOptOut(mensagem: string): string {
  if (/\bPARAR\b/i.test(mensagem)) return mensagem;
  return `${mensagem}\n\nPara não receber mais mensagens, responda *PARAR*.`;
}

// ── Acesso a dados (tolerante à migration ausente) ───────────────────

function tabelaAusente(error: any): boolean {
  if (!error) return false;
  const msg = String(error.message ?? '');
  return (
    error.code === '42P01' || // undefined_table
    error.code === 'PGRST205' || // tabela fora do schema cache do PostgREST
    /does not exist|schema cache|Could not find the table/i.test(msg)
  );
}

export async function getConfigFase6(): Promise<ConfigFase6> {
  try {
    const supabase = await getSupabaseServiceClient();
    const { data } = await supabase
      .from('salon_system_settings')
      .select('value')
      .eq('key', SETTING_CONFIG)
      .maybeSingle();
    if (data?.value) return normalizarConfigFase6(JSON.parse(data.value));
  } catch (err) {
    console.error('[cron-mensagens] config fase6, usando padrão:', (err as Error).message);
  }
  return { ...CONFIG_FASE6_PADRAO };
}

export interface OptOuts {
  telefones: Set<string>; // normalizados (55+DDD+número), inclui variantes c/ e s/ 9º dígito
  clienteIds: Set<string>;
  fonte: 'tabela' | 'settings' | 'indisponivel';
}

export async function carregarOptOuts(): Promise<OptOuts> {
  const telefones = new Set<string>();
  const clienteIds = new Set<string>();
  const adicionar = (telefoneBruto: string | null | undefined, clienteId?: string | null) => {
    const norm = normalizarTelefone(telefoneBruto ?? '');
    if (norm) for (const v of variantesMesmoNumero(norm)) telefones.add(v);
    if (clienteId) clienteIds.add(clienteId);
  };
  try {
    const supabase = await getSupabaseServiceClient();
    const { data, error } = await supabase
      .from(TABELA_OPTOUTS)
      .select('phone, customer_id');
    if (!error) {
      for (const r of data ?? []) adicionar(r.phone, r.customer_id);
      return { telefones, clienteIds, fonte: 'tabela' };
    }
    if (!tabelaAusente(error)) throw error;

    // Sem a tabela: lista em salon_system_settings.
    const { data: row } = await supabase
      .from('salon_system_settings')
      .select('value')
      .eq('key', SETTING_OPTOUTS)
      .maybeSingle();
    if (row?.value) {
      const lista = JSON.parse(row.value);
      if (Array.isArray(lista)) for (const t of lista) adicionar(String(t));
    }
    return { telefones, clienteIds, fonte: 'settings' };
  } catch (err) {
    // Falha ao ler opt-out NÃO pode virar "ninguém pediu para sair" em
    // silêncio: quem chama decide (os crons bloqueiam marketing quando
    // fonte === 'indisponivel' — fail-closed para campanha).
    console.error('[cron-mensagens] erro ao carregar opt-outs:', (err as Error).message);
    return { telefones, clienteIds, fonte: 'indisponivel' };
  }
}

export function clienteOptOut(optOuts: OptOuts, clienteId: string | null | undefined, telefoneNormalizado: string): boolean {
  if (clienteId && optOuts.clienteIds.has(clienteId)) return true;
  if (!telefoneNormalizado) return false;
  return variantesMesmoNumero(telefoneNormalizado).some((v) => optOuts.telefones.has(v));
}

/** Registra opt-out (tabela se existir; senão settings). Retorna onde gravou. */
export async function registrarOptOut(params: {
  telefone: string; // qualquer formato; normaliza aqui
  clienteId?: string | null;
  origem: string;
}): Promise<{ ok: boolean; fonte: 'tabela' | 'settings' | 'erro'; telefone: string }> {
  const telefone = normalizarTelefone(params.telefone);
  if (!telefone) return { ok: false, fonte: 'erro', telefone: '' };
  try {
    const supabase = await getSupabaseServiceClient();
    const { error } = await supabase.from(TABELA_OPTOUTS).upsert(
      { phone: telefone, customer_id: params.clienteId ?? null, origem: params.origem },
      { onConflict: 'phone' },
    );
    if (!error) return { ok: true, fonte: 'tabela', telefone };
    if (!tabelaAusente(error)) throw error;

    const atuais = await carregarOptOuts();
    const lista = new Set<string>([...atuais.telefones].map((t) => t));
    // Guarda só a forma normalizada recebida (variantes são derivadas na leitura).
    lista.add(telefone);
    const { error: errSettings } = await supabase.from('salon_system_settings').upsert(
      { key: SETTING_OPTOUTS, value: JSON.stringify([...lista]), updated_at: new Date().toISOString() },
      { onConflict: 'key' },
    );
    if (errSettings) throw errSettings;
    return { ok: true, fonte: 'settings', telefone };
  } catch (err) {
    console.error('[cron-mensagens] erro ao registrar opt-out:', (err as Error).message);
    return { ok: false, fonte: 'erro', telefone };
  }
}

/** Remove opt-out (cliente respondeu VOLTAR). */
export async function removerOptOut(telefoneBruto: string): Promise<{ ok: boolean }> {
  const telefone = normalizarTelefone(telefoneBruto);
  if (!telefone) return { ok: false };
  try {
    const supabase = await getSupabaseServiceClient();
    const variantes = variantesMesmoNumero(telefone);
    const { error } = await supabase.from(TABELA_OPTOUTS).delete().in('phone', variantes);
    if (!error) return { ok: true };
    if (!tabelaAusente(error)) throw error;

    const { data: row } = await supabase
      .from('salon_system_settings')
      .select('value')
      .eq('key', SETTING_OPTOUTS)
      .maybeSingle();
    const lista: string[] = row?.value ? JSON.parse(row.value) : [];
    const restantes = lista.filter((t) => !variantes.includes(normalizarTelefone(t)));
    const { error: errSettings } = await supabase.from('salon_system_settings').upsert(
      { key: SETTING_OPTOUTS, value: JSON.stringify(restantes), updated_at: new Date().toISOString() },
      { onConflict: 'key' },
    );
    if (errSettings) throw errSettings;
    return { ok: true };
  } catch (err) {
    console.error('[cron-mensagens] erro ao remover opt-out:', (err as Error).message);
    return { ok: false };
  }
}

export interface HistoricoMarketing {
  /** false = tabela de disparos ainda não existe (histórico veio do legado). */
  tabelaDisponivel: boolean;
  /** chave_unica já reservada/enviada (anti-duplicação e preview). */
  chaves: Set<string>;
  /** clienteId -> data ISO da última reativação ENVIADA. */
  ultimaReativacaoPorCliente: Map<string, string>;
  /** clienteId -> nº de mensagens de marketing enviadas no período. */
  contagemMarketingPorCliente: Map<string, number>;
}

/**
 * Histórico de disparos desde `desdeISO` (cobre cooldown e teto).
 * Com a tabela: fonte única. Sem ela: logs diários legados
 * marketing_disparos_YYYY-MM-DD (chaves reativacao:<cliente>,
 * feedback:<cliente>, aniversario:<cliente>, mkt_rule:<regra>:<cliente>).
 */
export async function carregarHistoricoMarketing(desdeISO: string): Promise<HistoricoMarketing> {
  const historico: HistoricoMarketing = {
    tabelaDisponivel: false,
    chaves: new Set(),
    ultimaReativacaoPorCliente: new Map(),
    contagemMarketingPorCliente: new Map(),
  };
  const contar = (clienteId: string | null | undefined) => {
    if (!clienteId) return;
    historico.contagemMarketingPorCliente.set(
      clienteId,
      (historico.contagemMarketingPorCliente.get(clienteId) ?? 0) + 1,
    );
  };
  const marcarReativacao = (clienteId: string | null | undefined, dataISO: string) => {
    if (!clienteId) return;
    const atual = historico.ultimaReativacaoPorCliente.get(clienteId);
    if (!atual || dataISO > atual) historico.ultimaReativacaoPorCliente.set(clienteId, dataISO);
  };

  try {
    const supabase = await getSupabaseServiceClient();
    const { data, error } = await supabase
      .from(TABELA_DISPAROS)
      .select('chave_unica, tipo, customer_id, status, sent_at, created_at')
      .gte('created_at', `${desdeISO}T00:00:00-03:00`);
    if (!error) {
      historico.tabelaDisponivel = true;
      for (const r of data ?? []) {
        historico.chaves.add(r.chave_unica);
        if (r.status !== 'SENT') continue;
        const dataISO = String(r.sent_at ?? r.created_at ?? '').slice(0, 10);
        if ((TIPOS_MARKETING as readonly string[]).includes(r.tipo)) contar(r.customer_id);
        if (r.tipo === 'reativacao') marcarReativacao(r.customer_id, dataISO);
      }
      return historico;
    }
    if (!tabelaAusente(error)) throw error;

    const { data: rows } = await supabase
      .from('salon_system_settings')
      .select('key, value')
      .gte('key', `marketing_disparos_${desdeISO}`)
      .lte('key', 'marketing_disparos_9999-99-99');
    for (const row of rows ?? []) {
      const dataISO = row.key.slice('marketing_disparos_'.length);
      let chaves: unknown;
      try { chaves = JSON.parse(row.value); } catch { continue; }
      if (!Array.isArray(chaves)) continue;
      for (const chave of chaves) {
        if (typeof chave !== 'string') continue;
        const [prefixo, seg2, seg3] = chave.split(':');
        if (prefixo === 'reativacao') { contar(seg2); marcarReativacao(seg2, dataISO); }
        else if (prefixo === 'feedback' || prefixo === 'aniversario') contar(seg2);
        else if (prefixo === 'mkt_rule') contar(seg3);
      }
    }
    return historico;
  } catch (err) {
    console.error('[cron-mensagens] erro ao carregar histórico:', (err as Error).message);
    return historico;
  }
}

export type ResultadoReserva = 'reservado' | 'duplicado' | 'sem_tabela';

/**
 * Reserva a chave ANTES de enviar (INSERT com UNIQUE). 'duplicado' =
 * outra execução já reservou/enviou: NÃO enviar. 'sem_tabela' = migration
 * não aplicada: segue o fluxo legado (check em disparosHoje + registrar
 * depois), sem garantia anti-concorrência.
 */
export async function reservarDisparo(params: {
  chaveUnica: string;
  tipo: string;
  clienteId?: string | null;
  telefone?: string;
}): Promise<ResultadoReserva> {
  try {
    const supabase = await getSupabaseServiceClient();
    const { error } = await supabase.from(TABELA_DISPAROS).insert({
      chave_unica: params.chaveUnica,
      tipo: params.tipo,
      customer_id: params.clienteId ?? null,
      phone: params.telefone ?? null,
      status: 'RESERVED',
    });
    if (!error) return 'reservado';
    if (tabelaAusente(error)) return 'sem_tabela';
    if (error.code !== '23505') throw error; // unique_violation = duplicado

    // Reserva velha (crash antes do envio) pode ser retomada: update
    // condicional pelo reserved_at antigo — só um retomador vence.
    const corte = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const { data: existente } = await supabase
      .from(TABELA_DISPAROS)
      .select('status, reserved_at')
      .eq('chave_unica', params.chaveUnica)
      .maybeSingle();
    if (existente?.status === 'RESERVED' && existente.reserved_at && existente.reserved_at < corte) {
      const { data: retomada } = await supabase
        .from(TABELA_DISPAROS)
        .update({ reserved_at: new Date().toISOString(), phone: params.telefone ?? null })
        .eq('chave_unica', params.chaveUnica)
        .eq('status', 'RESERVED')
        .eq('reserved_at', existente.reserved_at)
        .select('chave_unica');
      if (retomada && retomada.length > 0) return 'reservado';
    }
    return 'duplicado';
  } catch (err) {
    // Erro inesperado ao reservar: NÃO enviar sem reserva quando a tabela
    // existe (duplicar é pior que atrasar um ciclo).
    console.error('[cron-mensagens] erro ao reservar disparo:', (err as Error).message);
    return 'duplicado';
  }
}

/**
 * Fecha a reserva: sucesso marca SENT; falha APAGA a reserva para o
 * próximo ciclo poder tentar de novo (a chave de reativação inclui a
 * data, feedback é por agendamento — sem apagar, falha transitória
 * bloquearia para sempre).
 */
export async function concluirDisparo(chaveUnica: string, enviado: boolean): Promise<void> {
  try {
    const supabase = await getSupabaseServiceClient();
    if (enviado) {
      await supabase
        .from(TABELA_DISPAROS)
        .update({ status: 'SENT', sent_at: new Date().toISOString() })
        .eq('chave_unica', chaveUnica);
    } else {
      await supabase
        .from(TABELA_DISPAROS)
        .delete()
        .eq('chave_unica', chaveUnica)
        .eq('status', 'RESERVED');
    }
  } catch (err) {
    console.error('[cron-mensagens] erro ao concluir disparo:', (err as Error).message);
  }
}

/** Data inicial (ISO) que cobre cooldown + teto, para o histórico. */
export function desdeHistorico(hojeISO: string, cfg: ConfigFase6): string {
  return somarDias(hojeISO, -Math.max(cfg.reativacaoCooldownDias, cfg.tetoMarketingDias));
}
