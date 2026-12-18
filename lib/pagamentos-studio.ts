/**
 * Pagamentos do Studio — Mercado Pago (PIX real), módulo DUAL seguro.
 *
 * - Navegador (ex.: /admin/noivas): chama as rotas internas
 *   `/api/admin/studio/pix` (requireStudioAuth). O access token do MP
 *   nunca é entregue ao cliente, nunca vai para localStorage e a chamada
 *   à api.mercadopago.com acontece no servidor.
 * - Este módulo é CLIENTE apenas. Código de servidor usa
 *   `lib/pagamentos-studio-server.ts` diretamente (token nunca entra
 *   no bundle do navegador, nem via import dinâmico).
 *
 * Sem credenciais configuradas, `isMPAtivo()` retorna false e
 * `criarPixMercadoPago()` lança erro — os consumidores mantêm o fallback
 * de demonstração que já tinham.
 */

import { limparCredenciaisLegadasLocalStorage } from './payment-settings';

export interface ConfiguracaoMP {
  /**
   * Token do MP. Preenchido SOMENTE em chamada server-side; no navegador
   * vem sempre vazio (quem precisa do token usa a rota interna).
   */
  accessToken: string;
  ativo: boolean;
}

export interface PixMPResult {
  qrcode_base64: string; // QR Code pronto para exibir
  copia_e_cola: string; // código PIX copia-e-cola
  transaction_id: string;
  real: boolean; // true se veio do Mercado Pago, false se simulado
}

// Apaga `studio-mp-config`/`payment_settings:*` de versões antigas já na
// primeira carga de qualquer tela que importe este módulo.
limparCredenciaisLegadasLocalStorage();

/**
 * Config do MP. Servidor: token + ativo (webhook/agendamento).
 * Navegador: só `ativo`, via GET /api/admin/studio/pix — token vazio.
 */
export async function getMPConfig(): Promise<ConfiguracaoMP> {
  limparCredenciaisLegadasLocalStorage();
  try {
    const res = await fetch('/api/admin/studio/pix', {
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (!res.ok) return { accessToken: '', ativo: false };
    const data = (await res.json()) as { ativo?: boolean };
    return { accessToken: '', ativo: Boolean(data.ativo) };
  } catch {
    return { accessToken: '', ativo: false };
  }
}

/**
 * Salva config do MP. Navegador: PUT /api/admin/payment-settings
 * (requireAdminAuth — só admin grava credencial). Token vazio mantém o
 * salvo; a resposta nunca traz o token de volta.
 */
export async function saveMPConfig(cfg: ConfiguracaoMP): Promise<void> {
  limparCredenciaisLegadasLocalStorage();
  const { savePaymentSettings } = await import('./payment-settings');
  const result = await savePaymentSettings('mercado_pago', {
    access_token: cfg.accessToken ? cfg.accessToken : undefined,
    enabled: cfg.ativo,
  });
  if (!result.ok) throw new Error(result.msg);
}

export async function isMPAtivo(): Promise<boolean> {
  const cfg = await getMPConfig();
  return cfg.ativo;
}

/**
 * Cria cobrança PIX real. Navegador: POST /api/admin/studio/pix.
 * Servidor: direto no módulo server-only. Mesma assinatura/retorno de
 * antes para a tela de noivas e para o agendamento não mudarem.
 */
export async function criarPixMercadoPago(
  valor: number,
  descricao: string,
): Promise<PixMPResult> {
  limparCredenciaisLegadasLocalStorage();
  const res = await fetch('/api/admin/studio/pix', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ valor, descricao }),
  });
  const data = (await res.json().catch(() => null)) as
    | (Partial<PixMPResult> & { error?: string })
    | null;
  if (!res.ok || !data?.copia_e_cola) {
    throw new Error(data?.error || 'Mercado Pago não configurado');
  }
  return {
    qrcode_base64: data.qrcode_base64 ?? '',
    copia_e_cola: data.copia_e_cola,
    transaction_id: String(data.transaction_id ?? ''),
    real: Boolean(data.real),
  };
}

/** Consulta o status de um pagamento (servidor ou rota interna). */
export async function consultarPagamentoMP(
  paymentId: string,
): Promise<{ status: string }> {
  limparCredenciaisLegadasLocalStorage();
  try {
    const res = await fetch(
      `/api/admin/studio/pix/${encodeURIComponent(String(paymentId))}`,
      { credentials: 'same-origin', cache: 'no-store' },
    );
    if (!res.ok) return { status: 'unknown' };
    const data = (await res.json()) as { status?: string };
    return { status: String(data.status ?? 'unknown') };
  } catch {
    return { status: 'unknown' };
  }
}

export function formatBRL(v: number): string {
  return v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}
