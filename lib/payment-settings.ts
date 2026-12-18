/**
 * Configurações de pagamento — lado CLIENTE seguro (+ delegação no servidor).
 *
 * Regra da fase 2 (credenciais fora do navegador):
 * - No navegador este módulo NUNCA lê a tabela `payment_settings`, NUNCA
 *   guarda segredo em localStorage e NUNCA recebe access_token/secret_key.
 *   Ele só consome status mascarado de `/api/admin/payment-settings`
 *   (requireAdminAuth) e a publishable key do Stripe, que é pública.
 * - Este módulo é CLIENTE apenas: nenhum import (nem dinâmico) do módulo
 *   server, para o bundle do navegador nunca puxar service role. Código
 *   de servidor usa `lib/payment-settings-server.ts` diretamente.
 */

export type PaymentProvider = 'mercado_pago' | 'stripe';

export type CredentialSource = 'env' | 'tabela' | null;

export interface PaymentSettings {
  id: string;
  provider: PaymentProvider;
  environment: 'production' | 'test';
  /** Mercado Pago: Access Token. Só preenchido em chamada server-side. */
  access_token: string | null;
  /** Stripe: Publishable Key (pública, pode ir ao navegador). */
  publishable_key: string | null;
  /** Stripe: Secret Key. Só preenchida em chamada server-side. */
  secret_key: string | null;
  enabled: boolean;
  updated_at: string | null;
  /**
   * Campos mascarados presentes quando a resposta veio do navegador
   * (status), para `isPaymentActive` funcionar sem o segredo em mãos.
   */
  configured?: boolean;
  access_token_configured?: boolean;
  secret_key_configured?: boolean;
  access_token_last4?: string | null;
  secret_key_last4?: string | null;
  access_token_source?: CredentialSource;
  secret_key_source?: CredentialSource;
  publishable_key_source?: CredentialSource;
}

/** Status mascarado devolvido pelas rotas admin — nunca contém segredo. */
export interface PaymentSettingsStatus {
  provider: PaymentProvider;
  environment: 'production' | 'test';
  /** Efetivo: configurado e (veio de env ou switch da tabela ligado). */
  enabled: boolean;
  /** Credencial completa presente (MP: token; Stripe: pk + sk). */
  configured: boolean;
  /** Publishable é pública: vai inteira. */
  publishable_key: string | null;
  publishable_key_source: CredentialSource;
  access_token: {
    configured: boolean;
    source: CredentialSource;
    last4: string | null;
  };
  secret_key: {
    configured: boolean;
    source: CredentialSource;
    last4: string | null;
  };
  updated_at: string | null;
}

export interface SavePaymentSettingsInput {
  /**
   * `undefined`/string vazia = manter o valor salvo (o painel nunca recebe
   * o segredo atual, então campo em branco não pode apagar a credencial).
   * `null` explícito = limpar. Valor novo = substituir.
   */
  access_token?: string | null;
  publishable_key?: string | null;
  secret_key?: string | null;
  enabled?: boolean;
  environment?: 'production' | 'test';
}

/**
 * Remove segredos gravados por versões antigas no navegador:
 * `payment_settings:<provider>` e `studio-mp-config`.
 * Roda na primeira carga do módulo no cliente e antes de cada chamada.
 */
export function limparCredenciaisLegadasLocalStorage(): void {
  if (typeof window === 'undefined') return;
  try {
    const ls = window.localStorage;
    const remover: string[] = [];
    for (let i = 0; i < ls.length; i += 1) {
      const key = ls.key(i);
      if (key && (key.startsWith('payment_settings:') || key === 'studio-mp-config')) {
        remover.push(key);
      }
    }
    remover.forEach((key) => ls.removeItem(key));
  } catch {
    /* localStorage indisponível (modo privado etc.) — nada a limpar */
  }
}

limparCredenciaisLegadasLocalStorage();

function emptySettings(provider: PaymentProvider): PaymentSettings {
  return {
    id: '',
    provider,
    environment: 'production',
    access_token: null,
    publishable_key: null,
    secret_key: null,
    enabled: false,
    updated_at: null,
    configured: false,
    access_token_configured: false,
    secret_key_configured: false,
    access_token_last4: null,
    secret_key_last4: null,
    access_token_source: null,
    secret_key_source: null,
    publishable_key_source: null,
  };
}

