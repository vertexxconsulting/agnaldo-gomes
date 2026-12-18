/**
 * Cliente da Evolution API (WhatsApp) — server-side apenas.
 * Envia texto para um número usando a instância configurada no ambiente.
 *
 * Env vars necessárias:
 *   EVOLUTION_API_URL   ex.: https://evolution-agnaldo.onrender.com
 *   EVOLUTION_API_KEY   apikey da Evolution
 *   EVOLUTION_INSTANCE  nome da instância (padrão: 'agnaldo')
 */

const API_URL = process.env.EVOLUTION_API_URL || '';
const API_KEY = process.env.EVOLUTION_API_KEY || '';
const INSTANCE = process.env.EVOLUTION_INSTANCE || 'agnaldo';

export function evolutionConfigurada(): boolean {
  return Boolean(API_URL && API_KEY);
}

export async function verificarStatusWhatsApp(instancia = INSTANCE): Promise<{
  online: boolean;
  conectado: boolean;
  state: 'open' | 'connecting' | 'close' | 'not_found' | 'offline';
}> {
  if (!API_URL || !API_KEY) return { online: false, conectado: false, state: 'offline' };
  try {
    const res = await fetch(`${API_URL.replace(/\/$/, '')}/instance/connectionState/${encodeURIComponent(instancia)}`, {
      headers: { apikey: API_KEY },
      cache: 'no-store',
    });
    if (res.status === 404) return { online: true, conectado: false, state: 'not_found' };
    if (!res.ok) return { online: false, conectado: false, state: 'offline' };
    const data = await res.json();
    const state = (data?.instance?.state as any) || 'close';
    return { online: true, conectado: state === 'open', state };
  } catch {
    return { online: false, conectado: false, state: 'offline' };
  }
}

/**
 * Normaliza o número garantindo DDI do Brasil (55) e apenas dígitos.
 * Ex: "(11) 99999-9999" -> "5511999999999"
 * Ex: "11999999999"     -> "5511999999999"
 * Ex: "5511999999999"   -> "5511999999999"
 */
export function normalizarNumeroWhatsApp(phone: string): string {
  let clean = (phone || '').replace(/\D/g, '');
  if (!clean) return '';

  // Remove zero à esquerda do DDD se houver (ex: 011999999999 -> 11999999999)
  if (clean.startsWith('0')) {
    clean = clean.replace(/^0+/, '');
  }

  // Se tem 10 dígitos (DDD + 8 dígitos) ou 11 dígitos (DDD + 9 dígitos), adiciona DDI 55
  if (clean.length === 10 || clean.length === 11) {
    clean = '55' + clean;
  }

  return clean;
}

async function dispararRequisicao(num: string, texto: string) {
  const url = `${API_URL.replace(/\/$/, '')}/message/sendText/${INSTANCE}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      apikey: API_KEY,
    },
    body: JSON.stringify({
      number: num,
      text: texto,
      options: { delay: 1200, presence: 'composing', linkPreview: false },
    }),
  });

  const bodyText = await res.text();
  return { ok: res.ok, status: res.status, body: bodyText };
}

/**
 * Variação com/sem o 9º dígito do MESMO assinante, com validação estrita
 * (auditoria fase 6): o fallback antigo tentava a variação em QUALQUER
 * erro 400 e sem checar a faixa do número — um fixo 42 3222-1234 que
 * falhasse virava tentativa para 42 9 3222-1234, celular de OUTRA pessoa.
 * Regras: celular antigo de 8 dígitos começa com 6-9 (só esse ganha o 9);
 * fixo começa com 2-5 e nunca ganha 9. Celular de 9 dígitos só perde o 9
 * se o restante começar com 6-9 (senão viraria fixo de outra pessoa).
 * Retorna null quando não existe variação segura.
 */
export function varianteNonoDigito(numNormalizado: string): string | null {
  const d = (numNormalizado || '').replace(/\D/g, '');
  if (!d.startsWith('55') || (d.length !== 12 && d.length !== 13)) return null;
  const ddd = d.slice(2, 4);
  const assinante = d.slice(4);
  if (assinante.length === 9 && assinante.startsWith('9') && /^[6-9]/.test(assinante[1])) {
    return `55${ddd}${assinante.slice(1)}`;
  }
  if (assinante.length === 8 && /^[6-9]/.test(assinante)) {
    return `55${ddd}9${assinante}`;
  }
  return null;
}

/**
 * Envia mensagem de texto. Retorna ok=false com motivo quando indisponível.
 * Fallback do 9º dígito: SOMENTE quando a Evolution diz explicitamente que
 * o número não existe no WhatsApp ("exists": false) — nunca em erro
 * genérico (400 pode ser payload/instância, e reenviar para a variação
 * nesse caso arrisca entregar para outra pessoa ou duplicar) — e somente
 * para a variação estrita de varianteNonoDigito().
 */
export async function enviarTexto(numero: string, texto: string): Promise<{ ok: boolean; error?: string }> {
  if (!evolutionConfigurada()) {
    return { ok: false, error: 'Evolution API não configurada' };
  }

  const numNormalizado = normalizarNumeroWhatsApp(numero);
  if (!numNormalizado) {
    return { ok: false, error: 'Número de telefone inválido' };
  }

  try {
    const tentativa = await dispararRequisicao(numNormalizado, texto);
    if (tentativa.ok) return { ok: true };

    const numeroNaoExiste = /"exists"\s*:\s*false/.test(tentativa.body);
    if (numeroNaoExiste) {
      const variante = varianteNonoDigito(numNormalizado);
      if (variante && variante !== numNormalizado) {
        const tentativaVariante = await dispararRequisicao(variante, texto);
        if (tentativaVariante.ok) return { ok: true };
      }
    }

    return { ok: false, error: `Evolution ${tentativa.status}: ${tentativa.body.slice(0, 250)}` };
  } catch (err: any) {
    return { ok: false, error: err.message };
  }
}
