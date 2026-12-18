/**
 * Credenciais de pagamento — SERVER-ONLY.
 *
 * Fonte da verdade, nesta ordem:
 * 1. Variáveis de ambiente do servidor:
 *    - Mercado Pago: MP_ACCESS_TOKEN
 *    - Stripe: STRIPE_SECRET_KEY (secreta) + STRIPE_PUBLIC_KEY (publishable)
 * 2. Tabela `public.payment_settings`, lida/gravada SOMENTE via service
 *    role (`getSupabaseServiceClient`), nunca com anon/cookies e nunca
 *    a partir do navegador.
 *
 * Este módulo é importado dinamicamente pelos módulos duais
 * (`payment-settings.ts`, `pagamentos-studio.ts`) apenas no ramo servidor
 * e diretamente pelas rotas admin/studio. Por isso ele não importa
 * `next/headers` nem o client service role estaticamente: o grafo estático
 * fica limpo para o bundler e, se algum caminho o executar no browser, a
 * guarda abaixo aborta antes de qualquer leitura de env/tabela. Valores de
 * env não-públicas também não são embutidos no bundle do cliente.
 *
 * NUNCA devolva o retorno de `getPaymentSettingsServer` numa resposta HTTP:
 * para rotas client-facing use `getPaymentSettingsStatusServer` (mascarado).
 */

import type {
  CredentialSource,
  PaymentProvider,
  PaymentSettings,
  PaymentSettingsStatus,
  SavePaymentSettingsInput,
} from './payment-settings';

function assertServer(): void {
  if (typeof window !== 'undefined') {
    throw new Error('payment-settings-server só pode rodar no servidor');
  }
}

interface PaymentSettingsRow {
  id: string;
  provider: PaymentProvider;
  environment: 'production' | 'test' | null;
  access_token: string | null;
  publishable_key: string | null;
  secret_key: string | null;
  enabled: boolean | null;
  updated_at: string | null;
}

interface ResolvedCredential {
  value: string | null;
  source: CredentialSource;
}

interface ResolvedSettings {
  provider: PaymentProvider;
  environment: 'production' | 'test';
  accessToken: ResolvedCredential;
  publishableKey: ResolvedCredential;
  secretKey: ResolvedCredential;
  configured: boolean;
  /** Efetivo: configurado e (segredo veio de env ou switch da tabela on). */
  enabled: boolean;
  row: PaymentSettingsRow | null;
}

function envValue(name: string): string | null {
  const value = process.env[name]?.trim();
  return value ? value : null;
}

function resolveField(env: string | null, table: string | null | undefined): ResolvedCredential {
  if (env) return { value: env, source: 'env' };
  const trimmed = table?.trim();
  if (trimmed) return { value: trimmed, source: 'tabela' };
  return { value: null, source: null };
}

function inferEnvironment(
  provider: PaymentProvider,
  row: PaymentSettingsRow | null,
  secret: string | null,
): 'production' | 'test' {
  if (secret) {
    if (provider === 'mercado_pago' && secret.startsWith('TEST-')) return 'test';
    if (provider === 'stripe' && /^(sk|rk)_test_/.test(secret)) return 'test';
    if (provider === 'stripe' && /^(sk|rk)_live_/.test(secret)) return 'production';
    if (provider === 'mercado_pago' && secret.startsWith('APP_USR-')) return 'production';
  }
  return row?.environment === 'test' ? 'test' : 'production';
}

