/**
 * Regras do Programa de Fidelidade (auditoria fase 6).
 *
 * Decisão de negócio padrão (conservadora, AJUSTÁVEL pelo Anderson na tela
 * Admin > Fidelidade, gravada em loja_settings):
 *   - Crédito: 1 ponto por R$ 1 pago em atendimento concluído/pago
 *     (parte inteira; cortesia/pacote de R$ 0 não gera ponto).
 *   - Resgate: blocos de 100 pontos = R$ 5,00 de desconto
 *     (só múltiplos do bloco; saldo nunca fica negativo).
 *   - Toggle `fidelidade_ativa` desligado: não credita, não resgata e a
 *     faixa do programa some da vitrine da loja.
 *
 * Este módulo é puro (sem Supabase) e pode ser importado no cliente.
 * As operações com banco ficam em lib/fidelidade-server.ts.
 */

export interface FidelidadeConfig {
  ativa: boolean;
  /** Pontos creditados por R$ 1 pago. */
  pontosPorReal: number;
  /** Tamanho do bloco de resgate, em pontos. */
  resgatePontos: number;
  /** Valor em R$ de cada bloco resgatado. */
  resgateValor: number;
}

export const FIDELIDADE_PADRAO: FidelidadeConfig = {
  ativa: true,
  pontosPorReal: 1,
  resgatePontos: 100,
  resgateValor: 5,
};

/** Normaliza valores vindos de loja_settings (colunas podem não existir ainda). */
export function normalizarFidelidadeConfig(raw: {
  fidelidade_ativa?: unknown;
  fidelidade_pontos_por_real?: unknown;
  fidelidade_resgate_pontos?: unknown;
  fidelidade_resgate_valor?: unknown;
} | null | undefined): FidelidadeConfig {
  const num = (v: unknown, padrao: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : padrao;
  };
  return {
    ativa: raw?.fidelidade_ativa == null ? FIDELIDADE_PADRAO.ativa : Boolean(raw.fidelidade_ativa),
    pontosPorReal: num(raw?.fidelidade_pontos_por_real, FIDELIDADE_PADRAO.pontosPorReal),
    resgatePontos: Math.max(1, Math.floor(num(raw?.fidelidade_resgate_pontos, FIDELIDADE_PADRAO.resgatePontos))),
    resgateValor: num(raw?.fidelidade_resgate_valor, FIDELIDADE_PADRAO.resgateValor),
  };
}

/** Pontos de um atendimento pago: parte inteira de valor x pontosPorReal. */
export function pontosDoAtendimento(valorPago: number, config: FidelidadeConfig): number {
  if (!config.ativa) return 0;
  const valor = Number(valorPago);
  if (!Number.isFinite(valor) || valor <= 0) return 0;
  return Math.floor(valor * config.pontosPorReal);
}

/**
 * Valor em R$ de um resgate, ou null se inválido.
 * Regra clara: só múltiplos inteiros do bloco (ex.: 100/200/300 pontos).
 */
export function valorDoResgate(pontos: number, config: FidelidadeConfig): number | null {
  const p = Math.floor(Number(pontos));
  if (!Number.isFinite(p) || p <= 0 || p % config.resgatePontos !== 0) return null;
  return Number(((p / config.resgatePontos) * config.resgateValor).toFixed(2));
}