function statusToSettings(status: PaymentSettingsStatus): PaymentSettings {
  return {
    id: '',
    provider: status.provider,
    environment: status.environment,
    access_token: null,
    publishable_key: status.publishable_key,
    secret_key: null,
    enabled: status.enabled,
    updated_at: status.updated_at,
    configured: status.configured,
    access_token_configured: status.access_token.configured,
    secret_key_configured: status.secret_key.configured,
    access_token_last4: status.access_token.last4,
    secret_key_last4: status.secret_key.last4,
    access_token_source: status.access_token.source,
    secret_key_source: status.secret_key.source,
    publishable_key_source: status.publishable_key_source,
  };
}

/**
 * Status mascarado do provedor.
 * Cliente: GET /api/admin/payment-settings (só admin enxerga; demais
 * papéis recebem `null` aqui em vez de erro, para a UI degradar limpo).
 * Servidor: delega ao módulo server-only.
 */
export async function getPaymentSettingsStatus(
  provider: PaymentProvider,
): Promise<PaymentSettingsStatus | null> {
  limparCredenciaisLegadasLocalStorage();
  try {
    const res = await fetch(
      `/api/admin/payment-settings?provider=${encodeURIComponent(provider)}`,
      { credentials: 'same-origin', cache: 'no-store' },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { status?: PaymentSettingsStatus };
    return data.status ?? null;
  } catch {
    return null;
  }
}

/**
 * Compatibilidade com os consumidores existentes:
 * - Servidor: devolve a configuração completa (env primeiro, fallback
 *   tabela via service role) — é o que o checkout da Academy espera.
 * - Navegador: devolve apenas status mascarado + publishable; segredos
 *   vêm `null` e os flags `*_configured` dizem se existem no servidor.
 */
export async function getPaymentSettings(
  provider: PaymentProvider,
): Promise<PaymentSettings> {
  const status = await getPaymentSettingsStatus(provider);
  return status ? statusToSettings(status) : emptySettings(provider);
}

/**
 * Salva credenciais. Navegador: PUT /api/admin/payment-settings (o valor
 * digitado pelo admin sobe uma vez, é gravado na tabela via service role
 * e nunca volta). Servidor: grava direto pelo módulo server-only.
 */
export async function savePaymentSettings(
  provider: PaymentProvider,
  input: SavePaymentSettingsInput,
): Promise<{ ok: boolean; msg: string; status?: PaymentSettingsStatus | null }> {
  limparCredenciaisLegadasLocalStorage();
  try {
    const res = await fetch('/api/admin/payment-settings', {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider, ...input }),
    });
    const data = (await res.json().catch(() => null)) as
      | { ok?: boolean; msg?: string; error?: string; status?: PaymentSettingsStatus }
      | null;
    if (!res.ok || !data?.ok) {
      return {
        ok: false,
        msg: data?.error || data?.msg || 'Não foi possível salvar as credenciais.',
        status: data?.status ?? null,
      };
    }
    return { ok: true, msg: data.msg || 'Credenciais salvas.', status: data.status ?? null };
  } catch {
    return { ok: false, msg: 'Não foi possível salvar as credenciais.', status: null };
  }
}

/** Testa a credencial já salva (env ou tabela) no servidor, sem exibi-la. */
export async function testPaymentSettings(
  provider: PaymentProvider,
): Promise<{ ok: boolean; msg: string }> {
  limparCredenciaisLegadasLocalStorage();
  try {
    const res = await fetch('/api/admin/payment-settings/test', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider }),
    });
    const data = (await res.json().catch(() => null)) as
      | { ok?: boolean; message?: string; error?: string }
      | null;
    return {
      ok: Boolean(res.ok && data?.ok),
      msg: data?.message || data?.error || 'Falha ao testar a credencial salva.',
    };
  } catch {
    return { ok: false, msg: 'Falha ao testar a credencial salva.' };
  }
}

/**
 * Verifica se o provedor está ativo. Funciona com a configuração completa
 * (servidor) e com o status mascarado (navegador, via flags *_configured).
 */
export function isPaymentActive(settings: PaymentSettings): boolean {
  if (!settings.enabled) return false;
  if (settings.provider === 'mercado_pago') {
    return Boolean(settings.access_token || settings.access_token_configured);
  }
  return Boolean(
    settings.publishable_key &&
      (settings.secret_key || settings.secret_key_configured),
  );
}
