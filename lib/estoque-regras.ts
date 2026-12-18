/**
 * Regras puras de estoque/caixa (auditoria fase 5, frente B).
 *
 * Sem imports de propósito: é a parte testável em memória (validação,
 * allowlist anti mass-assignment, idempotência, saldo reservado) e é
 * consumida pelas rotas/lib de servidor. Nenhuma regra aqui confia em
 * valor vindo do navegador além do que está explicitamente validado.
 */

export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function ehUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID_RE.test(v);
}

/** Número finito a partir de number/string com vírgula decimal; senão null. */
export function numeroFinito(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const limpo = v.trim().replace(/\s/g, '').replace(',', '.');
    if (!limpo) return null;
    const n = Number(limpo);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export const round2 = (v: number): number =>
  Math.round((v + Number.EPSILON) * 100) / 100;
export const round3 = (v: number): number =>
  Math.round((v + Number.EPSILON) * 1000) / 1000;

// ── Movimentação de estoque do salão ────────────────────────────────────

export const TIPOS_MOVIMENTACAO = ['IN', 'OUT_SALE', 'OUT_PROCEDURE', 'ADJUSTMENT'] as const;
export type TipoMovimentacao = (typeof TIPOS_MOVIMENTACAO)[number];

/**
 * Delta com sinal da movimentação. Semântica histórica do sistema:
 * IN entra; OUT_SALE/OUT_PROCEDURE/ADJUSTMENT saem (qty sempre positiva
 * na tabela salon_inventory_movements).
 */
export function deltaMovimentacao(tipo: TipoMovimentacao, qty: number): number {
  return tipo === 'IN' ? Math.abs(qty) : -Math.abs(qty);
}

export interface MovimentacaoValidada {
  inventoryId: string;
  tipo: TipoMovimentacao;
  qty: number;
  appointmentId: string | null;
  notes: string | null;
  unitCost: number | null;
  motivo: string | null;
  permitirSaldoNegativo: boolean;
  idempotencyKey: string | null;
}

export type ResultadoValidacao<T> =
  | { ok: true; valor: T }
  | { ok: false; erro: string; status: number; code?: string };

/** Hash curto e estável (FNV-1a) p/ compor chave de idempotência. */
export function hashCurto(texto: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < texto.length; i++) {
    h ^= texto.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/**
 * Chave de idempotência da baixa. Explícita do chamador tem prioridade.
 * Com agendamento, deriva de agendamento+tipo+produto+quantidade+nota:
 * reexecutar o mesmo fechamento (mesma comanda) gera a mesma chave e não
 * baixa 2x; etapas/insumos distintos (nota ou qty diferentes) continuam
 * sendo baixas distintas. Sem agendamento e sem chave explícita não há
 * dedupe (entrada/baixa manual repetida pode ser intencional).
 */
export function chaveIdempotenciaMovimentacao(params: {
  explicita?: string | null;
  appointmentId?: string | null;
  inventoryId: string;
  tipo: TipoMovimentacao;
  qty: number;
  notes?: string | null;
}): string | null {
  const explicita = params.explicita?.trim();
  if (explicita) return explicita.slice(0, 200);
  if (!params.appointmentId) return null;
  const nota = (params.notes ?? '').trim();
  return [
    'appt',
    params.appointmentId,
    params.tipo,
    params.inventoryId,
    String(round3(params.qty)),
    hashCurto(nota),
  ].join(':');
}

export function validarMovimentacao(body: any): ResultadoValidacao<MovimentacaoValidada> {
  const inventoryId = body?.inventory_id ?? body?.inventoryId;
  if (!ehUuid(inventoryId)) {
    return { ok: false, erro: 'Produto de estoque inválido.', status: 400, code: 'INVALID_INVENTORY' };
  }
  const tipo = String(body?.type ?? body?.tipo ?? '').trim().toUpperCase();
  if (!(TIPOS_MOVIMENTACAO as readonly string[]).includes(tipo)) {
    return { ok: false, erro: 'Tipo de movimentação inválido.', status: 400, code: 'INVALID_TYPE' };
  }
  const qtyBruta = numeroFinito(body?.qty ?? body?.quantidade);
  if (qtyBruta === null || qtyBruta <= 0 || qtyBruta > 1_000_000) {
    return { ok: false, erro: 'Quantidade da movimentação inválida.', status: 400, code: 'INVALID_QTY' };
  }
  const appointmentIdRaw = body?.appointment_id ?? body?.appointmentId ?? null;
  if (appointmentIdRaw != null && appointmentIdRaw !== '' && !ehUuid(appointmentIdRaw)) {
    return { ok: false, erro: 'Agendamento inválido.', status: 400, code: 'INVALID_APPOINTMENT' };
  }
  const unitCostRaw = body?.unit_cost ?? body?.unitCost ?? null;
  const unitCost = unitCostRaw == null ? null : numeroFinito(unitCostRaw);
  if (unitCostRaw != null && (unitCost === null || unitCost < 0)) {
    return { ok: false, erro: 'Custo unitário inválido.', status: 400, code: 'INVALID_UNIT_COST' };
  }
  const notes = typeof body?.notes === 'string' ? body.notes.trim().slice(0, 500) || null : null;
  const motivo =
    typeof body?.motivo === 'string' ? body.motivo.trim().slice(0, 500) || null : null;
  const permitirSaldoNegativo =
    body?.permitir_saldo_negativo === true || body?.permitirSaldoNegativo === true;
  if (permitirSaldoNegativo && !motivo && !notes) {
    return {
      ok: false,
      erro: 'Baixa acima do saldo exige motivo registrado.',
      status: 400,
      code: 'MOTIVO_OBRIGATORIO',
    };
  }
  const qty = round3(qtyBruta);
  const appointmentId = appointmentIdRaw ? String(appointmentIdRaw) : null;
  return {
    ok: true,
    valor: {
      inventoryId,
      tipo: tipo as TipoMovimentacao,
      qty,
      appointmentId,
      notes,
      unitCost: unitCost === null ? null : round2(unitCost),
      motivo,
      permitirSaldoNegativo,
      idempotencyKey: chaveIdempotenciaMovimentacao({
        explicita:
          typeof body?.idempotency_key === 'string'
            ? body.idempotency_key
            : typeof body?.idempotencyKey === 'string'
              ? body.idempotencyKey
              : null,
        appointmentId,
        inventoryId,
        tipo: tipo as TipoMovimentacao,
        qty,
        notes,
      }),
    },
  };
}

/**
 * Saldo após a movimentação, ou erro quando a saída passa do saldo sem
 * override explícito com motivo. Não clampa em zero escondendo falta:
 * ou bloqueia (409 p/ gestão registrar a entrada e reexecutar), ou o
 * override assume saldo negativo verdadeiro e auditável.
 */
export function aplicarSaldo(
  saldoAtual: number,
  tipo: TipoMovimentacao,
  qty: number,
  permitirSaldoNegativo: boolean
): ResultadoValidacao<{ novoSaldo: number; delta: number }> {
  const delta = deltaMovimentacao(tipo, qty);
  const novoSaldo = round3(saldoAtual + delta);
  if (delta < 0 && novoSaldo < 0 && !permitirSaldoNegativo) {
    return {
      ok: false,
      erro: `Saldo insuficiente: disponível ${round3(saldoAtual)}, baixa de ${round3(qty)}. Registre a entrada do produto e reexecute.`,
      status: 409,
      code: 'SALDO_INSUFICIENTE',
    };
  }
  return { ok: true, valor: { novoSaldo, delta } };
}

// ── Produto do estoque: allowlist anti mass-assignment ──────────────────

export const UNIDADES_ESTOQUE = ['g', 'ml', 'un', 'kg', 'l', 'pct'] as const;

/** Campos descritivos que o cadastro pode gravar direto. */
const CAMPOS_DESCRITIVOS = [
  'name',
  'brand',
  'category',
  'unit',
  'stock_alert_qty',
  'allow_sale',
  'allow_procedure_use',
  'active',
  'image_url',
  'notes',
  'points_cost',
] as const;

/** Saldo e preço: NUNCA direto — só via movimentação com trilha. */
export const CAMPOS_SALDO_PRECO = [
  'stock_qty',
  'cost_price',
  'sale_price',
  'price_per_gram',
] as const;

export interface ProdutoEstoqueSanitizado {
  /** Só campos da allowlist, já validados/normalizados. */
  descritivo: Record<string, unknown>;
  /** Saldo/preço pedidos no corpo (para converter em movimentação). */
  saldoPreco: Partial<Record<(typeof CAMPOS_SALDO_PRECO)[number], number | null>>;
  /** Campos fora da allowlist que foram descartados (mass assignment). */
  descartados: string[];
  motivo: string | null;
}

function textoOuNull(v: unknown, max: number): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== 'string') return undefined;
  return v.trim().slice(0, max) || null;
}

