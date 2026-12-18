/**
 * Comissão no servidor (fase 4B) — fonte única de cálculo e gravação.
 *
 * Antes, o navegador calculava e inseria direto em salon_commissions
 * (criarComissao/sincronizarComissoesDoAgendamento em lib/supabase-queries.ts),
 * com fórmulas divergentes entre pré-fechamento (CheckoutModal: total geral
 * menos taxa da maquininha, só titular, sem insumos) e gestão
 * (app/admin/pagamentos). A fórmula da GESTÃO vira a única:
 *
 *   base do serviço  = max(0, (total cobrado − produtos vendidos) − insumos)
 *   comissão serviço = base × pct / 100
 *     pct = regra específica (profissional+serviço)
 *           ?? regra geral do profissional (service_id null)
 *           ?? salon_professionals.comissao_padrao
 *           ?? 50 (fallback histórico da gestão)
 *   split            = comissão do procedimento dividida em partes iguais
 *                      entre titular e auxiliares (comanda multi: auxiliares
 *                      dividem só o 1º procedimento do titular, como na gestão)
 *   Agnaldo cede     = se agnaldo_recebe_comissao === false, a parte dele é
 *                      redistribuída entre os demais participantes
 *   comissão produto = subtotal do produto × pctProduto / 100
 *     pctProduto = salon_professionals.product_commission_pct (> 0)
 *                  ?? 10 (PCT_COMISSAO_PRODUTO_PADRAO, padrão já usado em
 *                     mapProfissional/agenda/pagamentos/meu-painel)
 *   taxa maquininha  = NÃO deduz da base (a gestão nunca deduziu; o toggle
 *                      "descontar taxa" só afetava o caminho divergente do
 *                      CheckoutModal/balcão). A taxa define o vencimento das
 *                      parcelas (D+n da regra em payment_fees; crédito sem
 *                      regra = D+30, débito = D+1) e fica registrada na nota
 *                      da parcela. Sem regra cadastrada, nenhuma taxa é
 *                      inventada (valor 0 na nota).
 *
 * Gravação só após a confirmação da gestão (financial_status CONFIRMED, ou
 * legado COMPLETED + payment_method sem status financeiro). Em
 * PENDING_CONFIRMATION (pré-fechamento da secretaria/profissional) o retorno
 * é só PRÉVIA calculada — nenhuma comissão pagável nasce antes da conferência.
 *
 * Idempotência: uma comissão por (appointment_id, professional_id) — índice
 * único parcial em sql_scripts/02_studio/
 * supabase_migration_comissoes_idempotencia_fase4.sql. Re-sincronizar
 * atualiza a comissão PENDING existente (sem duplicar, id estável), preserva
 * PAID/PARTIAL e remove PENDING de profissional que saiu do cálculo. Erro em
 * parcela é erro retornado (nada de ok silencioso); conflito 23505 é tratado
 * como "já existe" e cai no caminho de atualização/preservação.
 *
 * Comissão de balcão (venda avulsa no estoque) usa appointment_id NULL +
 * external_ref 'balcao:<vendaRef>' (chave de idempotência gerada pelo cliente
 * uma vez por venda e reutilizada em retry). O appointment_id sintético
 * antigo ('venda-balcao-<timestamp>') nunca gravava: não é UUID nem existe em
 * salon_appointments (FK) — e o pct 0 retornava ok sem criar.
 */
import { hojeBRT, somarDias } from './data-brt';
import { getSupabaseServiceClient } from '@/lib/supabase/server';

export const PCT_COMISSAO_PRODUTO_PADRAO = 10;
export const PCT_COMISSAO_SERVICO_PADRAO = 50;

export class ComissaoError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

type Row = Record<string, any>;
type Admin = Awaited<ReturnType<typeof getSupabaseServiceClient>>;