async function readRow(provider: PaymentProvider): Promise<PaymentSettingsRow | null> {
  assertServer();
  try {
    const { getSupabaseServiceClient } = await import('./supabase/server');
    const supabase = await getSupabaseServiceClient();
    const { data, error } = await supabase
      .from('payment_settings')
      .select('id, provider, environment, access_token, publishable_key, secret_key, enabled, updated_at')
      .eq('provider', provider)
      .maybeSingle();
    if (error) throw error;
    return (data as PaymentSettingsRow | null) ?? null;
  } catch (err) {
    // Tabela ausente/service role não configurado: env continua valendo.
    console.warn(
      `[payment-settings-server] Leitura da tabela indisponível (${provider}):`,
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

async function resolveSettings(provider: PaymentProvider): Promise<ResolvedSettings> {
  assertServer();
  const row = await readRow(provider);

  const accessToken =
    provider === 'mercado_pago'
      ? resolveField(envValue('MP_ACCESS_TOKEN'), row?.access_token)
      : { value: null, source: null as CredentialSource };
  const publishableKey =
    provider === 'stripe'
      ? resolveField(envValue('STRIPE_PUBLIC_KEY'), row?.publishable_key)
      : { value: null, source: null as CredentialSource };
  const secretKey =
    provider === 'stripe'
      ? resolveField(envValue('STRIPE_SECRET_KEY'), row?.secret_key)
      : { value: null, source: null as CredentialSource };

  const configured =
    provider === 'mercado_pago'
      ? Boolean(accessToken.value)
      : Boolean(publishableKey.value && secretKey.value);

  const secretFromEnv =
    provider === 'mercado_pago'
      ? accessToken.source === 'env'
      : secretKey.source === 'env';

  // Env presente = ativo (comportamento histórico de MP/Stripe via env).
  // Credencial só na tabela respeita o switch `enabled` gravado pelo admin.
  const enabled = configured && (secretFromEnv || Boolean(row?.enabled));

  return {
    provider,
    environment: inferEnvironment(
      provider,
      row,
      provider === 'mercado_pago' ? accessToken.value : secretKey.value,
    ),
    accessToken,
    publishableKey,
    secretKey,
    configured,
    enabled,
    row,
  };
}

function last4(value: string | null): string | null {
  // Só expõe os 4 finais de segredos longos o bastante para isso não
  // revelar uma fração relevante do valor.
  if (!value || value.length <= 8) return null;
  return value.slice(-4);
}

function toStatus(resolved: ResolvedSettings): PaymentSettingsStatus {
  return {
    provider: resolved.provider,
    environment: resolved.environment,
    enabled: resolved.enabled,
    configured: resolved.configured,
    publishable_key: resolved.publishableKey.value,
    publishable_key_source: resolved.publishableKey.source,
    access_token: {
      configured: Boolean(resolved.accessToken.value),
      source: resolved.accessToken.source,
      last4: last4(resolved.accessToken.value),
    },
    secret_key: {
      configured: Boolean(resolved.secretKey.value),
      source: resolved.secretKey.source,
      last4: last4(resolved.secretKey.value),
    },
    updated_at: resolved.row?.updated_at ?? null,
  };
}

/**
 * Configuração COMPLETA (com segredo). Uso interno do servidor apenas:
 * checkout, webhook, criação de PIX. Nunca serializar para o cliente.
 */
export async function getPaymentSettingsServer(
  provider: PaymentProvider,
): Promise<PaymentSettings> {
  const resolved = await resolveSettings(provider);
  return {
    id: resolved.row?.id ?? '',
    provider,
    environment: resolved.environment,
    access_token: resolved.accessToken.value,
    publishable_key: resolved.publishableKey.value,
    secret_key: resolved.secretKey.value,
    enabled: resolved.enabled,
    updated_at: resolved.row?.updated_at ?? null,
    configured: resolved.configured,
    access_token_configured: Boolean(resolved.accessToken.value),
    secret_key_configured: Boolean(resolved.secretKey.value),
    access_token_last4: last4(resolved.accessToken.value),
    secret_key_last4: last4(resolved.secretKey.value),
    access_token_source: resolved.accessToken.source,
    secret_key_source: resolved.secretKey.source,
    publishable_key_source: resolved.publishableKey.source,
  };
}

/** Status mascarado, seguro para rotas client-facing de admin. */
export async function getPaymentSettingsStatusServer(
  provider: PaymentProvider,
): Promise<PaymentSettingsStatus> {
  return toStatus(await resolveSettings(provider));
}

function mergeField(
  current: string | null | undefined,
  input: string | null | undefined,
): string | null {
  if (input === undefined) return current?.trim() ? current : null;
  if (input === null) return null;
  const trimmed = input.trim();
  // Campo em branco no painel = manter (o admin nunca vê o valor atual).
  if (!trimmed) return current?.trim() ? current : null;
  return trimmed;
}

/**
 * Grava na tabela via service role. Quem chama (rota) já validou admin.
 * Não grava em env (env é gerida na Vercel) e não devolve segredo:
 * o retorno é o status mascarado já resolvido (env continua tendo
 * prioridade na leitura, o que o `source` do status deixa explícito).
 */
export async function savePaymentSettingsServer(
  provider: PaymentProvider,
  input: SavePaymentSettingsInput,
): Promise<PaymentSettingsStatus> {
  assertServer();
  const { getSupabaseServiceClient } = await import('./supabase/server');
  const supabase = await getSupabaseServiceClient();

  const current = await readRow(provider);

  const payload: Record<string, unknown> = {
    provider,
    environment:
      input.environment ?? current?.environment ?? 'production',
    enabled: input.enabled ?? Boolean(current?.enabled),
    updated_at: new Date().toISOString(),
  };

  if (provider === 'mercado_pago') {
    payload.access_token = mergeField(current?.access_token, input.access_token);
    payload.publishable_key = null;
    payload.secret_key = null;
  } else {
    payload.access_token = null;
    payload.publishable_key = mergeField(current?.publishable_key, input.publishable_key);
    payload.secret_key = mergeField(current?.secret_key, input.secret_key);
  }

  const { error } = await supabase
    .from('payment_settings')
    .upsert(payload, { onConflict: 'provider' });
  if (error) {
    throw new Error(`Falha ao salvar payment_settings (${provider}): ${error.message}`);
  }

  return getPaymentSettingsStatusServer(provider);
}

export interface TestCredentialResult {
  ok: boolean;
  provider: PaymentProvider;
  source: CredentialSource;
  isTest: boolean;
  message: string;
}

/**
 * Testa a credencial JÁ SALVA (env primeiro, senão tabela) contra o
 * provedor, no servidor. Nenhum segredo entra nem sai nesta chamada.
 */
export async function testPaymentCredentialServer(
  provider: PaymentProvider,
): Promise<TestCredentialResult> {
  assertServer();
  const resolved = await resolveSettings(provider);
  const isTest = resolved.environment === 'test';

  if (provider === 'mercado_pago') {
    const token = resolved.accessToken.value;
    if (!token) {
      return {
        ok: false,
        provider,
        source: null,
        isTest,
        message: 'Mercado Pago sem credencial salva (MP_ACCESS_TOKEN ou tabela).',
      };
    }
    const headers = { Authorization: `Bearer ${token}` };
    const methods = await fetch('https://api.mercadopago.com/v1/payment_methods', {
      headers,
      cache: 'no-store',
    }).catch(() => null);
    if (methods?.ok) {
      return {
        ok: true,
        provider,
        source: resolved.accessToken.source,
        isTest,
        message: isTest
          ? 'Token de teste (Sandbox) salvo está válido e conectado.'
          : 'Token de produção salvo está válido e conectado.',
      };
    }
    const me = await fetch('https://api.mercadopago.com/users/me', {
      headers,
      cache: 'no-store',
    }).catch(() => null);
    if (me?.ok) {
      return {
        ok: true,
        provider,
        source: resolved.accessToken.source,
        isTest,
        message: isTest
          ? 'Token de teste (Sandbox) salvo está válido e conectado.'
          : 'Token de produção salvo está válido e conectado.',
      };
    }
    return {
      ok: false,
      provider,
      source: resolved.accessToken.source,
      isTest,
      message: 'Token salvo inválido ou expirado no Mercado Pago.',
    };
  }

  const secret = resolved.secretKey.value;
  if (!secret) {
    return {
      ok: false,
      provider,
      source: null,
      isTest,
      message: 'Stripe sem secret key salva (STRIPE_SECRET_KEY ou tabela).',
    };
  }
  const res = await fetch('https://api.stripe.com/v1/balance', {
    headers: { Authorization: `Bearer ${secret}` },
    cache: 'no-store',
  }).catch(() => null);
  if (res?.ok) {
    return {
      ok: true,
      provider,
      source: resolved.secretKey.source,
      isTest,
      message: isTest
        ? 'Secret key de teste salva está válida e conectada.'
        : 'Secret key de produção salva está válida e conectada.',
    };
  }
  return {
    ok: false,
    provider,
    source: resolved.secretKey.source,
    isTest,
    message: 'Secret key salva inválida ou sem permissão no Stripe.',
  };
}