export function sanitizarProdutoEstoque(
  body: any,
  opts: { criando: boolean }
): ResultadoValidacao<ProdutoEstoqueSanitizado> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, erro: 'Corpo inválido.', status: 400 };
  }
  const descartados: string[] = [];
  const descritivo: Record<string, unknown> = {};
  const saldoPreco: ProdutoEstoqueSanitizado['saldoPreco'] = {};

  for (const chave of Object.keys(body)) {
    if (chave === 'id' || chave === 'motivo') continue;
    if ((CAMPOS_SALDO_PRECO as readonly string[]).includes(chave)) {
      const bruto = body[chave];
      if (bruto === undefined) continue;
      if (bruto === null) {
        // sale_price/price_per_gram anuláveis; saldo/custo não.
        if (chave === 'sale_price' || chave === 'price_per_gram') saldoPreco[chave] = null;
        else return { ok: false, erro: `Campo ${chave} não pode ser nulo.`, status: 400 };
        continue;
      }
      const n = numeroFinito(bruto);
      if (n === null || n < 0 || n > 10_000_000) {
        return { ok: false, erro: `Valor inválido para ${chave}.`, status: 400 };
      }
      saldoPreco[chave as (typeof CAMPOS_SALDO_PRECO)[number]] = round3(n);
      continue;
    }
    if (!(CAMPOS_DESCRITIVOS as readonly string[]).includes(chave)) {
      descartados.push(chave);
    }
  }

  if (body.name !== undefined || opts.criando) {
    const name = textoOuNull(body.name, 200);
    if (!name) return { ok: false, erro: 'Nome do produto é obrigatório.', status: 400 };
    descritivo.name = name;
  }
  const brand = textoOuNull(body.brand, 120);
  if (brand !== undefined) descritivo.brand = brand;
  const category = textoOuNull(body.category, 80);
  if (category !== undefined) descritivo.category = category || 'Geral';
  if (body.unit !== undefined) {
    const unit = String(body.unit ?? '').trim().toLowerCase();
    if (!(UNIDADES_ESTOQUE as readonly string[]).includes(unit)) {
      return { ok: false, erro: 'Unidade inválida (use g, ml, un, kg, l ou pct).', status: 400 };
    }
    descritivo.unit = unit;
  } else if (opts.criando) {
    descritivo.unit = 'g';
  }
  if (body.stock_alert_qty !== undefined) {
    if (body.stock_alert_qty === null) descritivo.stock_alert_qty = null;
    else {
      const n = numeroFinito(body.stock_alert_qty);
      if (n === null || n < 0) return { ok: false, erro: 'Estoque de alerta inválido.', status: 400 };
      descritivo.stock_alert_qty = round3(n);
    }
  }
  for (const campo of ['allow_sale', 'allow_procedure_use', 'active'] as const) {
    if (body[campo] !== undefined) {
      if (typeof body[campo] !== 'boolean') {
        return { ok: false, erro: `Campo ${campo} deve ser verdadeiro/falso.`, status: 400 };
      }
      descritivo[campo] = body[campo];
    }
  }
  const imageUrl = textoOuNull(body.image_url, 2000);
  if (imageUrl !== undefined) {
    if (imageUrl !== null && !/^(https?:\/\/|\/)/i.test(imageUrl)) {
      return { ok: false, erro: 'URL da imagem inválida.', status: 400 };
    }
    descritivo.image_url = imageUrl;
  }
  const notes = textoOuNull(body.notes, 1000);
  if (notes !== undefined) descritivo.notes = notes;
  if (body.points_cost !== undefined) {
    if (body.points_cost === null) descritivo.points_cost = null;
    else {
      const n = numeroFinito(body.points_cost);
      if (n === null || n < 0 || !Number.isInteger(n)) {
        return { ok: false, erro: 'Custo em pontos inválido.', status: 400 };
      }
      descritivo.points_cost = n;
    }
  }

  const motivo =
    typeof body.motivo === 'string' ? body.motivo.trim().slice(0, 500) || null : null;
  return { ok: true, valor: { descritivo, saldoPreco, descartados, motivo } };
}

