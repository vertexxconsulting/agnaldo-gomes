/**
 * Ordem de exibição dos profissionais (colunas da agenda e listas):
 * cabeleireiros primeiro, manicures depois — ordem definida pelo Anderson
 * em 17/12/2026. Isa e Débora ainda não estão cadastradas; quando forem
 * criadas com esses nomes, já entram na posição certa.
 *
 * Quem não está na lista (ex.: auxiliar, profissional novo) vai para o
 * fim, em ordem alfabética.
 */
const ORDEM_PROFISSIONAIS: string[][] = [
  ['agnaldo'],
  ['edinaldo'],
  ['erica'],
  ['walyson', 'walison'],
  ['naty', 'natalia', 'nathalia'],
  ['isa', 'isabela', 'isabella', 'isadora'],
  ['elen'],
  ['gaby', 'gabriella', 'gabriela', 'gabriely', 'gabrielle'],
  ['debora'],
];

function normalizar(texto?: string | null): string {
  return (texto || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function posicaoNaOrdem(nome?: string | null): number {
  const primeiroNome = normalizar(nome).split(/\s+/)[0] || '';
  const idx = ORDEM_PROFISSIONAIS.findIndex((apelidos) => apelidos.includes(primeiroNome));
  return idx === -1 ? ORDEM_PROFISSIONAIS.length : idx;
}

/** Ordena profissionais pela ordem da agenda; fora da lista, alfabético no fim. */
export function ordenarProfissionais<T extends { nome?: string | null }>(profissionais: T[]): T[] {
  return [...profissionais].sort((a, b) => {
    const diff = posicaoNaOrdem(a.nome) - posicaoNaOrdem(b.nome);
    if (diff !== 0) return diff;
    return normalizar(a.nome).localeCompare(normalizar(b.nome));
  });
}
