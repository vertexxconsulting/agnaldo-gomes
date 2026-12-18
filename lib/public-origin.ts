/**
 * Validação de Origin para rotas públicas chamadas pelo navegador
 * (agendamento público — fase 3 da auditoria).
 *
 * Regra: IGUALDADE de host (nunca `includes`, que aceitaria
 * "agnaldogomes.com.evil.com" ou "evil.com/?agnaldogomes.com").
 * Sem header Origin = negado: quem chama é o front no navegador, que
 * sempre envia Origin em POST. Referer NÃO é aceito como substituto.
 *
 * Hosts permitidos: domínio principal + subdomínios do sistema.
 * `www` incluído por ser a forma canônica alternativa do site público.
 * localhost/127.0.0.1/::1 só fora de produção (dev).
 * Preview *.vercel.app NÃO é aceito (era aceito antes via includes):
 * testar o agendamento público em preview exige domínio do sistema
 * ou dev local — pendência consciente, não liberar vercel.app inteiro.
 */
const HOSTS_PERMITIDOS = new Set([
  'agnaldogomes.com',
  'www.agnaldogomes.com',
  'admin.agnaldogomes.com',
  'agenda.agnaldogomes.com',
  'loja.agnaldogomes.com',
  'academy.agnaldogomes.com',
  // Variantes .com.br do mesmo sistema (referenciadas no código/checkouts)
  'agnaldogomes.com.br',
  'www.agnaldogomes.com.br',
  'admin.agnaldogomes.com.br',
  'agenda.agnaldogomes.com.br',
  'agendamento.agnaldogomes.com.br',
  'loja.agnaldogomes.com.br',
  'academy.agnaldogomes.com.br',
]);

const HOSTS_DEV = new Set(['localhost', '127.0.0.1', '::1']);

export function isOriginPermitida(req: Request): boolean {
  const origin = req.headers.get('origin');
  if (!origin) return false;

  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }

  const host = url.hostname.toLowerCase();

  if (process.env.NODE_ENV !== 'production' && HOSTS_DEV.has(host)) {
    return url.protocol === 'http:' || url.protocol === 'https:';
  }

  // Hosts públicos só via HTTPS.
  return url.protocol === 'https:' && HOSTS_PERMITIDOS.has(host);
}