/**
 * Diferenças de saldo/preço entre o gravado e o pedido no cadastro.
 * Saldo vira movimentação do delta; preço vira movimentação de trilha
 * (qty 0) — quem/quando/motivo ficam em salon_inventory_movements.
 */
export function diferencasSaldoPreco(
  atual: Record<string, unknown> | null,
  pedido: ProdutoEstoqueSanitizado['saldoPreco']
): {
  deltaSaldo: number;
  precosAlterados: Array<{ campo: string; de: number | null; para: number | null }>;
} {
  const saldoAtual = atual ? Number(atual.stock_qty ?? 0) : 0;
  const deltaSaldo =
    pedido.stock_qty != null ? round3(pedido.stock_qty - saldoAtual) : 0;
  const precosAlterados: Array<{ campo: string; de: number | null; para: number | null }> = [];
  for (const campo of ['cost_price', 'sale_price', 'price_per_gram'] as const) {
    if (!(campo in pedido)) continue;
    const para = pedido[campo] ?? null;
    const deBruto = atual?.[campo];
    const de = deBruto == null ? null : round3(Number(deBruto));
    const paraRound = para == null ? null : round3(para);
    if (de !== paraRound) precosAlterados.push({ campo, de, para: paraRound });
  }
  return { deltaSaldo, precosAlterados };
}

