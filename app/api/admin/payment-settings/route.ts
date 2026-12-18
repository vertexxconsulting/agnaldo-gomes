import { NextResponse } from 'next/server';
import { requireAdminAuth } from '@/lib/api-auth';
import { rateLimit } from '@/lib/rate-limit';
import {
  getPaymentSettingsStatusServer,
  savePaymentSettingsServer,
} from '@/lib/payment-settings-server';
import type {
  PaymentProvider,
  SavePaymentSettingsInput,
} from '@/lib/payment-settings';

/**
 * Credenciais de pagamento — somente admin, somente status mascarado.
 *
 * GET  ?provider=mercado_pago|stripe -> { status }
 * GET  (sem provider)                -> { providers: { mercado_pago, stripe } }
 * PUT  { provider, access_token?, publishable_key?, secret_key?,
 *        enabled?, environment? }    -> { ok, msg, status }
 *
 * Segredo nunca volta na resposta: status traz configurado/fonte/last4 e,
 * no Stripe, a publishable key (pública). Campo de segredo vazio/ausente
 * no PUT mantém o valor salvo; `null` explícito limpa.
 */

const PROVIDERS: PaymentProvider[] = ['mercado_pago', 'stripe'];
const MAX_CREDENTIAL_LENGTH = 512;

function parseProvider(value: unknown): PaymentProvider | null {
  return PROVIDERS.includes(value as PaymentProvider)
    ? (value as PaymentProvider)
    : null;
}

function validateCredential(
  provider: PaymentProvider,
  field: 'access_token' | 'publishable_key' | 'secret_key',
  value: unknown,
): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return `Campo ${field} inválido.`;
  const trimmed = value.trim();
  if (!trimmed) return null; // vazio = manter o salvo
  if (trimmed.length > MAX_CREDENTIAL_LENGTH) return `Campo ${field} muito longo.`;
  if (/\s/.test(trimmed)) return `Campo ${field} não pode conter espaços.`;
  if (provider === 'stripe' && field === 'publishable_key' && !/^pk_(test|live)_/.test(trimmed)) {
    return 'A Publishable Key deve começar com pk_test_ ou pk_live_.';
  }
  if (provider === 'stripe' && field === 'secret_key' && !/^(sk|rk)_(test|live)_/.test(trimmed)) {
    return 'A Secret Key deve começar com sk_test_, sk_live_, rk_test_ ou rk_live_.';
  }
  if (provider === 'mercado_pago' && field === 'access_token' && trimmed.length < 20) {
    return 'Access Token do Mercado Pago parece incompleto.';
  }
  return null;
}

export async function GET(req: Request) {
  const auth = await requireAdminAuth();
  if (auth.error) return auth.error;

  const providerParam = new URL(req.url).searchParams.get('provider');
  if (providerParam) {
    const provider = parseProvider(providerParam);
    if (!provider) {
      return NextResponse.json({ error: 'Provider inválido' }, { status: 400 });
    }
    const status = await getPaymentSettingsStatusServer(provider);
    return NextResponse.json({ status }, { headers: { 'Cache-Control': 'no-store' } });
  }

  const [mercadoPago, stripe] = await Promise.all([
    getPaymentSettingsStatusServer('mercado_pago'),
    getPaymentSettingsStatusServer('stripe'),
  ]);
  return NextResponse.json(
    { providers: { mercado_pago: mercadoPago, stripe } },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}

export async function PUT(req: Request) {
  const auth = await requireAdminAuth();
  if (auth.error) return auth.error;

  const rl = rateLimit(auth.user?.id ?? 'admin', {
    maxRequests: 20,
    windowMs: 60_000,
    keyPrefix: 'payment-settings-put',
  });
  if (!rl.allowed) {
    return NextResponse.json(
      { ok: false, error: 'Muitas requisições. Tente novamente em um minuto.' },
      { status: 429 },
    );
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ ok: false, error: 'Body inválido' }, { status: 400 });
  }

  const provider = parseProvider(body.provider);
  if (!provider) {
    return NextResponse.json({ ok: false, error: 'Provider inválido' }, { status: 400 });
  }

  for (const field of ['access_token', 'publishable_key', 'secret_key'] as const) {
    const error = validateCredential(provider, field, body[field]);
    if (error) return NextResponse.json({ ok: false, error }, { status: 400 });
  }
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
    return NextResponse.json({ ok: false, error: 'Campo enabled inválido.' }, { status: 400 });
  }
  if (
    body.environment !== undefined &&
    body.environment !== 'production' &&
    body.environment !== 'test'
  ) {
    return NextResponse.json({ ok: false, error: 'Campo environment inválido.' }, { status: 400 });
  }

  const input: SavePaymentSettingsInput = {
    access_token: body.access_token as string | null | undefined,
    publishable_key: body.publishable_key as string | null | undefined,
    secret_key: body.secret_key as string | null | undefined,
    enabled: body.enabled as boolean | undefined,
    environment: body.environment as 'production' | 'test' | undefined,
  };

  try {
    const status = await savePaymentSettingsServer(provider, input);
    // Se o token do MP mudou, o cache server-side de 30s precisa cair.
    if (provider === 'mercado_pago') {
      const { invalidateMPConfigCacheServer } = await import(
        '@/lib/pagamentos-studio-server'
      );
      invalidateMPConfigCacheServer();
    }
    return NextResponse.json(
      {
        ok: true,
        msg: input.enabled
          ? 'Credenciais salvas e pagamentos ativados.'
          : 'Credenciais salvas. Ative o switch para começar a receber pagamentos.',
        status,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (err) {
    console.error(
      '[payment-settings] Falha ao salvar:',
      err instanceof Error ? err.message : err,
    );
    return NextResponse.json(
      { ok: false, error: 'Não foi possível salvar as credenciais.' },
      { status: 500 },
    );
  }
}
