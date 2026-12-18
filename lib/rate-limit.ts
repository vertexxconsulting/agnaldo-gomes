/**
 * Rate limiter em memória para APIs públicas/sensíveis (anti-abuso fase 3).
 *
 * LIMITAÇÃO CONHECIDA: em serverless (Vercel) cada instância tem sua própria
 * memória, então o limite efetivo é por instância — ele freia abuso simples e
 * enumeração, mas não é uma barreira forte distribuída. Recomendação ao
 * Anderson: migrar para Upstash Redis / Vercel KV quando quiser limite real
 * compartilhado (pendência documentada, sem provedor novo nesta fase).
 */

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

const store = new Map<string, RateLimitEntry>();
const MAX_ENTRIES = 10_000;

export interface RateLimitConfig {
  maxRequests: number;
  windowMs: number;
  keyPrefix?: string;
}

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAt: number;
  retryAfterMs?: number;
}

export function rateLimit(
  identifier: string,
  config: RateLimitConfig
): RateLimitResult {
  const key = `${config.keyPrefix ?? 'rl'}:${identifier}`;
  const now = Date.now();
  const entry = store.get(key);

  if (!entry || now > entry.resetAt) {
    if (store.size >= MAX_ENTRIES) {
      for (const [k, e] of store.entries()) {
        if (now > e.resetAt) store.delete(k);
      }
      if (store.size >= MAX_ENTRIES) store.clear();
    }
    store.set(key, { count: 1, resetAt: now + config.windowMs });
    return {
      allowed: true,
      limit: config.maxRequests,
      remaining: config.maxRequests - 1,
      resetAt: now + config.windowMs,
    };
  }

  if (entry.count >= config.maxRequests) {
    return {
      allowed: false,
      limit: config.maxRequests,
      remaining: 0,
      resetAt: entry.resetAt,
      retryAfterMs: entry.resetAt - now,
    };
  }

  entry.count++;
  return {
    allowed: true,
    limit: config.maxRequests,
    remaining: config.maxRequests - entry.count,
    resetAt: entry.resetAt,
  };
}

export function getRateLimitHeaders(result: RateLimitResult): Record<string, string> {
  return {
    'X-RateLimit-Limit': String(result.limit),
    'X-RateLimit-Remaining': String(result.remaining),
    'X-RateLimit-Reset': String(Math.ceil(result.resetAt / 1000)),
    ...(result.retryAfterMs
      ? { 'Retry-After': String(Math.max(1, Math.ceil(result.retryAfterMs / 1000))) }
      : {}),
  };
}

/**
 * IP do cliente atrás do proxy da Vercel. `x-forwarded-for` pode trazer lista
 * "cliente, proxy1, proxy2" — o primeiro é o cliente. Sem header, usa um
 * balde único 'unknown' (limite compartilhado, fail-safe para abuso).
 */
export function getClientIp(req: Request): string {
  const forwarded = req.headers.get('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  return req.headers.get('x-real-ip')?.trim() || 'unknown';
}

/**
 * Aplica vários limites de uma vez (ex.: por IP e por IP+telefone).
 * Retorna o primeiro resultado que bloquear, ou o último se todos passarem.
 */
export function rateLimitAll(
  checks: Array<{ identifier: string; config: RateLimitConfig }>
): RateLimitResult {
  let last: RateLimitResult | null = null;
  for (const check of checks) {
    last = rateLimit(check.identifier, check.config);
    if (!last.allowed) return last;
  }
  return last as RateLimitResult;
}

// Cleanup periódico para não vazar memória em processo longo
const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of store.entries()) {
    if (now > entry.resetAt) store.delete(key);
  }
}, 60_000);
if (typeof cleanupTimer === 'object' && 'unref' in cleanupTimer) {
  (cleanupTimer as { unref: () => void }).unref();
}
