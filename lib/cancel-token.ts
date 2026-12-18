import { createHmac, timingSafeEqual } from 'crypto';

/**
 * Token assinado de cancelamento público de agendamento (auditoria fase 3).
 *
 * Problema que resolve: antes, quem tivesse o UUID do agendamento cancelava
 * pela rota pública sem provar nada (UUID vazado em link/print = cancelamento
 * por terceiro, e a resposta ainda devolvia nome do cliente na whatsappUrl).
 * Agora o link do cliente carrega um token HMAC que só o servidor gera:
 *
 *   token = base64url(payloadJson) + '.' + base64url(HMAC-SHA256(payload))
 *   payload = { agendamentoId, exp }   // exp em segundos (epoch)
 *
 * SEGREDO — env obrigatória: CANCEL_TOKEN_SECRET (só servidor, nunca
 * NEXT_PUBLIC_). Gerar com: `openssl rand -hex 32`. Cadastrar na Vercel
 * (Production + Preview) ANTES do deploy desta fase. Sem a env (ou curta
 * demais), a geração retorna null e a rota pública de cancelamento responde
 * 503 genérico (fail-closed): ninguém cancela sem token válido. O caminho
 * do cliente LOGADO (sessão + dono do agendamento) não usa este segredo e
 * continua funcionando sem a env.
 *
 * EXPIRAÇÃO: exp = min(horário do atendimento, agora + 30 dias). Depois do
 * horário o cancelamento online nem faz sentido (a rota também exige
 * agendamento futuro), e o teto de 30 dias limita a janela de um link
 * vazado para agendamentos muito distantes — nesse caso um link novo deve
 * ser gerado no lembrete/confirmação mais perto da data.
 *
 * TRANSIÇÃO (decisão fail-closed, sem janela de aceite): links antigos sem
 * token PARAM de funcionar no deploy. Hoje nenhum gerador envia link de
 * cancelamento ao cliente (lembretes/confirmação não incluem link; a única
 * chamada era o /perfil, que é demo/mock), então o impacto prático é zero;
 * se algum cliente tiver link antigo, a orientação é falar com a recepção.
 *
 * QUEM GERA LINK PARA O CLIENTE: use buildCancelamentoClienteUrl() no
 * servidor (ex.: cron de lembrete, confirmação de agendamento). Nunca gere
 * no client: o segredo não pode ir para o navegador.
 */

const SECRET_MIN_LENGTH = 32;
const MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function getSecret(): string | null {
  const secret = process.env.CANCEL_TOKEN_SECRET;
  if (!secret || secret.length < SECRET_MIN_LENGTH) return null;
  return secret;
}

/** true se o cancelamento público por token está configurado (env presente). */
export function cancelTokenConfigurado(): boolean {
  return getSecret() !== null;
}

function base64url(buf: Buffer): string {
  return buf.toString('base64url');
}

function assinar(payloadB64: string, secret: string): string {
  return base64url(createHmac('sha256', secret).update(payloadB64).digest());
}

/**
 * Instante do atendimento a partir de date ('YYYY-MM-DD') + start_time
 * ('HH:MM' ou 'HH:MM:SS'), interpretado em America/Sao_Paulo (UTC-3 fixo,
 * sem horário de verão desde 2019). Retorna null se não parsear.
 */
export function instanteAgendamento(date: string, startTime: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? '')) return null;
  const hora = /^(\d{2}):(\d{2})(?::(\d{2}))?/.exec(startTime ?? '');
  if (!hora) return null;
  const d = new Date(`${date}T${hora[1]}:${hora[2]}:${hora[3] ?? '00'}-03:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Gera o token de cancelamento de um agendamento.
 * `atendimentoEm`: instante do atendimento (ver instanteAgendamento).
 * Retorna null sem CANCEL_TOKEN_SECRET configurada (fail-closed).
 */
export function createCancelToken(
  agendamentoId: string,
  atendimentoEm: Date,
  agora: Date = new Date()
): string | null {
  const secret = getSecret();
  if (!secret || !agendamentoId) return null;
  const expMs = Math.min(atendimentoEm.getTime(), agora.getTime() + MAX_TTL_MS);
  const payload = { agendamentoId, exp: Math.floor(expMs / 1000) };
  const payloadB64 = base64url(Buffer.from(JSON.stringify(payload), 'utf8'));
  return `${payloadB64}.${assinar(payloadB64, secret)}`;
}

/**
 * URL pública de cancelamento para enviar ao cliente (WhatsApp/lembrete).
 * Retorna null sem a env — quem chama deve omitir o link nesse caso
 * (nunca enviar link sem token).
 */
export function buildCancelamentoClienteUrl(
  agendamentoId: string,
  date: string,
  startTime: string
): string | null {
  const atendimentoEm = instanteAgendamento(date, startTime);
  if (!atendimentoEm) return null;
  const token = createCancelToken(agendamentoId, atendimentoEm);
  if (!token) return null;
  const baseUrl = process.env.NEXT_PUBLIC_SITE_URL || 'https://agnaldogomes.vercel.app';
  return `${baseUrl}/cancelar-agendamento?id=${encodeURIComponent(agendamentoId)}&token=${encodeURIComponent(token)}`;
}

export type CancelTokenResult =
  | { ok: true }
  | { ok: false; motivo: 'sem_segredo' | 'formato' | 'assinatura' | 'agendamento' | 'expirado' };

/**
 * Verifica assinatura (timingSafeEqual), vínculo com o agendamento e
 * expiração. O motivo é só para log interno — a rota responde genérico.
 */
export function verifyCancelToken(
  token: unknown,
  agendamentoId: string,
  agora: Date = new Date()
): CancelTokenResult {
  const secret = getSecret();
  if (!secret) return { ok: false, motivo: 'sem_segredo' };
  if (typeof token !== 'string' || !token) return { ok: false, motivo: 'formato' };

  const partes = token.split('.');
  if (partes.length !== 2 || !partes[0] || !partes[1]) return { ok: false, motivo: 'formato' };
  const [payloadB64, assinatura] = partes;

  const esperada = Buffer.from(assinar(payloadB64, secret), 'utf8');
  const recebida = Buffer.from(assinatura, 'utf8');
  if (esperada.length !== recebida.length || !timingSafeEqual(esperada, recebida)) {
    return { ok: false, motivo: 'assinatura' };
  }

  let payload: { agendamentoId?: unknown; exp?: unknown };
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, motivo: 'formato' };
  }
  if (payload.agendamentoId !== agendamentoId) return { ok: false, motivo: 'agendamento' };
  if (typeof payload.exp !== 'number' || payload.exp * 1000 <= agora.getTime()) {
    return { ok: false, motivo: 'expirado' };
  }
  return { ok: true };
}
