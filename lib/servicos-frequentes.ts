/**
 * Acesso rápido de serviços no modal de agendamento (pedido da secretária,
 * 2026-12-19): os mais agendados do profissional viram botões de um toque,
 * com busca na lista completa agrupada por categoria.
 *
 * Regras puras (sem banco/rede) para poder testar: contagem de frequentes
 * e combos a partir das linhas de agendamento, ordenação do acesso rápido
 * com fallback corte/escova/mechas e agrupamento/busca da lista.
 */

export interface ServicoBasico {
  id: string;
  nome: string;
  categoria?: string | null;
}

export interface ContagemServico {
  servico_id: string;
  total: number;
}

export interface LinhaAgendamentoFrequente {
  service_id?: string | null;
  sub_services?: unknown;
  status?: string | null;
}

export interface FrequentesResultado {
  frequentes: ContagemServico[];
  /** principal -> adicionais mais comuns junto dele */
  combos: Record<string, ContagemServico[]>;
}

const STATUS_IGNORADOS = new Set(['CANCELLED', 'NO_SHOW']);

export function normalizarTextoServico(texto: string): string {
  return (texto || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim();
}

function idDoSubServico(sub: unknown): string | null {
  if (typeof sub === 'string') return sub || null;
  if (sub && typeof sub === 'object') {
    const obj = sub as Record<string, unknown>;
    if (obj._meta) return null; // _meta carrega auxiliares/flags, não é serviço
    return typeof obj.id === 'string' && obj.id ? obj.id : null;
  }
  return null;
}

/**
 * Conta serviços principais e combos (principal + adicionais) das linhas
 * de agendamento. Cancelado/no-show não conta: não é demanda real.
 */
export function contarServicosFrequentes(
  linhas: LinhaAgendamentoFrequente[],
  limiteFrequentes = 12,
  limiteCombos = 4,
): FrequentesResultado {
  const principais = new Map<string, number>();
  const combosMap = new Map<string, Map<string, number>>();

  for (const linha of linhas || []) {
    if (!linha?.service_id) continue;
    if (linha.status && STATUS_IGNORADOS.has(linha.status)) continue;
    principais.set(linha.service_id, (principais.get(linha.service_id) || 0) + 1);

    const subs = Array.isArray(linha.sub_services) ? linha.sub_services : [];
    const vistos = new Set<string>();
    for (const sub of subs) {
      const subId = idDoSubServico(sub);
      if (!subId || subId === linha.service_id || vistos.has(subId)) continue;
      vistos.add(subId);
      let porPrincipal = combosMap.get(linha.service_id);
      if (!porPrincipal) {
        porPrincipal = new Map();
        combosMap.set(linha.service_id, porPrincipal);
      }
      porPrincipal.set(subId, (porPrincipal.get(subId) || 0) + 1);
    }
  }

  const ordenar = (map: Map<string, number>, limite: number): ContagemServico[] =>
    [...map.entries()]
      .map(([servico_id, total]) => ({ servico_id, total }))
      .sort((a, b) => b.total - a.total || a.servico_id.localeCompare(b.servico_id))
      .slice(0, limite);

  const combos: Record<string, ContagemServico[]> = {};
  for (const [principal, porPrincipal] of combosMap) {
    combos[principal] = ordenar(porPrincipal, limiteCombos);
  }

  return { frequentes: ordenar(principais, limiteFrequentes), combos };
}

/** Prioridade do fallback sem histórico: o que a secretária mais agenda. */
const PALAVRAS_FALLBACK = ['corte', 'escova', 'mecha'];

function prioridadeFallback(servico: ServicoBasico): number {
  const texto = normalizarTextoServico(`${servico.nome} ${servico.categoria || ''}`);
  const idx = PALAVRAS_FALLBACK.findIndex(p => texto.includes(p));
  return idx === -1 ? PALAVRAS_FALLBACK.length : idx;
}

/**
 * Ordem dos botões de acesso rápido: mais agendados do profissional
 * primeiro; completa com corte/escova/mechas e depois a ordem atual da
 * lista. Nunca devolve vazio se há serviços vinculados.
 */
export function ordenarAcessoRapido<T extends ServicoBasico>(
  servicos: T[],
  frequentes: ContagemServico[],
  limite = 8,
): T[] {
  if (!servicos?.length) return [];
  const porId = new Map(servicos.map(s => [s.id, s]));
  const resultado: T[] = [];
  const usados = new Set<string>();

  for (const freq of frequentes || []) {
    const servico = porId.get(freq.servico_id);
    if (servico && !usados.has(servico.id)) {
      resultado.push(servico);
      usados.add(servico.id);
      if (resultado.length >= limite) return resultado;
    }
  }

  const restantes = servicos
    .filter(s => !usados.has(s.id))
    .map((s, i) => ({ s, i, prioridade: prioridadeFallback(s) }))
    .sort((a, b) => a.prioridade - b.prioridade || a.i - b.i);

  for (const { s } of restantes) {
    resultado.push(s);
    if (resultado.length >= limite) break;
  }
  return resultado;
}

export interface GrupoServicos<T extends ServicoBasico> {
  categoria: string;
  servicos: T[];
}

/**
 * Lista completa filtrada pela busca (sem acento/caixa, todos os termos
 * precisam casar em nome ou categoria) e agrupada por categoria na ordem
 * em que as categorias aparecem na lista original.
 */
export function agruparServicosPorCategoria<T extends ServicoBasico>(
  servicos: T[],
  busca: string,
): GrupoServicos<T>[] {
  const termos = normalizarTextoServico(busca).split(/\s+/).filter(Boolean);
  const grupos: GrupoServicos<T>[] = [];
  const porCategoria = new Map<string, GrupoServicos<T>>();

  for (const servico of servicos || []) {
    if (termos.length > 0) {
      const texto = normalizarTextoServico(`${servico.nome} ${servico.categoria || ''}`);
      // Grafia rápida: "mex" acha "mechas", "escova"/"eskova" idem (x<->ch, k<->c).
      const variantes = (t: string) => [t, t.replace(/x/g, 'ch'), t.replace(/ch/g, 'x'), t.replace(/k/g, 'c')];
      if (!termos.every(t => variantes(t).some(v => texto.includes(v)))) continue;
    }
    const categoria = (servico.categoria || '').trim() || 'Outros';
    let grupo = porCategoria.get(categoria);
    if (!grupo) {
      grupo = { categoria, servicos: [] };
      porCategoria.set(categoria, grupo);
      grupos.push(grupo);
    }
    grupo.servicos.push(servico);
  }
  return grupos;
}
