import { createHash, timingSafeEqual } from 'node:crypto';
import { requireAdminAuth } from '@/lib/api-auth';

/**
 * Autorização para endpoints de cron/manual (fail-closed):
 * 1. Vercel Cron envia `Authorization: Bearer $CRON_SECRET`
 *    (comparação em tempo constante sobre os hashes SHA-256).
 * 2. Sessão admin logada (requireAdminAuth: studio/academy/loja_admin ou ADMIN).
 *
 * Se CRON_SECRET não estiver configurada no ambiente, NENHUM bearer é aceito:
 * só sessão admin passa. Ou seja, sem CRON_SECRET na Vercel o cron agendado
 * recebe 401 — comportamento intencional (fail-closed), nunca liberar geral.
 */
export type OrigemAutorizacaoCron = 'cron' | 'admin';

function segredoConfere(recebido: string, esperado: string): boolean {
  // Hashes SHA-256 têm sempre o mesmo tamanho, então timingSafeEqual nunca
  // lança por buffers de tamanhos diferentes e não vaza o comprimento.
  const hashRecebido = createHash('sha256').update(recebido).digest();
  const hashEsperado = createHash('sha256').update(esperado).digest();
  return timingSafeEqual(hashRecebido, hashEsperado);
}

/**
 * Retorna a origem da autorização ('cron' | 'admin') ou null se não autorizado.
 * Use quando a rota precisa tratar a resposta de forma diferente para o cron
 * (ex.: não devolver dados sensíveis no corpo para o chamador cron).
 */
export async function autorizacaoCron(req: Request): Promise<OrigemAutorizacaoCron | null> {
  const secret = process.env.CRON_SECRET;
  if (secret) {
    const authorization = req.headers.get('authorization') ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    const token = match?.[1]?.trim();
    if (token && segredoConfere(token, secret)) {
      return 'cron';
    }
  }

  try {
    const { error } = await requireAdminAuth();
    if (!error) return 'admin';
  } catch {
    // Fail-closed: qualquer falha na verificação de sessão nega o acesso.
  }

  return null;
}

/**
 * Headers para propagar a autorização quando uma rota de cron chama outra
 * rota de cron no mesmo servidor (ex.: dispatcher -> aniversarios/agenda).
 * Sem isso, a subchamada server-side chega sem Bearer e sem cookie de
 * sessão e recebe 401 no modo fail-closed. Só usar em fetch para a
 * própria origem (url.origin da requisição).
 */
export function headersPropagacaoCron(req: Request): Record<string, string> {
  const headers: Record<string, string> = {};
  const authorization = req.headers.get('authorization');
  if (authorization) headers.authorization = authorization;
  const cookie = req.headers.get('cookie');
  if (cookie) headers.cookie = cookie;
  return headers;
}

export async function autorizadoCron(req: Request): Promise<boolean> {
  return (await autorizacaoCron(req)) !== null;
}

/** Data de hoje em BRT (UTC-3) como ISO YYYY-MM-DD */
export function hojeBRT(): string {
  const agora = new Date(Date.now() - 3 * 60 * 60 * 1000);
  return agora.toISOString().slice(0, 10);
}

export function somarDias(iso: string, dias: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
}
