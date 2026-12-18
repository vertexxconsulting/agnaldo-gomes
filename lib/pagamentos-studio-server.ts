/**
 * Pagamentos do Studio (Mercado Pago PIX) — SERVER-ONLY.
 *
 * Toda chamada à API do Mercado Pago com Bearer token acontece aqui, no
 * servidor. O módulo dual `lib/pagamentos-studio.ts` delega para cá no
 * servidor (agendamento público, webhook) e chama as rotas internas
 * `/api/admin/studio/pix` no navegador (tela de noivas) — o token nunca
 * é entregue ao cliente.
 */

import type { ConfiguracaoMP, PixMPResult } from './pagamentos-studio';

function assertServer(): void {
  if (typeof window !== 'undefined') {
    throw new Error('pagamentos-studio-server só pode rodar no servidor');
  }
}

/** Cache curto da config resolvida (env/tabela) — só existe no servidor. */
let mpConfigCache: ConfiguracaoMP | null = null;
let mpConfigUpdatedAt = 0;
const MP_CONFIG_TTL_MS = 30_000;

export function invalidateMPConfigCacheServer(): void {
  mpConfigCache = null;
  mpConfigUpdatedAt = 0;
}

export async function getMPConfigServer(): Promise<ConfiguracaoMP> {
  assertServer();
  if (mpConfigCache && Date.now() - mpConfigUpdatedAt < MP_CONFIG_TTL_MS) {
    return mpConfigCache;
  }
  try {
    const { getPaymentSettingsServer } = await import('./payment-settings-server');
    const settings = await getPaymentSettingsServer('mercado_pago');
    const cfg: ConfiguracaoMP = {
      accessToken: settings.access_token ?? '',
      ativo: settings.enabled && Boolean(settings.access_token),
    };
    mpConfigCache = cfg;
    mpConfigUpdatedAt = Date.now();
    return cfg;
  } catch (err) {
    console.error(
      '[pagamentos-studio-server] Falha ao resolver config do MP:',
      err instanceof Error ? err.message : err,
    );
    const envToken = process.env.MP_ACCESS_TOKEN?.trim() ?? '';
    return { accessToken: envToken, ativo: envToken.length > 0 };
  }
}

export async function saveMPConfigServer(cfg: ConfiguracaoMP): Promise<void> {
  assertServer();
  const { savePaymentSettingsServer } = await import('./payment-settings-server');
  await savePaymentSettingsServer('mercado_pago', {
    // Vazio = manter o token salvo (semântica de mergeField); para limpar
    // de propósito, o caminho é o PUT admin com access_token: null.
    access_token: cfg.accessToken ? cfg.accessToken : undefined,
    enabled: cfg.ativo,
  });
  invalidateMPConfigCacheServer();
}

export async function isMPAtivoServer(): Promise<boolean> {
  const cfg = await getMPConfigServer();
  return cfg.ativo;
}

function idempotencyKey(): string {
  const uuid =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `studio-pix-${uuid}`;
}

export interface CriarPixOptions {
  payerEmail?: string;
  idempotencyKey?: string;
}

/**
 * Cria cobrança PIX real no Mercado Pago. Lança erro se o MP não estiver
 * configurado/ativo — quem chama decide o fallback (ex.: agendamento gera
 * PIX padrão; tela de noivas mantém o código de demonstração).
 */
export async function criarPixMercadoPagoServer(
  valor: number,
  descricao: string,
  options: CriarPixOptions = {},
): Promise<PixMPResult> {
  assertServer();
  if (!Number.isFinite(valor) || valor <= 0) {
    throw new Error('Valor do PIX inválido');
  }
  const cfg = await getMPConfigServer();
  if (!cfg.ativo || !cfg.accessToken) {
    throw new Error('Mercado Pago não configurado');
  }

  const res = await fetch('https://api.mercadopago.com/v1/payments', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.accessToken}`,
      'Content-Type': 'application/json',
      'X-Idempotency-Key': options.idempotencyKey || idempotencyKey(),
    },
    body: JSON.stringify({
      transaction_amount: Number(valor.toFixed(2)),
      description: String(descricao || 'Pagamento Studio').slice(0, 124),
      payment_method_id: 'pix',
      payer: { email: options.payerEmail || 'agendamento@agnaldogomes.com.br' },
    }),
    cache: 'no-store',
  });

  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { message?: string } | null;
    throw new Error(
      `Mercado Pago (${res.status})${data?.message ? `: ${String(data.message).slice(0, 200)}` : ''}`,
    );
  }

  const data = await res.json();
  const transactionData = data.point_of_interaction?.transaction_data;
  const copiaECola = transactionData?.qr_code ?? '';
  if (!copiaECola) {
    throw new Error('Resposta do Mercado Pago sem QR Code PIX');
  }

  return {
    qrcode_base64: transactionData?.qr_code_base64 ?? '',
    copia_e_cola: copiaECola,
    transaction_id: String(data.id ?? ''),
    real: true,
  };
}

/** Consulta status de um pagamento no MP. `unknown` em qualquer falha. */
export async function consultarPagamentoMPServer(
  paymentId: string,
): Promise<{ status: string }> {
  assertServer();
  const id = String(paymentId || '').trim();
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return { status: 'unknown' };

  const cfg = await getMPConfigServer();
  if (!cfg.ativo || !cfg.accessToken) return { status: 'unknown' };

  const res = await fetch(
    `https://api.mercadopago.com/v1/payments/${encodeURIComponent(id)}`,
    {
      headers: { Authorization: `Bearer ${cfg.accessToken}` },
      cache: 'no-store',
    },
  ).catch(() => null);
  if (!res?.ok) return { status: 'unknown' };
  const data = await res.json().catch(() => null);
  return { status: String(data?.status ?? 'unknown') };
}