const round2 = (v: number) => Number(v.toFixed(2));
const num = (v: any, fallback = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

export type MetodoPagamento = 'DINHEIRO' | 'PIX' | 'DEBITO' | 'CREDITO' | 'BOLETO';

export function normalizarMetodo(metodo: any): MetodoPagamento {
  const m = String(metodo || 'DINHEIRO').toUpperCase();
  if (m.includes('CREDITO') || m.includes('CRÉDITO')) return 'CREDITO';
  if (m.includes('DEBITO') || m.includes('DÉBITO')) return 'DEBITO';
  if (m.includes('PIX')) return 'PIX';
  if (m.includes('BOLETO')) return 'BOLETO';
  return 'DINHEIRO'; // inclui PACOTE/UNIFICADO legado
}

interface TaxaInfo {
  regraNome: string | null;
  feePercentage: number;
  valorTaxa: number;
  daysToReceive: number;
}

/** Taxa vigente em payment_fees (só vencimento/nota). Erro de leitura lança. */
async function buscarTaxa(admin: Admin, metodo: MetodoPagamento, parcelas: number, total: number): Promise<TaxaInfo> {
  const diasPadrao = metodo === 'CREDITO' ? 30 : metodo === 'DEBITO' ? 1 : 0;
  if (metodo === 'DINHEIRO') {
    return { regraNome: 'Dinheiro', feePercentage: 0, valorTaxa: 0, daysToReceive: 0 };
  }
  const { data, error } = await admin
    .from('payment_fees')
    .select('*')
    .eq('active', true);
  if (error) {
    throw new ComissaoError(`Erro ao ler taxas de pagamento (payment_fees): ${error.message}`, 500);
  }
  const ativas: Row[] = data ?? [];
  let matched: Row | undefined;
  if (metodo === 'PIX') matched = ativas.find(t => t.payment_type === 'pix');
  else if (metodo === 'DEBITO') matched = ativas.find(t => t.payment_type === 'debito');
  else if (metodo === 'BOLETO') matched = ativas.find(t => t.payment_type === 'boleto');
  else if (metodo === 'CREDITO') {
    const creditos = ativas.filter(t => t.payment_type === 'credito');
    matched = parcelas > 1
      ? creditos.find(t => /parcel/i.test(String(t.name || '')))
        || [...creditos].sort((a, b) => num(b.fee_percentage) - num(a.fee_percentage))[0]
      : creditos.find(t => /vista/i.test(String(t.name || ''))) || creditos[0];
  }
  if (!matched) {
    // Sem regra cadastrada não se inventa taxa (antes havia % fictícios).
    return { regraNome: null, feePercentage: 0, valorTaxa: 0, daysToReceive: diasPadrao };
  }
  const feePercentage = num(matched.fee_percentage);
  const valorTaxa = round2(total * (feePercentage / 100) + num(matched.fee_fixed));
  return {
    regraNome: String(matched.name || metodo),
    feePercentage,
    valorTaxa,
    daysToReceive: matched.days_to_receive != null ? num(matched.days_to_receive) : diasPadrao,
  };
}

function montarParcelas(params: {
  commissionId: string;
  totalComissao: number;
  numParcelas: number;
  metodo: MetodoPagamento;
  dataBase: string; // YYYY-MM-DD
  taxa: TaxaInfo;
  notes?: string | null;
}) {
  const { commissionId, totalComissao, numParcelas, metodo, dataBase, taxa } = params;
  const valorParcela = round2(totalComissao / numParcelas);
  const noteTaxa = taxa.valorTaxa > 0
    ? `Taxa ${taxa.regraNome} (${taxa.feePercentage}% = -${taxa.valorTaxa.toFixed(2)}) registrada, sem dedução da base (serviço − insumos)`
    : null;
  const finalNote = [params.notes, noteTaxa].filter(Boolean).join(' | ') || null;

  return Array.from({ length: numParcelas }, (_, i) => {
    // Datas só-dia em BRT/texto puro (fase 5): sem virar o dia pelo UTC.
    let dueDate = dataBase;
    if (metodo === 'CREDITO') {
      const dias = taxa.daysToReceive > 0 ? taxa.daysToReceive : 30;
      dueDate = somarDias(dataBase, dias * (i + 1));
    } else if (metodo === 'DEBITO' || metodo === 'BOLETO') {
      dueDate = somarDias(dataBase, taxa.daysToReceive);
    } else if (i > 0) {
      const [ano, mes, dia] = dataBase.split('-').map(Number);
      const totalMes = (mes - 1) + i;
      const anoAlvo = ano + Math.floor(totalMes / 12);
      const mesAlvo = (totalMes % 12) + 1;
      const ultimoDia = new Date(Date.UTC(anoAlvo, mesAlvo, 0)).getUTCDate();
      dueDate = `${anoAlvo}-${String(mesAlvo).padStart(2, '0')}-${String(Math.min(dia, ultimoDia)).padStart(2, '0')}`;
    }
    return {
      commission_id: commissionId,
      installment_number: i + 1,
      amount: i === numParcelas - 1
        ? round2(totalComissao - valorParcela * (numParcelas - 1))
        : valorParcela,
      due_date: dueDate,
      status: 'PENDING',
      notes: finalNote,
    };
  });
}

export interface ResultadoGravacao {
  commissionId: string;
  preservada: boolean; // já paga/parcial: não foi alterada
  criada: boolean;
}

/**
 * Grava (ou atualiza) uma comissão + parcelas de forma idempotente.
 * Chave: (appointment_id, professional_id) ou external_ref (balcão).
 * Sem chave (vale/saque), cada chamada é um lançamento novo intencional.
 */
async function gravarComissao(admin: Admin, params: {
  appointmentId: string | null;
  externalRef: string | null;
  professionalId: string;
  totalAmount: number;
  commissionPct: number;
  totalComissao: number;
  metodo: MetodoPagamento;
  numParcelas: number;
  dataBase: string;
  taxa: TaxaInfo;
  notes?: string | null;
}): Promise<ResultadoGravacao> {
  const row: Row = {
    appointment_id: params.appointmentId,
    professional_id: params.professionalId,
    total_amount: params.totalAmount,
    commission_pct: params.commissionPct,
    total_commission: params.totalComissao,
    installments: params.numParcelas,
    payment_method: params.metodo,
    status: 'PENDING',
  };
  // external_ref só entra no payload quando usado (balcão): a coluna vem da
  // migration da fase 4; sincronização de agendamento não depende dela.
  if (params.externalRef) row.external_ref = params.externalRef;

  const buscarExistente = async (): Promise<Row | null> => {
    if (params.appointmentId) {
      const { data, error } = await admin
        .from('salon_commissions')
        .select('id, status')
        .eq('appointment_id', params.appointmentId)
        .eq('professional_id', params.professionalId)
        .order('created_at', { ascending: true })
        .limit(1)
        .maybeSingle();
      if (error) throw new ComissaoError(`Erro ao verificar comissão existente: ${error.message}`, 500);
      return data ?? null;
    }
    if (params.externalRef) {
      const { data, error } = await admin
        .from('salon_commissions')
        .select('id, status')
        .eq('external_ref', params.externalRef)
        .limit(1)
        .maybeSingle();
      if (error) {
        throw new ComissaoError(
          `Erro ao verificar comissão de balcão existente (a migration de idempotência da fase 4 já foi aplicada?): ${error.message}`,
          500
        );
      }
      return data ?? null;
    }
    return null;
  };

  const atualizarExistente = async (existente: Row): Promise<ResultadoGravacao> => {
    if (existente.status === 'PAID' || existente.status === 'PARTIAL') {
      return { commissionId: existente.id, preservada: true, criada: false };
    }
    // Parcela já paga com comissão ainda PENDING = inconsistência: preserva.
    const { data: parcelasAtuais, error: parcErr } = await admin
      .from('salon_commission_installments')
      .select('id, status')
      .eq('commission_id', existente.id);
    if (parcErr) throw new ComissaoError(`Erro ao ler parcelas existentes: ${parcErr.message}`, 500);
    if ((parcelasAtuais ?? []).some((p: Row) => p.status === 'PAID')) {
      return { commissionId: existente.id, preservada: true, criada: false };
    }

    const { error: updErr } = await admin
      .from('salon_commissions')
      .update(row)
      .eq('id', existente.id)
      .eq('status', 'PENDING');
    if (updErr) throw new ComissaoError(`Erro ao atualizar comissão: ${updErr.message}`, 500);

    const { error: delErr } = await admin
      .from('salon_commission_installments')
      .delete()
      .eq('commission_id', existente.id);
    if (delErr) throw new ComissaoError(`Erro ao substituir parcelas da comissão: ${delErr.message}`, 500);

    const { error: insErr } = await admin
      .from('salon_commission_installments')
      .insert(montarParcelas({ ...params, commissionId: existente.id }));
    if (insErr) {
      // Comissão fica sem parcelas; re-sincronizar (idempotente) corrige.
      throw new ComissaoError(`Erro ao gravar parcelas da comissão: ${insErr.message}`, 500);
    }
    return { commissionId: existente.id, preservada: false, criada: false };
  };

  const existente = await buscarExistente();
  if (existente) return atualizarExistente(existente);

  const { data: criada, error: comErr } = await admin
    .from('salon_commissions')
    .insert(row)
    .select('id')
    .single();
  if (comErr || !criada?.id) {
    // Corrida com outra sincronização: o índice único barrou a duplicata.
    if (comErr?.code === '23505') {
      const vencedor = await buscarExistente();
      if (vencedor) return atualizarExistente(vencedor);
    }
    throw new ComissaoError(`Erro ao gravar comissão: ${comErr?.message || 'sem retorno do banco'}`, 500);
  }

  const { error: parcErr } = await admin
    .from('salon_commission_installments')
    .insert(montarParcelas({ ...params, commissionId: criada.id }));
  if (parcErr) {
    // Sem parcela não há comissão pagável: desfaz e propaga o erro.
    await admin.from('salon_commissions').delete().eq('id', criada.id);
    throw new ComissaoError(`Erro ao gravar parcelas da comissão: ${parcErr.message}`, 500);
  }
  return { commissionId: criada.id, preservada: false, criada: true };
}

// ── Cálculo a partir do agendamento gravado no banco ─────────────────────

export interface ComissaoCalculada {
  professionalId: string;
  professionalName: string;
  valorServico: number;
  valorProduto: number;
  valorTotal: number;
  pctServico: number;
  pctProduto: number | null;
  notes: string;
  commissionId?: string;
  preservada?: boolean;
}

export interface ResultadoSincronizacao {
  previa: boolean;
  financialStatus: string;
  totalAmount: number;
  custoInsumos: number;
  totalProdutos: number;
  comissoes: ComissaoCalculada[];
  removidas: number;
}

interface CalculoAgendamento {
  appt: Row;
  confirmado: boolean;
  financialStatus: string;
  envolvidos: string[];
  metodo: MetodoPagamento;
  numParcelas: number;
  dataBase: string;
  totalAmount: number;
  custoInsumos: number;
  totalProdutos: number;
  calculadas: ComissaoCalculada[];
}

async function calcularComissoesAgendamento(admin: Admin, appointmentId: string): Promise<CalculoAgendamento> {
  const { data: appt, error: apptErr } = await admin
    .from('salon_appointments')
    .select('*')
    .eq('id', appointmentId)
    .maybeSingle();
  if (apptErr) throw new ComissaoError(`Erro ao ler agendamento: ${apptErr.message}`, 500);
  if (!appt) throw new ComissaoError('Agendamento não encontrado', 404);

  const rawSubs: any[] = Array.isArray(appt.sub_services) ? appt.sub_services : [];
  const meta: Row = rawSubs.find((s: any) => s?._meta) || {};
  const comanda: Row = meta.comanda_unificada || {};

  if (meta.unificado_em_id) {
    throw new ComissaoError(
      'Agendamento unificado em outra comanda: a comissão é gerada no agendamento principal',
      409
    );
  }

  // Status financeiro: mesma leitura de mapAgendamento (lib/supabase-queries).
  let financialStatus = 'PENDING_CONFIRMATION';
  if (appt.financial_status === 'CONFIRMED' || meta.financial_status === 'CONFIRMED') {
    financialStatus = 'CONFIRMED';
  } else if (appt.financial_status === 'PENDING_CONFIRMATION' || meta.financial_status === 'PENDING_CONFIRMATION') {
    financialStatus = 'PENDING_CONFIRMATION';
  } else if (appt.payment_method && appt.status === 'COMPLETED') {
    financialStatus = 'CONFIRMED'; // legado sem status financeiro
  }
  const confirmado = financialStatus === 'CONFIRMED';

  const auxiliares: string[] = (Array.isArray(appt.assistant_ids) && appt.assistant_ids.length > 0
    ? appt.assistant_ids
    : (Array.isArray(meta.auxiliares_ids) ? meta.auxiliares_ids : []))
    .filter((id: any) => id && id !== appt.professional_id);

  const procedimentos: Row[] = Array.isArray(comanda.procedimentos) ? comanda.procedimentos : [];

  // Produtos vendidos: comanda unificada; fallback itens da comanda digital
  // (fechamentos antigos do CheckoutModal não gravavam comanda_unificada).
  let produtos: Array<{ vendedorId: string; subtotal: number }> = [];
  const produtosComanda: Row[] = (Array.isArray(comanda.produtos_venda) && comanda.produtos_venda.length > 0)
    ? comanda.produtos_venda
    : (Array.isArray(comanda.produtos_comprados) ? comanda.produtos_comprados : []);
  if (produtosComanda.length > 0) {
    produtos = produtosComanda.map((p: Row) => ({
      vendedorId: p.profissional_id || appt.professional_id,
      subtotal: round2(num(p.preco ?? p.preco_unitario) * num(p.qty ?? p.quantidade, 1)),
    }));
  } else {
    const { data: itens, error: itensErr } = await admin
      .from('salon_appointment_items')
      .select('*')
      .eq('appointment_id', appointmentId)
      .eq('type', 'PRODUTO');
    if (itensErr) throw new ComissaoError(`Erro ao ler itens da comanda: ${itensErr.message}`, 500);
    const vendedores: Row = meta.produtos_vendedores || {};
    produtos = (itens ?? []).map((i: Row) => ({
      vendedorId: vendedores[i.inventory_id]?.profissional_id || i.profissional_id || i.professional_id || appt.professional_id,
      subtotal: round2(num(i.price) * num(i.qty, 1)),
    }));
  }
  const totalProdutos = round2(produtos.reduce((acc, p) => acc + p.subtotal, 0));

  // Insumos: maior valor entre declarado e soma detalhada (como
  // obterInsumosAtendimento da gestão; o demonstrativo usava ?? e perdia o
  // total_insumos quando product_cost era 0).
  const somaInsumos = (lista: any) => Array.isArray(lista)
    ? round2(lista.reduce((acc: number, ins: Row) => acc + num(
        ins.custo_total ?? num(ins.qty_used ?? ins.quantidade, 1) * num(ins.price_per_gram ?? ins.custo_unitario)
      ), 0))
    : 0;
  const custoInsumos = Math.max(
    num(appt.product_cost),
    num(meta.product_cost),
    num(comanda.total_insumos),
    somaInsumos(meta.insumos_procedimento),
    somaInsumos(comanda.insumos)
  );

  // Total cobrado: total_amount gravado no fechamento (inclui desconto
  // global/valor manual da gestão); fallback procedimentos + produtos;
  // último fallback preço do serviço.
  let totalAmount = num(appt.total_amount);
  if (!(totalAmount > 0)) {
    const somaProcs = procedimentos.reduce(
      (acc, p) => acc + num(p.valor_final ?? num(p.preco_tabela) - num(p.desconto_valor)), 0
    );
    totalAmount = round2(somaProcs + totalProdutos);
  }
  if (!(totalAmount > 0) && appt.service_id) {
    const { data: servico, error: servErr } = await admin
      .from('salon_services')
      .select('price')
      .eq('id', appt.service_id)
      .maybeSingle();
    if (servErr) throw new ComissaoError(`Erro ao ler serviço: ${servErr.message}`, 500);
    totalAmount = num(servico?.price);
  }
  totalAmount = round2(totalAmount);

  const envolvidos = Array.from(new Set([
    appt.professional_id,
    ...auxiliares,
    ...procedimentos.map(p => p.profissional_id).filter(Boolean),
    ...produtos.map(p => p.vendedorId).filter(Boolean),
  ])) as string[];

  const [{ data: profs, error: profErr }, { data: regras, error: regrasErr }] = await Promise.all([
    admin.from('salon_professionals').select('*').in('id', envolvidos),
    admin.from('salon_commission_rules').select('*').eq('active', true).in('professional_id', envolvidos),
  ]);
  if (profErr) throw new ComissaoError(`Erro ao ler profissionais: ${profErr.message}`, 500);
  if (regrasErr) throw new ComissaoError(`Erro ao ler regras de comissão: ${regrasErr.message}`, 500);
  const profMap = new Map<string, Row>((profs ?? []).map((p: Row) => [p.id, p]));
  const regrasAtivas: Row[] = regras ?? [];

  const pctServico = (professionalId: string, serviceId: string | null): number => {
    const especifica = serviceId
      ? regrasAtivas.find(r => r.professional_id === professionalId && r.service_id === serviceId)
      : undefined;
    const geral = regrasAtivas.find(r => r.professional_id === professionalId && !r.service_id);
    const regra = especifica ?? geral;
    if (regra) return num(regra.commission_pct);
    const padrao = profMap.get(professionalId)?.comissao_padrao;
    return padrao != null ? num(padrao) : PCT_COMISSAO_SERVICO_PADRAO;
  };
  const pctProduto = (professionalId: string): number => {
    const pct = num(profMap.get(professionalId)?.product_commission_pct);
    return pct > 0 ? pct : PCT_COMISSAO_PRODUTO_PADRAO;
  };

  const agnaldoRecebe = meta.agnaldo_recebe_comissao !== false;
  const isAgnaldo = (id: string) =>
    String(profMap.get(id)?.name || '').toLowerCase().includes('agnaldo');

  const porProf = new Map<string, ComissaoCalculada>();
  const ensure = (professionalId: string): ComissaoCalculada => {
    let entry = porProf.get(professionalId);
    if (!entry) {
      entry = {
        professionalId,
        professionalName: String(profMap.get(professionalId)?.name || 'Profissional'),
        valorServico: 0,
        valorProduto: 0,
        valorTotal: 0,
        pctServico: 0,
        pctProduto: null,
        notes: '',
      };
      porProf.set(professionalId, entry);
    }
    return entry;
  };

  /**
   * Divide a comissão de um procedimento entre os participantes.
   * Se o Agnaldo cedeu, ele sai da divisão e os demais repartem o total
   * (sem ninguém sobrando, a comissão fica com o salão: valor 0).
   */
  const dividirProcedimento = (
    participantes: string[],
    comissaoTotal: number,
    pctBase: number
  ) => {
    const unicos = Array.from(new Set(participantes.filter(Boolean)));
    if (unicos.length === 0 || comissaoTotal <= 0) return;
    const cedeu = !agnaldoRecebe && unicos.some(isAgnaldo);
    const receptores = cedeu ? unicos.filter(id => !isAgnaldo(id)) : unicos;
    if (cedeu) {
      unicos.filter(isAgnaldo).forEach(id => ensure(id)); // aparece com 0 na prévia
    }
    if (receptores.length === 0) return;
    const valorPorPessoa = round2(comissaoTotal / receptores.length);
    receptores.forEach((id, idx) => {
      const valor = idx === 0
        ? round2(comissaoTotal - valorPorPessoa * (receptores.length - 1))
        : valorPorPessoa;
      const entry = ensure(id);
      entry.valorServico = round2(entry.valorServico + valor);
      // pct gravado segue a semântica do demonstrativo da gestão: fatia do
      // pct base; quem recebe a parte cedida mantém o pct base cheio.
      entry.pctServico = cedeu ? pctBase : round2(pctBase / receptores.length);
    });
  };

  if (procedimentos.length > 1) {
    // Comanda multi: comissão por procedimento (valor_final − insumos do
    // procedimento). Insumo não alocado em nenhum procedimento (comanda da
    // agenda não grava insumos_custo) cai no 1º, como no meu-painel.
    const insumosAlocados = procedimentos.reduce((acc, p) => acc + num(p.insumos_custo), 0);
    const insumosRestantes = Math.max(0, round2(custoInsumos - insumosAlocados));
    procedimentos.forEach((proc, idx) => {
      const titularProc = proc.profissional_id || appt.professional_id;
      const valorProc = num(proc.valor_final ?? num(proc.preco_tabela) - num(proc.desconto_valor));
      const insProc = num(proc.insumos_custo) + (idx === 0 ? insumosRestantes : 0);
      const baseProc = Math.max(0, round2(valorProc - insProc));
      const pct = pctServico(titularProc, proc.servico_id || appt.service_id);
      const comissaoProc = round2(baseProc * pct / 100);
      const participantes = (idx === 0 && titularProc === appt.professional_id && auxiliares.length > 0)
        ? [titularProc, ...auxiliares]
        : [titularProc];
      dividirProcedimento(participantes, comissaoProc, pct);
    });
  } else {
    const valorServicoLiquido = Math.max(0, round2(totalAmount - totalProdutos));
    const baseLiquida = Math.max(0, round2(valorServicoLiquido - custoInsumos));
    const pct = pctServico(appt.professional_id, appt.service_id);
    const comissaoTotal = round2(baseLiquida * pct / 100);
    dividirProcedimento([appt.professional_id, ...auxiliares], comissaoTotal, pct);
    if (comissaoTotal <= 0) ensure(appt.professional_id);
  }

  // Comissão de venda de produtos (upsell/home care) para o vendedor.
  // comissao_pct/comissao_valor gravados na comanda pelo navegador são
  // ignorados: o pct vem do cadastro do profissional.
  produtos.forEach(prod => {
    if (prod.subtotal <= 0) return;
    const pct = pctProduto(prod.vendedorId);
    const entry = ensure(prod.vendedorId);
    entry.valorProduto = round2(entry.valorProduto + round2(prod.subtotal * pct / 100));
    entry.pctProduto = pct;
  });

  const calculadas = Array.from(porProf.values()).map(entry => {
    entry.valorTotal = round2(entry.valorServico + entry.valorProduto);
    const partes: string[] = [];
    if (entry.valorServico > 0) partes.push(`Serviço: R$ ${entry.valorServico.toFixed(2)}`);
    if (entry.valorProduto > 0) {
      partes.push(`Venda Produto (${entry.pctProduto ?? PCT_COMISSAO_PRODUTO_PADRAO}%): R$ ${entry.valorProduto.toFixed(2)}`);
    }
    if (partes.length === 0 && !agnaldoRecebe && isAgnaldo(entry.professionalId)) {
      partes.push('Cedeu a comissão para o(s) auxiliar(es)');
    }
    entry.notes = partes.join(' + ');
    return entry;
  });

  const metodo = normalizarMetodo(appt.payment_method);
  return {
    appt,
    confirmado,
    financialStatus,
    envolvidos,
    metodo,
    numParcelas: metodo === 'CREDITO' ? Math.max(1, num(appt.installments, 1)) : 1,
    dataBase: String(appt.date || hojeBRT()).slice(0, 10),
    totalAmount,
    custoInsumos,
    totalProdutos,
    calculadas,
  };
}

/**
 * Sincroniza as comissões do agendamento derivando tudo do banco.
 * - Pré-fechamento (não confirmado): retorna prévia, não grava nada.
 * - Confirmado: exige podeGravar (pagamentos write ou comissoes write,
 *   decidido na rota) e grava/atualiza de forma idempotente.
 * - verificarVinculoProfId: profissional/auxiliar só vê prévia de
 *   agendamento em que está envolvido.
 */
export async function sincronizarComissoesAgendamentoServer(
  appointmentId: string,
  opts: { podeGravar: boolean; verificarVinculoProfId?: string | null }
): Promise<ResultadoSincronizacao> {
  if (!appointmentId) throw new ComissaoError('agendamentoId é obrigatório', 400);
  const admin = await getSupabaseServiceClient();
  const calculo = await calcularComissoesAgendamento(admin, appointmentId);

  if (opts.verificarVinculoProfId && !calculo.envolvidos.includes(opts.verificarVinculoProfId)) {
    throw new ComissaoError('Acesso negado: profissional não envolvido neste agendamento', 403);
  }

  const resultado: ResultadoSincronizacao = {
    previa: !calculo.confirmado,
    financialStatus: calculo.financialStatus,
    totalAmount: calculo.totalAmount,
    custoInsumos: calculo.custoInsumos,
    totalProdutos: calculo.totalProdutos,
    comissoes: calculo.calculadas,
    removidas: 0,
  };
  if (!calculo.confirmado) return resultado;

  if (!opts.podeGravar) {
    throw new ComissaoError(
      'Acesso negado: gravar comissão exige permissão de escrita em Pagamentos ou Comissões',
      403
    );
  }

  const taxa = await buscarTaxa(admin, calculo.metodo, calculo.numParcelas, calculo.totalAmount);
  const aGravar = calculo.calculadas.filter(c => c.valorTotal > 0);

  for (const item of aGravar) {
    const gravacao = await gravarComissao(admin, {
      appointmentId,
      externalRef: null,
      professionalId: item.professionalId,
      totalAmount: calculo.totalAmount,
      commissionPct: item.valorServico > 0 ? item.pctServico : (item.pctProduto ?? PCT_COMISSAO_PRODUTO_PADRAO),
      totalComissao: item.valorTotal,
      metodo: calculo.metodo,
      numParcelas: calculo.numParcelas,
      dataBase: calculo.dataBase,
      taxa,
      notes: item.notes,
    });
    item.commissionId = gravacao.commissionId;
    item.preservada = gravacao.preservada;
  }

  // Profissional que saiu do cálculo (ou valor zerado na correção): remove a
  // comissão PENDING antiga para não ficar pagável órfã. PAID/PARTIAL fica.
  const { data: existentes, error: existErr } = await admin
    .from('salon_commissions')
    .select('id, professional_id, status')
    .eq('appointment_id', appointmentId);
  if (existErr) throw new ComissaoError(`Erro ao verificar comissões existentes: ${existErr.message}`, 500);
  // Válida é a comissão gravada/atualizada agora; qualquer outra PENDING do
  // agendamento é órfã ou duplicata antiga (pré-índice único).
  const idsValidos = new Set(aGravar.map(c => c.commissionId).filter(Boolean));
  const orfas = (existentes ?? []).filter(
    (c: Row) => c.status === 'PENDING' && !idsValidos.has(c.id)
  );
  for (const orfa of orfas) {
    const { data: parcelasOrfa, error: parcErr } = await admin
      .from('salon_commission_installments')
      .select('id, status')
      .eq('commission_id', orfa.id);
    if (parcErr) throw new ComissaoError(`Erro ao ler parcelas de comissão órfã: ${parcErr.message}`, 500);
    if ((parcelasOrfa ?? []).some((p: Row) => p.status === 'PAID')) continue;
    const { error: delParcErr } = await admin
      .from('salon_commission_installments')
      .delete()
      .eq('commission_id', orfa.id);
    if (delParcErr) throw new ComissaoError(`Erro ao remover parcelas de comissão órfã: ${delParcErr.message}`, 500);
    const { error: delComErr } = await admin
      .from('salon_commissions')
      .delete()
      .eq('id', orfa.id)
      .eq('status', 'PENDING');
    if (delComErr) throw new ComissaoError(`Erro ao remover comissão órfã: ${delComErr.message}`, 500);
    resultado.removidas += 1;
  }

  return resultado;
}

/**
 * Comissão de venda avulsa de produto no balcão (estoque). Sempre nasce:
 * pct do cadastro do profissional ou PCT_COMISSAO_PRODUTO_PADRAO (10%).
 * Idempotente por vendaRef (external_ref).
 */
export async function criarComissaoBalcaoServer(params: {
  vendaRef: string;
  professionalId: string;
  totalAmount: number;
  paymentMethod: string;
  installments?: number;
  itensResumo?: string;
  clienteNome?: string;
  observacoes?: string;
}): Promise<{ commissionId: string; commissionPct: number; totalComissao: number; preservada: boolean }> {
  const vendaRef = String(params.vendaRef || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{7,99}$/.test(vendaRef)) {
    throw new ComissaoError('vendaRef inválida (chave de idempotência da venda)', 400);
  }
  if (!params.professionalId) throw new ComissaoError('professionalId é obrigatório', 400);
  const totalAmount = round2(num(params.totalAmount));
  if (!(totalAmount > 0)) throw new ComissaoError('Valor da venda deve ser maior que zero', 400);

  const admin = await getSupabaseServiceClient();
  const { data: prof, error: profErr } = await admin
    .from('salon_professionals')
    .select('id, name, product_commission_pct')
    .eq('id', params.professionalId)
    .maybeSingle();
  if (profErr) throw new ComissaoError(`Erro ao ler profissional: ${profErr.message}`, 500);
  if (!prof) throw new ComissaoError('Profissional vendedor não encontrado', 404);

  const pctCadastrado = num(prof.product_commission_pct);
  const commissionPct = pctCadastrado > 0 ? pctCadastrado : PCT_COMISSAO_PRODUTO_PADRAO;
  const totalComissao = round2(totalAmount * commissionPct / 100);
  if (!(totalComissao > 0)) {
    throw new ComissaoError('Comissão calculada zerada para esta venda; nada foi gravado', 400);
  }

  const metodo = normalizarMetodo(params.paymentMethod);
  const numParcelas = metodo === 'CREDITO' ? Math.max(1, num(params.installments, 1)) : 1;
  const taxa = await buscarTaxa(admin, metodo, numParcelas, totalAmount);
  const notes = [
    `Venda Balcão (${commissionPct}%): R$ ${totalComissao.toFixed(2)}`,
    params.itensResumo ? `Itens: ${params.itensResumo}` : null,
    params.clienteNome ? `Cliente: ${params.clienteNome}` : null,
    params.observacoes || null,
  ].filter(Boolean).join(' | ');

  const gravacao = await gravarComissao(admin, {
    appointmentId: null,
    externalRef: `balcao:${vendaRef}`,
    professionalId: params.professionalId,
    totalAmount,
    commissionPct,
    totalComissao,
    metodo,
    numParcelas,
    dataBase: hojeBRT(),
    taxa,
    notes,
  });
  return {
    commissionId: gravacao.commissionId,
    commissionPct,
    totalComissao,
    preservada: gravacao.preservada,
  };
}

/** Vale/saque: comissão negativa avulsa que abate do saldo (gestão). */
export async function criarValeSaqueServer(params: {
  professionalId: string;
  valor: number;
  observacoes?: string;
  paymentMethod?: string;
}): Promise<{ commissionId: string }> {
  if (!params.professionalId) throw new ComissaoError('professionalId é obrigatório', 400);
  const valorAbs = round2(Math.abs(num(params.valor)));
  if (!(valorAbs > 0)) throw new ComissaoError('Valor do vale deve ser maior que zero', 400);

  const admin = await getSupabaseServiceClient();
  const { data: prof, error: profErr } = await admin
    .from('salon_professionals')
    .select('id')
    .eq('id', params.professionalId)
    .maybeSingle();
  if (profErr) throw new ComissaoError(`Erro ao ler profissional: ${profErr.message}`, 500);
  if (!prof) throw new ComissaoError('Profissional não encontrado', 404);

  const metodo = normalizarMetodo(params.paymentMethod || 'DINHEIRO');
  const gravacao = await gravarComissao(admin, {
    appointmentId: null,
    externalRef: null,
    professionalId: params.professionalId,
    totalAmount: 0,
    commissionPct: 0,
    totalComissao: -valorAbs,
    metodo,
    numParcelas: 1,
    dataBase: hojeBRT(),
    taxa: { regraNome: null, feePercentage: 0, valorTaxa: 0, daysToReceive: 0 },
    notes: params.observacoes ? `VALE/SAQUE: ${params.observacoes}` : 'VALE/SAQUE',
  });
  return { commissionId: gravacao.commissionId };
}