// ── Loja: saldo reservado / disponível ──────────────────────────────────

/**
 * Disponível p/ venda na loja de um produto vinculado ao salão:
 * saldo do salão (unidades inteiras) MENOS o reservado em pedidos
 * PENDING_PAYMENT. O sync antigo sobrescrevia products.stock_quantity
 * com o saldo cheio do salão e ressuscitava unidade já reservada
 * (oversell). Nunca negativo.
 */
export function estoqueDisponivelLoja(saldoSalao: number, reservadoPendente: number): number {
  const saldo = Math.floor(Number(saldoSalao) || 0);
  const reservado = Math.max(0, Math.floor(Number(reservadoPendente) || 0));
  return Math.max(0, saldo - reservado);
}

/** Pedido pendente expirou? (abandono: reserva volta p/ prateleira) */
export function pedidoPendenteExpirado(
  criadoEmIso: string,
  agoraMs: number,
  limiteHoras: number
): boolean {
  const criado = new Date(criadoEmIso).getTime();
  if (!Number.isFinite(criado)) return false;
  return agoraMs - criado >= limiteHoras * 3_600_000;
}

// ── Caixa ────────────────────────────────────────────────────────────────

export const TIPOS_TRANSACAO_CAIXA = ['INCOME', 'EXPENSE'] as const;
export const CATEGORIAS_CAIXA = [
  'PAYROLL',
  'MAINTENANCE',
  'SUPPLIES',
  'BILLS',
  'OTHER',
  'SERVICE',
  'PRODUCT',
  'COMMISSION',
] as const;
export const METODOS_CAIXA = [
  'DINHEIRO',
  'PIX',
  'CARTAO',
  'CARTAO_CREDITO',
  'CARTAO_DEBITO',
  'TRANSFERENCIA',
  'BOLETO',
  'OUTRO',
] as const;
export const STATUS_TRANSACAO_CAIXA = ['PAID', 'PENDING'] as const;

const MAX_VALOR_CAIXA = 1_000_000;

