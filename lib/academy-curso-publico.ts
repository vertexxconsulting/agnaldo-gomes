// Helpers puros da vitrine pública da Academy (seções Online/Presencial
// e página do curso online). Sem acesso a banco/rede — testável em
// tests/unit/academy-curso-publico.test.mjs.

/** Descrição pode vir com markdown do cadastro — na vitrine vai texto limpo. */
export function limparMarkdown(texto?: string | null): string {
  return String(texto || '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .trim();
}

/**
 * Link de compra na Hotmart com rastreio sck=<id do curso> — é o sck que
 * o webhook usa para saber qual curso liberar após a compra. Se o link
 * cadastrado já traz sck, respeita o cadastrado.
 */
export function montarLinkHotmart(hotmartLink: string | null | undefined, cursoId: string): string | null {
  const base = String(hotmartLink || '').trim();
  if (!base) return null;
  if (/[?&]sck=/i.test(base)) return base;
  const separator = base.includes('?') ? '&' : '?';
  return `${base}${separator}sck=${encodeURIComponent(cursoId)}`;
}

/**
 * Normaliza um WhatsApp configurado para uso em wa.me/api.whatsapp.com.
 * Rejeita vazio, curto demais e placeholder óbvio (ex.: 42 99999-9999,
 * que já apareceu na vitrine) para o chamador cair no fallback.
 */
export function normalizarWhatsapp(valor: string | null | undefined): string | null {
  const digitos = String(valor || '').replace(/\D/g, '');
  if (digitos.length < 10 || digitos.length > 13) return null;
  const semPais = digitos.startsWith('55') && digitos.length >= 12 ? digitos.slice(2) : digitos;
  const numero = semPais.slice(2); // sem DDD
  if (/^9{8,}$/.test(numero) || /^(\d)\1+$/.test(numero)) return null;
  return digitos.startsWith('55') ? digitos : `55${digitos}`;
}

export function montarLinkWhatsapp(numero: string, mensagem: string): string {
  return `https://api.whatsapp.com/send?phone=${numero}&text=${encodeURIComponent(mensagem)}`;
}