/** Valor monetário do caixa: finito, sem NaN, dentro de faixa sã. */
export function validarValorCaixa(
  v: unknown,
  opts: { permitirZero: boolean; rotulo: string }
): ResultadoValidacao<number> {
  const n = numeroFinito(v);
  if (n === null) {
    return { ok: false, erro: `${opts.rotulo}: informe um valor numérico válido.`, status: 400 };
  }
  const valor = round2(n);
  if (valor < 0 || (!opts.permitirZero && valor === 0) || valor > MAX_VALOR_CAIXA) {
    return {
      ok: false,
      erro: opts.permitirZero
        ? `${opts.rotulo}: valor não pode ser negativo.`
        : `${opts.rotulo}: valor deve ser maior que zero.`,
      status: 400,
    };
  }
  return { ok: true, valor };
}

export interface TransacaoCaixaValidada {
  caixaId: string;
  type: (typeof TIPOS_TRANSACAO_CAIXA)[number];
  category: (typeof CATEGORIAS_CAIXA)[number];
  description: string;
  amount: number;
  paymentMethod: (typeof METODOS_CAIXA)[number];
  status: (typeof STATUS_TRANSACAO_CAIXA)[number];
  idempotencyKey: string | null;
}

export function validarTransacaoCaixa(body: any): ResultadoValidacao<TransacaoCaixaValidada> {
  const caixaId = body?.caixa_id ?? body?.caixaId;
  if (!ehUuid(caixaId)) {
    return { ok: false, erro: 'caixa_id inválido.', status: 400, code: 'INVALID_CAIXA' };
  }
  const type = String(body?.type ?? '').trim().toUpperCase();
  if (!(TIPOS_TRANSACAO_CAIXA as readonly string[]).includes(type)) {
    return { ok: false, erro: 'Tipo de lançamento inválido (INCOME ou EXPENSE).', status: 400 };
  }
  const category = String(body?.category ?? 'OTHER').trim().toUpperCase();
  if (!(CATEGORIAS_CAIXA as readonly string[]).includes(category)) {
    return { ok: false, erro: 'Categoria de lançamento inválida.', status: 400 };
  }
  const description =
    typeof body?.description === 'string' ? body.description.trim().slice(0, 500) : '';
  if (!description) {
    return { ok: false, erro: 'Descrição do lançamento é obrigatória.', status: 400 };
  }
  const amount = validarValorCaixa(body?.amount, { permitirZero: false, rotulo: 'Valor da transação' });
  if (!amount.ok) return amount;
  const paymentMethod = String(body?.payment_method ?? body?.paymentMethod ?? 'DINHEIRO')
    .trim()
    .toUpperCase();
  if (!(METODOS_CAIXA as readonly string[]).includes(paymentMethod)) {
    return { ok: false, erro: 'Forma de pagamento inválida.', status: 400 };
  }
  const status = String(body?.status ?? 'PAID').trim().toUpperCase();
  if (!(STATUS_TRANSACAO_CAIXA as readonly string[]).includes(status)) {
    return { ok: false, erro: 'Status do lançamento inválido.', status: 400 };
  }
  const chaveBruta = body?.idempotency_key ?? body?.idempotencyKey ?? body?.referencia ?? null;
  const idempotencyKey =
    typeof chaveBruta === 'string' && chaveBruta.trim()
      ? chaveBruta.trim().slice(0, 200)
      : null;
  return {
    ok: true,
    valor: {
      caixaId,
      type: type as TransacaoCaixaValidada['type'],
      category: category as TransacaoCaixaValidada['category'],
      description,
      amount: amount.valor,
      paymentMethod: paymentMethod as TransacaoCaixaValidada['paymentMethod'],
      status: status as TransacaoCaixaValidada['status'],
      idempotencyKey,
    },
  };
}

/** Saldo físico esperado do caixa (só DINHEIRO PAID entra no caixa). */
export function saldoEsperadoCaixa(
  openingBalance: number,
  transacoes: Array<{ type?: string; amount?: unknown; payment_method?: string; status?: string }>
): number {
  let saldo = Number(openingBalance) || 0;
  for (const t of transacoes) {
    if (String(t.payment_method ?? 'DINHEIRO').toUpperCase() !== 'DINHEIRO') continue;
    if (String(t.status ?? 'PAID').toUpperCase() !== 'PAID') continue;
    const valor = Number(t.amount) || 0;
    if (t.type === 'INCOME') saldo += valor;
    else if (t.type === 'EXPENSE') saldo -= valor;
  }
  return round2(saldo);
}
