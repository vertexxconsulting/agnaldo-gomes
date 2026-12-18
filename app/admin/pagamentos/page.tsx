'use client';

import { hojeBRT } from '@/lib/data-brt';
import { useState, useEffect } from 'react';
import { toast } from 'sonner';
import Link from 'next/link';
import {
  Wallet, DollarSign, ArrowDownRight, Plus, AlertTriangle, Coffee, Wrench, Users, Receipt, Archive, LockOpen, Lock,
  Calendar, CheckCircle, FileText, ArrowUpRight, Search, CreditCard, Banknote, Smartphone, ExternalLink,
  CheckCircle2, Clock, ShieldCheck, AlertCircle, Edit3, X, CheckCheck, RefreshCw, Filter, Sparkles, Scale, Beaker,
  Scissors, Percent, ShoppingBag, Eye, Printer, Layers
} from 'lucide-react';
import { CardGlass } from '@/components/CardGlass';
import ProcedimentoList from '@/components/ProcedimentoList';
import { Button } from '@/components/Button';
import { ReadOnlyNotice } from '@/components/ReadOnlyNotice';
import { useModulePermission } from '@/lib/use-module-permission';
import { supabase } from '@/lib/supabase';
import { fetchAgendamentos, fetchClientes, fetchServicos, fetchProfissionais, confirmarFechamentoGestao, fetchRegrasComissao, sincronizarComissoesDoAgendamento } from '@/lib/supabase-queries';
import { getServicoNome, getProfissionalNome, getServicoPreco, STATUS_LABELS } from '@/lib/mock-data';
import type { Agendamento, Cliente, Servico, Profissional, RegraComissao } from '@/lib/gestao-types';

// Categorias de despesa e seus ícones
const EXPENSE_CATEGORIES: Record<string, { label: string; icon: any; color: string }> = {
  PAYROLL: { label: 'Pagamento de Funcionários', icon: Users, color: 'text-blue-500 bg-blue-500/10' },
  MAINTENANCE: { label: 'Manutenção do Salão', icon: Wrench, color: 'text-amber-500 bg-amber-500/10' },
  SUPPLIES: { label: 'Alimentação / Insumos', icon: Coffee, color: 'text-orange-500 bg-orange-500/10' },
  BILLS: { label: 'Contas (Água, Luz, Internet)', icon: Receipt, color: 'text-purple-700 dark:text-purple-300 bg-purple-100 dark:bg-purple-500/10' },
  OTHER: { label: 'Outras Despesas', icon: Archive, color: 'text-slate-500 bg-slate-500/10' }
};

function calcularDemonstrativo3Partes(
  ag: Agendamento,
  valorTotalEfetivo: number,
  profissionais: Profissional[],
  regrasComissao: RegraComissao[]
) {
  // Mesma leitura do servidor: maior valor entre declarado e detalhado
  // (o ?? antigo perdia total_insumos quando product_cost era 0).
  const somaInsumosDetalhes = (ag.insumos_detalhes || []).reduce(
    (acc: number, ins: any) => acc + Number(ins.custo_total ?? 0), 0
  );
  const somaInsumosComanda = (ag.comanda_unificada?.insumos || []).reduce(
    (acc: number, ins: any) => acc + Number(ins.custo_total ?? 0), 0
  );
  const custoInsumos = Math.max(
    Number(ag.product_cost ?? 0),
    Number(ag.comanda_unificada?.total_insumos ?? 0),
    somaInsumosDetalhes,
    somaInsumosComanda
  );
  const numItensInsumos = ag.insumos_detalhes?.length || ag.comanda_unificada?.insumos?.length || (custoInsumos > 0 ? 1 : 0);

  // Produtos vendidos (Balcão / Home Care) na comanda
  const produtosVendidos: any[] =
    (ag.comanda_unificada?.produtos_venda && ag.comanda_unificada.produtos_venda.length > 0)
      ? ag.comanda_unificada.produtos_venda
      : (ag.comanda_unificada?.produtos_comprados || []);

  const totalProdutos = Number(
    produtosVendidos.reduce((acc: number, p: any) => {
      const precoUnit = Number(p.preco ?? p.preco_unitario ?? 0);
      const qtd = Number(p.qty ?? p.quantidade ?? 1);
      return acc + precoUnit * qtd;
    }, 0).toFixed(2)
  );

  // Valor líquido do(s) serviço(s) (descontando produtos vendidos no balcão)
  const valorServicoLiquido = Math.max(0, Number((valorTotalEfetivo - totalProdutos).toFixed(2)));

  // Base líquida para comissão do serviço: Valor Líquido do Serviço - Insumos
  const baseLiquida = Math.max(0, Number((valorServicoLiquido - custoInsumos).toFixed(2)));

  const titular = profissionais.find(p => p.id === ag.profissional_id);
  const titularNome = titular?.nome || 'Titular';
  const titularesEAuxiliares = [
    ag.profissional_id,
    ...(ag.auxiliares_ids || [])
  ].filter(Boolean) as string[];

  const isAgnaldoEnvolvido = titularesEAuxiliares.some(id => {
    const p = profissionais.find(pr => pr.id === id);
    return p?.nome?.toLowerCase().includes('agnaldo');
  });
  const agnaldoId = titularesEAuxiliares.find(id => {
    const p = profissionais.find(pr => pr.id === id);
    return p?.nome?.toLowerCase().includes('agnaldo');
  });
  const auxiliares = ag.auxiliares_ids || [];
  const agnaldoRecebe = ag.agnaldo_recebe_comissao !== false;

  // Regra específica do serviço tem prioridade sobre a geral (servidor idem;
  // antes valia a primeira da lista, dependente da ordem de retorno).
  const regraTitular = regrasComissao.find(r => r.professional_id === ag.profissional_id && r.service_id === ag.servico_id && r.active)
    || regrasComissao.find(r => r.professional_id === ag.profissional_id && !r.service_id && r.active);
  const pctComissaoBase = regraTitular?.commission_pct ?? titular?.comissao_padrao ?? 50;

  const totalComissaoBancada = Number(((baseLiquida * pctComissaoBase) / 100).toFixed(2));

  const comissoesIndividuais: Array<{
    profissionalId: string;
    nome: string;
    isAgnaldo: boolean;
    isAuxiliar: boolean;
    pct: number;
    valorServico: number;
    valorProduto: number;
    pctProduto?: number;
    valor: number;
    observacao?: string;
  }> = [];

  const procsMulti = ag.comanda_unificada?.procedimentos || [];
  if (procsMulti.length > 1) {
    // Comanda com múltiplos procedimentos executados por profissionais distintos
    procsMulti.forEach((proc, idx) => {
      const pId = proc.profissional_id || ag.profissional_id;
      const pObj = profissionais.find(pr => pr.id === pId);
      const pNome = proc.profissional_nome || pObj?.nome || 'Profissional';
      const regraProc = regrasComissao.find(r => r.professional_id === pId && r.service_id === proc.servico_id && r.active)
        || regrasComissao.find(r => r.professional_id === pId && !r.service_id && r.active);
      const pctProc = regraProc?.commission_pct ?? pObj?.comissao_padrao ?? 50;
      const valProcLiq = Number(proc.valor_final ?? (proc.preco_tabela - proc.desconto_valor));
      // Insumo não alocado em nenhum procedimento cai no 1º (servidor idem;
      // comanda da agenda não grava insumos_custo e a base saía sem dedução).
      const insumosAlocados = procsMulti.reduce((acc: number, pr: any) => acc + Number(pr.insumos_custo ?? 0), 0);
      const insProc = Number(proc.insumos_custo ?? 0)
        + (idx === 0 ? Math.max(0, custoInsumos - insumosAlocados) : 0);
      const baseProc = Math.max(0, valProcLiq - insProc);
      const comProcTotal = Number(((baseProc * pctProc) / 100).toFixed(2));

      const participantesProc = (idx === 0 && pId === ag.profissional_id && auxiliares.length > 0)
        ? [pId, ...auxiliares]
        : [pId];

      const cedeuProc = !agnaldoRecebe && participantesProc.some(id =>
        (profissionais.find(pr => pr.id === id)?.nome || '').toLowerCase().includes('agnaldo')
      );
      const receptoresProc = cedeuProc
        ? participantesProc.filter(id => !(profissionais.find(pr => pr.id === id)?.nome || '').toLowerCase().includes('agnaldo'))
        : participantesProc;
      receptoresProc.forEach((partId, partIdx) => {
        const partObj = profissionais.find(pr => pr.id === partId);
        const partNome = partObj?.nome || 'Profissional';
        const isAg = partNome.toLowerCase().includes('agnaldo');
        const isAux = partId !== pId;
        const valorPorPessoa = Number((comProcTotal / receptoresProc.length).toFixed(2));
        const valShare = partIdx === 0
          ? Number((comProcTotal - valorPorPessoa * (receptoresProc.length - 1)).toFixed(2))
          : valorPorPessoa;
        const pctShare = cedeuProc ? pctProc : Number((pctProc / receptoresProc.length).toFixed(1));
        const existente = comissoesIndividuais.find(c => c.profissionalId === partId);
        if (existente) {
          existente.valorServico = Number((existente.valorServico + valShare).toFixed(2));
          existente.valor = Number((existente.valorServico + existente.valorProduto).toFixed(2));
        } else {
          comissoesIndividuais.push({
            profissionalId: partId,
            nome: partNome,
            isAgnaldo: isAg,
            isAuxiliar: isAux,
            pct: pctShare,
            valorServico: valShare,
            valorProduto: 0,
            valor: valShare,
          });
        }
      });
    });
  } else {
    // Procedimento único (com ou sem auxiliares na cadeira)
    if (titularesEAuxiliares.length <= 1) {
      const pid = ag.profissional_id;
      const pNome = titularNome;
      const isAg = pNome.toLowerCase().includes('agnaldo');
      const valSrv = (isAg && !agnaldoRecebe) ? 0 : totalComissaoBancada;
      comissoesIndividuais.push({
        profissionalId: pid,
        nome: pNome,
        isAgnaldo: isAg,
        isAuxiliar: false,
        pct: (isAg && !agnaldoRecebe) ? 0 : pctComissaoBase,
        valorServico: valSrv,
        valorProduto: 0,
        valor: valSrv,
        observacao: (!agnaldoRecebe && isAg) ? 'Comissão não retida' : undefined,
      });
    } else {
      if (isAgnaldoEnvolvido && !agnaldoRecebe && agnaldoId) {
        const agNome = profissionais.find(p => p.id === agnaldoId)?.nome || 'Agnaldo Gomes';
        comissoesIndividuais.push({
          profissionalId: agnaldoId,
          nome: agNome,
          isAgnaldo: true,
          isAuxiliar: false,
          pct: 0,
          valorServico: 0,
          valorProduto: 0,
          valor: 0,
          observacao: 'Cedeu a comissão para o(s) auxiliar(es)',
        });
        const receptores = titularesEAuxiliares.filter(id => id !== agnaldoId);
        const valorPorAux = receptores.length > 0 ? Number((totalComissaoBancada / receptores.length).toFixed(2)) : 0;
        receptores.forEach((auxId, idx) => {
          const auxNome = profissionais.find(p => p.id === auxId)?.nome || 'Auxiliar';
          const valAux = idx === 0 ? Number((totalComissaoBancada - valorPorAux * (receptores.length - 1)).toFixed(2)) : valorPorAux;
          comissoesIndividuais.push({
            profissionalId: auxId,
            nome: auxNome,
            isAgnaldo: false,
            isAuxiliar: auxId !== ag.profissional_id,
            pct: pctComissaoBase,
            valorServico: valAux,
            valorProduto: 0,
            valor: valAux,
            observacao: 'Recebe a comissão integral repassada',
          });
        });
      } else {
        titularesEAuxiliares.forEach((pid) => {
          const pNome = profissionais.find(p => p.id === pid)?.nome || 'Profissional';
          const isAg = pNome.toLowerCase().includes('agnaldo');
          const isAux = pid !== ag.profissional_id;
          const valorCom = Number(((totalComissaoBancada / titularesEAuxiliares.length)).toFixed(2));
          comissoesIndividuais.push({
            profissionalId: pid,
            nome: pNome,
            isAgnaldo: isAg,
            isAuxiliar: isAux,
            pct: Number((pctComissaoBase / titularesEAuxiliares.length).toFixed(1)),
            valorServico: valorCom,
            valorProduto: 0,
            valor: valorCom,
          });
        });
      }
    }
  }

  // Contabilizar comissão de venda de produtos (Upsell / Home Care) para o profissional vendedor
  let totalComissaoProdutos = 0;
  produtosVendidos.forEach((prod: any) => {
    const vendId = prod.profissional_id || ag.profissional_id;
    const vendObj = profissionais.find(p => p.id === vendId);
    const vendNome = prod.profissional_nome || vendObj?.nome || 'Profissional';
    // Servidor idem: pct do cadastro do vendedor (padrão 10%), ignorando
    // comissao_pct/comissao_valor gravados na comanda pelo navegador.
    const pctProd = vendObj?.product_commission_pct && Number(vendObj.product_commission_pct) > 0
      ? Number(vendObj.product_commission_pct)
      : 10;
    const precoUnit = Number(prod.preco ?? prod.preco_unitario ?? 0);
    const qtd = Number(prod.qty ?? prod.quantidade ?? 1);
    const subtotalProd = Number((precoUnit * qtd).toFixed(2));
    const comissaoProd = Number(((subtotalProd * pctProd) / 100).toFixed(2));
    totalComissaoProdutos = Number((totalComissaoProdutos + comissaoProd).toFixed(2));

    const existente = comissoesIndividuais.find(c => c.profissionalId === vendId);
    if (existente) {
      existente.valorProduto = Number((existente.valorProduto + comissaoProd).toFixed(2));
      existente.pctProduto = pctProd;
      existente.valor = Number((existente.valorServico + existente.valorProduto).toFixed(2));
    } else {
      comissoesIndividuais.push({
        profissionalId: vendId,
        nome: vendNome,
        isAgnaldo: vendNome.toLowerCase().includes('agnaldo'),
        isAuxiliar: vendId !== ag.profissional_id,
        pct: 0,
        valorServico: 0,
        valorProduto: comissaoProd,
        pctProduto: pctProd,
        valor: comissaoProd,
        observacao: `Venda de produto (${pctProd}%)`,
      });
    }
  });

  const totalComissaoServicos = Number(comissoesIndividuais.reduce((sum, c) => sum + c.valorServico, 0).toFixed(2));
  const parte2ComissaoTotal = Number(comissoesIndividuais.reduce((sum, c) => sum + c.valor, 0).toFixed(2));
  const parte3Salao = Number(Math.max(0, valorTotalEfetivo - custoInsumos - parte2ComissaoTotal).toFixed(2));

  return {
    custoInsumos,
    numItensInsumos,
    totalProdutos,
    valorServicoLiquido,
    baseLiquida,
    pctComissaoBase,
    totalComissaoServicos,
    totalComissaoProdutos,
    parte2ComissaoTotal,
    parte3Salao,
    comissoesIndividuais,
  };
}

export default function AdminFinanceiro() {
  const { isReadOnly } = useModulePermission('pagamentos');
  const [loading, setLoading] = useState(true);
  const [caixaAberto, setCaixaAberto] = useState<any>(null);
  const [transacoes, setTransacoes] = useState<any[]>([]);

  // Estados de Atendimentos e Recebimentos do Salão
  const [dataFiltro, setDataFiltro] = useState<string>(() => hojeBRT());
  const [agendamentosDia, setAgendamentosDia] = useState<Agendamento[]>([]);
  const [clientes, setClientes] = useState<Cliente[]>([]);
  const [servicos, setServicos] = useState<Servico[]>([]);
  const [profissionais, setProfissionais] = useState<Profissional[]>([]);
  const [regrasComissao, setRegrasComissao] = useState<RegraComissao[]>([]);
  const [loadingAtendimentos, setLoadingAtendimentos] = useState<boolean>(true);

  // Estados do Fechamento e Contabilização da Gestão
  const [filtroStatus, setFiltroStatus] = useState<'TODOS' | 'PENDING_CONFIRMATION' | 'CONFIRMED'>('TODOS');
  const [editingApptGestao, setEditingApptGestao] = useState<Agendamento | null>(null);
  const [extratoComandaAppt, setExtratoComandaAppt] = useState<Agendamento | null>(null);
  const [valorFinalEditado, setValorFinalEditado] = useState<string>('');
  const [modalMetodo, setModalMetodo] = useState<string>('DINHEIRO');
  const [modalValor, setModalValor] = useState<string>('');
  const [actionLoadingId, setActionLoadingId] = useState<string | null>(null);
  const [batchLoading, setBatchLoading] = useState<boolean>(false);

  // Form states
  const [showForm, setShowForm] = useState(false);
  const [formType, setFormType] = useState<'INCOME' | 'EXPENSE'>('EXPENSE');
  const [formCat, setFormCat] = useState('MAINTENANCE');
  const [formDesc, setFormDesc] = useState('');
  const [formAmount, setFormAmount] = useState('');
  const [formMethod, setFormMethod] = useState('DINHEIRO');

  // Caixa form
  const [abrirCaixaValor, setAbrirCaixaValor] = useState('');

  // Action loading state
  const [actionLoading, setActionLoading] = useState(false);

  useEffect(() => {
    loadFinanceiro();
    carregarAtendimentosDia(dataFiltro);
  }, []);

  const carregarAtendimentosDia = async (dataStr: string) => {
    setLoadingAtendimentos(true);
    try {
      const [ags, cls, srvs, profs, regras] = await Promise.all([
        fetchAgendamentos({ data: dataStr }),
        fetchClientes({ basico: true }),
        fetchServicos(),
        fetchProfissionais(),
        fetchRegrasComissao(),
      ]);
      setAgendamentosDia(ags);
      setClientes(cls);
      setServicos(srvs);
      setProfissionais(profs);
      setRegrasComissao(regras);
    } catch (err) {
      console.error('Erro ao carregar atendimentos do dia:', err);
    } finally {
      setLoadingAtendimentos(false);
    }
  };

  const loadFinanceiro = async () => {
    setLoading(true);
    try {
      const resCaixa = await fetch('/api/admin/caixa');
      if (resCaixa.ok) {
        const dataCaixa = await resCaixa.json();
        if (dataCaixa.caixa) {
          setCaixaAberto(dataCaixa.caixa);
          const resTx = await fetch(`/api/admin/caixa/transacoes?caixa_id=${dataCaixa.caixa.id}`);
          if (resTx.ok) {
            const dataTx = await resTx.json();
            setTransacoes(dataTx.transacoes || []);
          }
        } else {
          setCaixaAberto(null);
          setTransacoes([]);
        }
      }
    } catch (e) {
      console.error('Erro ao carregar dados do financeiro:', e);
    } finally {
      setLoading(false);
    }
  };

  const handleAbrirCaixa = async () => {
    if (isReadOnly) { toast.error('Ação bloqueada: seu perfil possui permissão somente de leitura no Financeiro.'); return; }
    const valorNum = parseFloat(abrirCaixaValor.replace(',', '.'));
    if (isNaN(valorNum) || valorNum < 0) return toast.warning('Digite um valor inicial válido.');

    setActionLoading(true);
    try {
      const res = await fetch('/api/admin/caixa', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ opening_balance: valorNum })
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || 'Erro ao abrir caixa.');
        return;
      }
      setCaixaAberto(data.caixa);
      setAbrirCaixaValor('');
      setTransacoes([]);
    } catch (err) {
      toast.error('Erro ao conectar ao servidor para abrir o caixa.');
    } finally {
      setActionLoading(false);
    }
  };

  const handleFecharCaixa = async () => {
    if (isReadOnly || !caixaAberto) return;
    // confirm() mantido de propósito: não há modal de confirmação reutilizável no projeto
    // e a ação é destrutiva/irreversível — migrar quando existir um ConfirmDialog padrão.
    if (!confirm('Deseja realmente fechar o caixa de hoje?')) return;

    // Calcula saldo final = inicial + receitas - despesas (apenas DINHEIRO)
    let saldoDinheiro = Number(caixaAberto.opening_balance);
    transacoes.forEach(t => {
      if (t.payment_method === 'DINHEIRO') {
        if (t.type === 'INCOME') saldoDinheiro += Number(t.amount);
        if (t.type === 'EXPENSE') saldoDinheiro -= Number(t.amount);
      }
    });

    setActionLoading(true);
    try {
      const res = await fetch('/api/admin/caixa', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: caixaAberto.id,
          closing_balance: saldoDinheiro
        })
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || 'Erro ao fechar caixa.');
        return;
      }
      setCaixaAberto(null);
      setTransacoes([]);
      toast.success('Caixa fechado com sucesso!', { description: `Saldo final em Dinheiro Físico estimado: R$ ${saldoDinheiro.toFixed(2)}` });
    } catch (err) {
      toast.error('Erro ao fechar caixa.');
    } finally {
      setActionLoading(false);
    }
  };

  const handleLancarDespesa = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isReadOnly) { toast.warning('Ação bloqueada: seu perfil possui permissão somente de leitura no Financeiro.'); return; }
    if (!caixaAberto) return toast.warning('Abra o caixa do dia primeiro!');

    const valorNum = parseFloat(formAmount.replace(',', '.'));
    if (isNaN(valorNum) || valorNum <= 0) return toast.warning('Digite um valor válido.');

    const newTx = {
      caixa_id: caixaAberto.id,
      type: formType,
      category: formCat,
      description: formDesc,
      amount: valorNum,
      payment_method: formMethod,
      status: 'PAID'
    };

    setActionLoading(true);
    try {
      const res = await fetch('/api/admin/caixa/transacoes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newTx)
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || 'Erro ao lançar despesa.');
        return;
      }
      setShowForm(false);
      setFormDesc('');
      setFormAmount('');
      loadFinanceiro(); // recarrega
    } catch (err) {
      toast.error('Erro ao lançar movimentação.');
    } finally {
      setActionLoading(false);
    }
  };

  // Helper que retorna a lista completa de procedimentos realizados (Serviço Principal + Sub-serviços / Adicionais + Comanda Unificada)
  const obterProcedimentosAtendimento = (a: Agendamento) => {
    const subs = Array.isArray(a.sub_servicos) ? a.sub_servicos : [];
    const subsFormatados = subs.map((sub: any, sIdx: number) => {
      const subId = typeof sub === 'string' ? sub : sub?.id;
      const subNome = (typeof sub === 'object' && sub?.nome) ? sub.nome : getServicoNome(subId, servicos);
      const subProfId = (typeof sub === 'object' && sub?.profissional_id) ? sub.profissional_id : a.profissional_id;
      const subProfNome = (typeof sub === 'object' && sub?.profissional_nome)
        ? sub.profissional_nome
        : getProfissionalNome(subProfId, profissionais);
      const subPreco = (typeof sub === 'object' && sub?.is_free)
        ? 0
        : (typeof sub === 'object' && sub?.preco != null && Number(sub.preco) > 0)
          ? Number(sub.preco)
          : getServicoPreco(subId, servicos);

      return {
        id: `sub_${sIdx}_${subId || sIdx}`,
        servico_id: subId || a.servico_id,
        servico_nome: subNome || 'Serviço Adicional',
        profissional_id: subProfId,
        profissional_nome: subProfNome,
        preco_tabela: subPreco,
        desconto_pct: 0,
        desconto_valor: 0,
        desconto_motivo: '',
        valor_final: subPreco,
        insumos_custo: 0,
        agendamento_id: a.id,
        is_adicional: true,
      };
    });

    const somaSubs = subsFormatados.reduce((acc, s) => acc + Number(s.preco_tabela || 0), 0);
    const comanda = a.comanda_unificada;

    if (comanda && Array.isArray(comanda.procedimentos) && comanda.procedimentos.length > 0) {
      // Se a comanda já tem múltiplos procedimentos detalhados, verifica se os sub_serviços já estão presentes
      if (comanda.procedimentos.length > 1 || subsFormatados.length === 0) {
        return comanda.procedimentos.map(p => ({
          ...p,
          preco_tabela: Number(p.preco_tabela || 0),
          desconto_valor: Number(p.desconto_valor || 0),
          desconto_pct: Number(p.desconto_pct || 0),
          valor_final: p.valor_final != null ? Number(p.valor_final) : Math.max(0, Number(p.preco_tabela || 0) - Number(p.desconto_valor || 0)),
        }));
      }

      // Caso legado onde comanda.procedimentos tinha apenas 1 linha mas o agendamento possui sub_servicos
      const procUnico = comanda.procedimentos[0];
      const precoTabelaUnico = Number(procUnico.preco_tabela || 0);
      const descUnico = Number(procUnico.desconto_valor || 0);
      const precoPrincipalBase = getServicoPreco(a.servico_id, servicos);
      const jaSomouSubsNoUnico = somaSubs > 0 && precoTabelaUnico >= (precoPrincipalBase + somaSubs - 0.01);
      const precoPrincipalCorrigido = jaSomouSubsNoUnico
        ? Math.max(0, Number((precoTabelaUnico - somaSubs).toFixed(2)))
        : precoTabelaUnico;

      let descontoRestante = descUnico;
      const descPrincipal = Math.min(precoPrincipalCorrigido, descontoRestante);
      descontoRestante = Math.max(0, Number((descontoRestante - descPrincipal).toFixed(2)));

      const itemPrincipal = {
        ...procUnico,
        servico_nome: getServicoNome(a.servico_id, servicos),
        preco_tabela: precoPrincipalCorrigido,
        desconto_valor: descPrincipal,
        desconto_pct: precoPrincipalCorrigido > 0 ? Number(((descPrincipal / precoPrincipalCorrigido) * 100).toFixed(1)) : 0,
        valor_final: Math.max(0, Number((precoPrincipalCorrigido - descPrincipal).toFixed(2))),
      };

      const itensSubs = subsFormatados.map(s => {
        const dSub = Math.min(s.preco_tabela, descontoRestante);
        descontoRestante = Math.max(0, Number((descontoRestante - dSub).toFixed(2)));
        return {
          ...s,
          desconto_valor: dSub,
          desconto_pct: s.preco_tabela > 0 ? Number(((dSub / s.preco_tabela) * 100).toFixed(1)) : 0,
          valor_final: Math.max(0, Number((s.preco_tabela - dSub).toFixed(2))),
        };
      });

      return [itemPrincipal, ...itensSubs];
    }

    // Sem comanda_unificada: construir a partir do serviço principal + sub_servicos
    const precoTabelaPadrao = getServicoPreco(a.servico_id, servicos);
    const descTotalAg = Number(a.desconto_valor || 0);
    const totalAmountAg = a.total_amount != null && Number(a.total_amount) > 0 ? Number(a.total_amount) : 0;

    let precoPrincipal = precoTabelaPadrao;
    if (totalAmountAg > 0) {
      const brutoEstimado = totalAmountAg + descTotalAg;
      if (somaSubs > 0 && brutoEstimado >= somaSubs) {
        const candidatoPrincipal = Number((brutoEstimado - somaSubs).toFixed(2));
        if (candidatoPrincipal > 0) {
          precoPrincipal = candidatoPrincipal;
        }
      } else if (somaSubs === 0) {
        precoPrincipal = brutoEstimado;
      }
    }

    let descontoRestante = descTotalAg;
    const descPrincipal = Math.min(precoPrincipal, descontoRestante);
    descontoRestante = Math.max(0, Number((descontoRestante - descPrincipal).toFixed(2)));

    const procPrincipal = {
      id: 'proc_principal_' + a.id,
      servico_id: a.servico_id,
      servico_nome: getServicoNome(a.servico_id, servicos),
      profissional_id: a.profissional_id,
      profissional_nome: getProfissionalNome(a.profissional_id, profissionais),
      preco_tabela: precoPrincipal,
      desconto_pct: precoPrincipal > 0 ? Number(((descPrincipal / precoPrincipal) * 100).toFixed(1)) : 0,
      desconto_valor: descPrincipal,
      desconto_motivo: '',
      valor_final: Math.max(0, Number((precoPrincipal - descPrincipal).toFixed(2))),
      insumos_custo: Number(a.product_cost) || 0,
      agendamento_id: a.id,
    };

    const itensSubs = subsFormatados.map(s => {
      const dSub = Math.min(s.preco_tabela, descontoRestante);
      descontoRestante = Math.max(0, Number((descontoRestante - dSub).toFixed(2)));
      return {
        ...s,
        desconto_valor: dSub,
        desconto_pct: s.preco_tabela > 0 ? Number(((dSub / s.preco_tabela) * 100).toFixed(1)) : 0,
        valor_final: Math.max(0, Number((s.preco_tabela - dSub).toFixed(2))),
      };
    });

    return [procPrincipal, ...itensSubs];
  };

  // Helper para obter valor líquido/efetivo de um agendamento, desconsiderando duplicidades de comandas unificadas
  const getValorEfetivo = (a: Agendamento): number => {
    // Se o agendamento foi unificado em outra comanda principal, seu valor a pagar individual é zero (cobrado no pai)
    if (a.unificado_em_id) return 0;

    const procs = obterProcedimentosAtendimento(a);
    let totalServicos = procs.reduce((acc: number, p: any) => {
      const val = p.valor_final != null
        ? Number(p.valor_final)
        : Number((p.preco_tabela || 0) - (p.desconto_valor || 0));
      return acc + (isNaN(val) ? 0 : val);
    }, 0);

    // Somar produtos vendidos no balcão / home care
    const comanda = (a as any).comanda_unificada;
    const prods = comanda ? (comanda.produtos_venda || comanda.produtos_comprados || []) : [];
    let totalProds = 0;
    if (Array.isArray(prods) && prods.length > 0) {
      totalProds = prods.reduce((acc: number, pr: any) => {
        const preco = Number(pr.preco_unitario ?? pr.preco ?? 0);
        const qtd = Number(pr.quantidade ?? pr.qty ?? 1);
        const valProd = preco * qtd;
        return acc + (isNaN(valProd) ? 0 : valProd);
      }, 0);
    }

    const totalCalculado = Number((totalServicos + totalProds).toFixed(2));
    if (totalCalculado > 0) {
      return totalCalculado;
    }

    if (a.total_amount != null && Number(a.total_amount) > 0) {
      return Number(a.total_amount);
    }

    return getServicoPreco(a.servico_id, servicos);
  };

  // Helper para extrair e discriminar todos os insumos utilizados no atendimento (para separar do financeiro e recomprar estoque)
  const obterInsumosAtendimento = (a: Agendamento) => {
    if (a.unificado_em_id) return [];

    const rawInsumos =
      (a.comanda_unificada?.insumos && a.comanda_unificada.insumos.length > 0)
        ? a.comanda_unificada.insumos
        : (Array.isArray(a.insumos_detalhes) ? a.insumos_detalhes : []);

    const lista = rawInsumos.map((ins: any, idx: number) => {
      const qtd = Number(ins.qty_used ?? ins.quantidade ?? 1);
      const unitCost = Number(ins.price_per_gram ?? ins.custo_unitario ?? 0);
      const total = ins.custo_total != null ? Number(ins.custo_total) : Number((qtd * unitCost).toFixed(2));
      return {
        inventory_id: String(ins.inventory_id || `ins_${idx}`),
        name: String(ins.name || ins.nome || 'Insumo de Procedimento'),
        unit: String(ins.unit || ins.unidade || 'g'),
        price_per_gram: Number(unitCost.toFixed(4)),
        qty_used: Number(qtd.toFixed(2)),
        custo_total: Number(total.toFixed(2)),
        etapa: ins.etapa || undefined,
      };
    });

    const somaItens = Number(lista.reduce((acc, i) => acc + i.custo_total, 0).toFixed(2));
    const custoDeclarado = Number(a.product_cost ?? a.comanda_unificada?.total_insumos ?? 0);
    const custoFinal = Math.max(somaItens, custoDeclarado);

    if (custoFinal > 0 && lista.length === 0) {
      lista.push({
        inventory_id: 'reserva_insumo',
        name: 'Insumos de Procedimento (Taxa / Reserva)',
        unit: 'serv.',
        price_per_gram: Number(custoFinal.toFixed(2)),
        qty_used: 1,
        custo_total: Number(custoFinal.toFixed(2)),
        etapa: 'Procedimento',
      });
    } else if (custoFinal > somaItens + 0.01) {
      const diff = Number((custoFinal - somaItens).toFixed(2));
      lista.push({
        inventory_id: 'complemento_insumo',
        name: 'Reserva Complementar de Insumos',
        unit: 'serv.',
        price_per_gram: diff,
        qty_used: 1,
        custo_total: diff,
        etapa: 'Complemento',
      });
    }

    return lista;
  };

  const getCustoInsumosEfetivo = (a: Agendamento): number => {
    if (a.unificado_em_id) return 0;
    const itens = obterInsumosAtendimento(a);
    const soma = Number(itens.reduce((acc, i) => acc + i.custo_total, 0).toFixed(2));
    const declarado = Number(a.product_cost ?? a.comanda_unificada?.total_insumos ?? 0);
    return Math.max(soma, declarado);
  };

  // Confirmação e Contabilização pela Gestão
  const handleConfirmarGestao = async (ag: Agendamento, metodoCustom?: string, valorCustom?: number) => {
    if (isReadOnly) { toast.error('Ação bloqueada: seu perfil possui permissão somente de leitura no Financeiro.'); return; }
    setActionLoadingId(ag.id);
    try {
      const finalMetodo = metodoCustom || ag.payment_method || 'DINHEIRO';
      const finalValor = valorCustom !== undefined
        ? valorCustom
        : getValorEfetivo(ag);

      const unificadosIds = ag.comanda_unificada?.agendamentos_unificados_ids || [];

      const confirmacao = await confirmarFechamentoGestao({
        id: ag.id,
        paymentMethod: finalMetodo,
        totalAmount: finalValor,
        confirmedBy: 'Gestão do Salão',
        agendamentosUnificadosIds: unificadosIds,
      });

      if (!confirmacao.ok) {
        toast.error(confirmacao.error || 'Erro ao confirmar fechamento. Tente novamente.');
        return;
      }
      if (confirmacao.alreadyConfirmed) {
        // Já confirmado antes (duplo clique/outra tela): não duplica caixa;
        // sincroniza comissão (idempotente) e recarrega.
        await sincronizarComissoesDoAgendamento({ appointmentId: ag.id });
        await carregarAtendimentosDia(dataFiltro);
        setEditingApptGestao(null);
        setExtratoComandaAppt(null);
        return;
      }

      // Comissão calculada e gravada no servidor a partir do agendamento
      // confirmado (fórmula única serviço − insumos + produto). O
      // demonstrativo acima é só prévia visual da mesma fórmula.
      const syncComissoes = await sincronizarComissoesDoAgendamento({ appointmentId: ag.id });
      if (!syncComissoes.ok) {
        toast.warning('Fechamento confirmado, mas a comissão NÃO foi gerada.', {
          description: `Motivo: ${syncComissoes.error || 'erro desconhecido'}. Abra o extrato deste atendimento e use "Re-sincronizar comissão" para tentar de novo (idempotente, não duplica nem mexe no caixa).`,
          duration: 10000,
        });
      }

      // Se foi em DINHEIRO e o caixa físico estiver aberto, sincroniza no caixa
      if (finalMetodo.toUpperCase() === 'DINHEIRO' && caixaAberto && finalValor > 0) {
        try {
          const cli = clientes.find(c => c.id === ag.cliente_id);
          const srvNome = ag.comanda_unificada
            ? `Comanda Unificada (${ag.comanda_unificada.procedimentos.length} procedimentos)`
            : getServicoNome(ag.servico_id, servicos);
          await fetch('/api/admin/caixa/transacoes', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              caixa_id: caixaAberto.id,
              type: 'INCOME',
              category: 'OTHER',
              description: `Recebimento Atendimento: ${srvNome} (${cli?.nome || 'Cliente'})`,
              amount: finalValor,
              payment_method: 'DINHEIRO',
              status: 'PAID'
            })
          });
          loadFinanceiro();
        } catch (e) {
          console.warn('Aviso: Não foi possível sincronizar com o caixa físico automaticamente:', e);
        }
      }

      await carregarAtendimentosDia(dataFiltro);
      setEditingApptGestao(null);
      setExtratoComandaAppt(null);
    } catch (err: any) {
      toast.error('Erro ao processar confirmação: ' + (err?.message || 'Erro de comunicação'));
    } finally {
      setActionLoadingId(null);
    }
  };

  const handleConfirmarTodosPendentes = async () => {
    if (isReadOnly || preFechadosPendentes.length === 0) return;
    if (!confirm(`Deseja confirmar e contabilizar todos os ${preFechadosPendentes.length} pré-fechamentos da secretaria de uma só vez?`)) {
      return;
    }

    setBatchLoading(true);
    const falhasComissaoLote: string[] = [];
    try {
      for (const ag of preFechadosPendentes) {
        const val = getValorEfetivo(ag);
        const met = ag.payment_method || 'DINHEIRO';
        const unificadosIds = ag.comanda_unificada?.agendamentos_unificados_ids || [];

        const confirmacaoLote = await confirmarFechamentoGestao({
          id: ag.id,
          paymentMethod: met,
          totalAmount: val,
          confirmedBy: 'Gestão do Salão',
          agendamentosUnificadosIds: unificadosIds,
        });
        if (!confirmacaoLote.ok) {
          falhasComissaoLote.push(`${clientes.find(c => c.id === ag.cliente_id)?.nome || 'Cliente'}: confirmação recusada (${confirmacaoLote.error || 'erro'})`);
          continue;
        }
        if (confirmacaoLote.alreadyConfirmed) {
          await sincronizarComissoesDoAgendamento({ appointmentId: ag.id });
          continue; // já estava confirmado: sem caixa duplicado
        }

        // Comissão no servidor (idempotente); falha entra no resumo do lote
        const syncLote = await sincronizarComissoesDoAgendamento({ appointmentId: ag.id });
        if (!syncLote.ok) {
          falhasComissaoLote.push(`${clientes.find(c => c.id === ag.cliente_id)?.nome || 'Cliente'}: ${syncLote.error || 'erro desconhecido'}`);
        }

        if (met.toUpperCase() === 'DINHEIRO' && caixaAberto && val > 0) {
          try {
            const cli = clientes.find(c => c.id === ag.cliente_id);
            const srvNome = ag.comanda_unificada
              ? `Comanda Unificada (${ag.comanda_unificada.procedimentos.length} procedimentos)`
              : getServicoNome(ag.servico_id, servicos);
            await fetch('/api/admin/caixa/transacoes', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                caixa_id: caixaAberto.id,
                type: 'INCOME',
                category: 'OTHER',
                description: `Recebimento Atendimento: ${srvNome} (${cli?.nome || 'Cliente'})`,
                amount: val,
                payment_method: 'DINHEIRO',
                status: 'PAID'
              })
            });
          } catch (e) {
            // Continua lote
          }
        }
      }
      loadFinanceiro();
      await carregarAtendimentosDia(dataFiltro);
      if (falhasComissaoLote.length > 0) {
        toast.warning('Pré-fechamentos confirmados, mas a comissão NÃO foi gerada para:', {
          description: `${falhasComissaoLote.join(' · ')}. Abra o extrato de cada um e use "Re-sincronizar comissão" (idempotente, não duplica nem mexe no caixa).`,
          duration: 10000,
        });
      } else {
        toast.success('Todos os pré-fechamentos foram confirmados e contabilizados no sistema financeiro!');
      }
    } catch (err) {
      toast.error('Erro ao confirmar em lote.');
    } finally {
      setBatchLoading(false);
    }
  };

  const handleAbrirExtratoFaturamento = (ag: Agendamento) => {
    setExtratoComandaAppt(ag);
    setModalMetodo(ag.payment_method || 'DINHEIRO');
    setValorFinalEditado('');
  };

  // Resumos do Caixa Físico
  const totalDespesas = transacoes.filter(t => t.type === 'EXPENSE').reduce((acc, t) => acc + Number(t.amount), 0);
  const totalFisico = (caixaAberto ? Number(caixaAberto.opening_balance) : 0) +
    transacoes.filter(t => t.payment_method === 'DINHEIRO' && t.type === 'INCOME').reduce((acc, t) => acc + Number(t.amount), 0) -
    transacoes.filter(t => t.payment_method === 'DINHEIRO' && t.type === 'EXPENSE').reduce((acc, t) => acc + Number(t.amount), 0);

  // Resumos dos Atendimentos do Salão no Dia (Segregação de Funções)
  const atendimentosConcluidos = agendamentosDia.filter(a => a.status === 'concluido');

  // Pré-fechados pela Secretaria (Aguardando conferência da Gestão)
  // Agendamentos secundários unificados não inflam a lista separadamente
  const preFechadosPendentes = atendimentosConcluidos.filter(
    a => a.financial_status === 'PENDING_CONFIRMATION' && !a.unificado_em_id
  );

  // Confirmados e Contabilizados pela Gestão
  const contabilizadosGestao = atendimentosConcluidos.filter(
    a => (a.financial_status === 'CONFIRMED' || !a.financial_status) && !a.unificado_em_id
  );

  // Faturamento Oficial Confirmado (Gestão)
  const totalConfirmadoGestao = contabilizadosGestao.reduce((acc, a) => {
    return acc + getValorEfetivo(a);
  }, 0);

  // Faturamento Pendente de Confirmação (Secretaria)
  const totalPendenteGestao = preFechadosPendentes.reduce((acc, a) => {
    return acc + getValorEfetivo(a);
  }, 0);

  // Totais de Insumos para Separar do Financeiro (Fundo de Recompra de Produtos)
  const totalInsumosConfirmado = Number(contabilizadosGestao.reduce((acc, a) => {
    return acc + getCustoInsumosEfetivo(a);
  }, 0).toFixed(2));

  const totalInsumosPendente = Number(preFechadosPendentes.reduce((acc, a) => {
    return acc + getCustoInsumosEfetivo(a);
  }, 0).toFixed(2));

  const totalInsumosDia = Number((totalInsumosConfirmado + totalInsumosPendente).toFixed(2));
  const faturamentoLiquidoSemInsumosConfirmado = Math.max(0, Number((totalConfirmadoGestao - totalInsumosConfirmado).toFixed(2)));
  const faturamentoLiquidoSemInsumosTotal = Math.max(0, Number((totalConfirmadoGestao + totalPendenteGestao - totalInsumosDia).toFixed(2)));

  // Consolidação por Produto/Insumo Gasto no Dia para Recompra
  const atendimentosPrincipaisDia = atendimentosConcluidos.filter(a => !a.unificado_em_id);
  const atendimentosComInsumosDia = atendimentosPrincipaisDia.filter(a => getCustoInsumosEfetivo(a) > 0);

  const insumosConsolidadosDia = (() => {
    const mapa: Record<string, {
      id: string;
      nome: string;
      unidade: string;
      qtdTotal: number;
      somaUnit: number;
      ocorrencias: number;
      atendimentosIds: Set<string>;
      custoConfirmado: number;
      custoPendente: number;
      custoTotal: number;
    }> = {};

    atendimentosPrincipaisDia.forEach(ag => {
      const isConf = ag.financial_status === 'CONFIRMED' || !ag.financial_status;
      const itens = obterInsumosAtendimento(ag);
      itens.forEach(item => {
        if (item.custo_total <= 0 && item.qty_used <= 0) return;
        const key = `${item.name.trim().toLowerCase()}__${item.unit.trim().toLowerCase()}`;
        if (!mapa[key]) {
          mapa[key] = {
            id: item.inventory_id,
            nome: item.name,
            unidade: item.unit,
            qtdTotal: 0,
            somaUnit: 0,
            ocorrencias: 0,
            atendimentosIds: new Set<string>(),
            custoConfirmado: 0,
            custoPendente: 0,
            custoTotal: 0,
          };
        }
        mapa[key].qtdTotal = Number((mapa[key].qtdTotal + item.qty_used).toFixed(2));
        mapa[key].somaUnit += item.price_per_gram;
        mapa[key].ocorrencias += 1;
        mapa[key].atendimentosIds.add(ag.id);
        mapa[key].custoTotal = Number((mapa[key].custoTotal + item.custo_total).toFixed(2));
        if (isConf) {
          mapa[key].custoConfirmado = Number((mapa[key].custoConfirmado + item.custo_total).toFixed(2));
        } else {
          mapa[key].custoPendente = Number((mapa[key].custoPendente + item.custo_total).toFixed(2));
        }
      });
    });

    return Object.values(mapa)
      .map(m => ({
        ...m,
        custoUnitarioMedio: m.ocorrencias > 0 ? Number((m.somaUnit / m.ocorrencias).toFixed(4)) : 0,
        atendimentosCount: m.atendimentosIds.size,
      }))
      .sort((a, b) => b.custoTotal - a.custoTotal);
  })();

  // Totais por método dos lançamentos contabilizados
  const totalDinheiroConfirmado = contabilizadosGestao
    .filter(a => (a.payment_method || '').toUpperCase() === 'DINHEIRO')
    .reduce((acc, a) => acc + getValorEfetivo(a), 0);

  const totalPixConfirmado = contabilizadosGestao
    .filter(a => (a.payment_method || '').toUpperCase() === 'PIX')
    .reduce((acc, a) => acc + getValorEfetivo(a), 0);

  const totalCartoesConfirmado = contabilizadosGestao
    .filter(a => {
      const m = (a.payment_method || '').toUpperCase();
      return m.includes('CREDITO') || m.includes('CRÉDITO') || m.includes('DEBITO') || m.includes('DÉBITO') || m.includes('CARTAO') || m.includes('CARTÃO');
    })
    .reduce((acc, a) => acc + getValorEfetivo(a), 0);

  // Lista filtrada
  const agendamentosFiltrados = agendamentosDia.filter(ag => {
    if (filtroStatus === 'PENDING_CONFIRMATION') {
      return ag.status === 'concluido' && ag.financial_status === 'PENDING_CONFIRMATION';
    }
    if (filtroStatus === 'CONFIRMED') {
      return ag.status === 'concluido' && (ag.financial_status === 'CONFIRMED' || !ag.financial_status);
    }
    return true;
  });

  return (
    <div className="space-y-6 pb-20">
      <div>
        <h1 className="text-2xl font-bold text-foreground flex items-center gap-2">
          <Wallet size={24} className="text-gold" /> Financeiro e Caixa
        </h1>
        <p className="text-foreground/60 mt-1">
          Abertura e fechamento de caixa diário, controle de despesas e conferência/contabilização final dos atendimentos realizada pela gestão.
        </p>
      </div>

      {isReadOnly && <ReadOnlyNotice modulo="Financeiro e Pagamentos" />}

      {!caixaAberto && !loading && (
        <CardGlass className="p-8 text-center flex flex-col items-center justify-center space-y-4 border-amber-500/20">
          <Lock size={48} className="text-amber-500/50 mb-2" />
          <h2 className="text-xl font-bold text-foreground">O Caixa está Fechado</h2>
          <p className="text-foreground/60 max-w-sm">
            Para iniciar os lançamentos de despesas e controlar as entradas em dinheiro de hoje, abra o caixa informando o valor que há na gaveta.
          </p>
          {!isReadOnly ? (
            <div className="flex items-center gap-3 mt-4">
              <span className="text-foreground font-medium">Fundo de Caixa R$</span>
              <input
                type="number"
                value={abrirCaixaValor}
                onChange={e => setAbrirCaixaValor(e.target.value)}
                placeholder="0.00"
                className="bg-background border border-border-subtle rounded-md px-3 py-2 w-32 focus:border-gold outline-none"
              />
              <Button onClick={handleAbrirCaixa} variant="primary" disabled={actionLoading}>
                {actionLoading ? 'Abrindo...' : 'Abrir Caixa'}
              </Button>
            </div>
          ) : (
            <div className="text-xs text-amber-500 font-semibold bg-amber-500/10 border border-amber-500/20 px-4 py-2 rounded-lg mt-3">
              Modo somente leitura — Abertura de caixa desativada.
            </div>
          )}
        </CardGlass>
      )}

      {caixaAberto && (
        <>
          {/* Dashboard Topo */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <CardGlass className="p-5 flex items-center gap-4 border-l-4 border-l-emerald-500">
              <div className="p-3 bg-emerald-500/10 rounded-xl text-black italic">
                <LockOpen size={24} />
              </div>
              <div>
                <p className="text-sm text-foreground/60">Status do Caixa</p>
                <p className="font-bold text-xl text-foreground">ABERTO</p>
                <p className="text-xs text-black italic mt-1">Fundo inicial: R$ {Number(caixaAberto.opening_balance).toFixed(2)}</p>
              </div>
            </CardGlass>

            <CardGlass className="p-5 flex items-center gap-4 border-l-4 border-l-red-500">
              <div className="p-3 bg-red-500/10 rounded-xl text-red-500">
                <ArrowDownRight size={24} />
              </div>
              <div>
                <p className="text-sm text-foreground/60">Saídas / Despesas</p>
                <p className="font-bold text-xl text-red-500">R$ {totalDespesas.toFixed(2)}</p>
                <p className="text-xs text-foreground/40 mt-1">{transacoes.filter(t => t.type === 'EXPENSE').length} lançamentos hoje</p>
              </div>
            </CardGlass>

            <CardGlass className="p-5 flex items-center gap-4 border-l-4 border-l-amber-500">
              <div className="p-3 bg-amber-500/10 rounded-xl text-amber-500">
                <DollarSign size={24} />
              </div>
              <div>
                <p className="text-sm text-foreground/60">Saldo Físico (Gaveta)</p>
                <p className="font-bold text-xl text-foreground">R$ {totalFisico.toFixed(2)}</p>
                <p className="text-xs text-foreground/40 mt-1">Soma de todo o dinheiro</p>
              </div>
            </CardGlass>
          </div>

          <div className="flex items-center justify-between mt-8 mb-4">
            <h2 className="text-xl font-bold text-foreground">Movimentações de Hoje</h2>
            <div className="flex gap-3">
              {!isReadOnly && (
                <>
                  <Button variant="outline" className="text-red-500 border-red-500/30 hover:bg-red-500/10" onClick={handleFecharCaixa}>
                    Fechar Caixa
                  </Button>
                  <Button variant="primary" onClick={() => setShowForm(!showForm)} className="gap-2">
                    <Plus size={18} /> Nova Despesa
                  </Button>
                </>
              )}
            </div>
          </div>

          {/* Formulario de Nova Despesa */}
          {showForm && (
            <CardGlass className="p-6 mb-6 border border-gold/30">
              <h3 className="font-bold text-lg mb-4 text-foreground">Registrar Pagamento / Despesa</h3>
              <form onSubmit={handleLancarDespesa} className="grid grid-cols-1 md:grid-cols-2 gap-4">

                <div className="space-y-1">
                  <label className="text-sm text-foreground/60">Categoria da Despesa</label>
                  <select
                    value={formCat}
                    onChange={e => setFormCat(e.target.value)}
                    className="w-full bg-background border border-border-subtle rounded-md px-3 py-2 text-foreground focus:border-gold outline-none"
                  >
                    {Object.entries(EXPENSE_CATEGORIES).map(([key, val]) => (
                      <option key={key} value={key}>{val.label}</option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1">
                  <label className="text-sm text-foreground/60">Valor (R$)</label>
                  <input
                    type="number" step="0.01" required
                    value={formAmount} onChange={e => setFormAmount(e.target.value)}
                    className="w-full bg-background border border-border-subtle rounded-md px-3 py-2 text-foreground focus:border-gold outline-none"
                    placeholder="0.00"
                  />
                </div>

                <div className="space-y-1 md:col-span-2">
                  <label className="text-sm text-foreground/60">Descrição / Motivo</label>
                  <input
                    type="text" required
                    value={formDesc} onChange={e => setFormDesc(e.target.value)}
                    className="w-full bg-background border border-border-subtle rounded-md px-3 py-2 text-foreground focus:border-gold outline-none"
                    placeholder="Ex: Troca de lâmpada da recepção, Café e pão de queijo, Pagamento João..."
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-sm text-foreground/60">Forma de Pagamento</label>
                  <select
                    value={formMethod}
                    onChange={e => setFormMethod(e.target.value)}
                    className="w-full bg-background border border-border-subtle rounded-md px-3 py-2 text-foreground focus:border-gold outline-none"
                  >
                    <option value="DINHEIRO">Dinheiro (Sai do Caixa)</option>
                    <option value="PIX">PIX (Sai do Banco)</option>
                    <option value="CARTAO">Cartão</option>
                  </select>
                </div>

                <div className="md:col-span-2 flex justify-end gap-3 mt-4">
                  <Button type="button" variant="ghost" onClick={() => setShowForm(false)}>Cancelar</Button>
                  <Button type="submit" variant="primary" className="bg-red-600 hover:bg-red-700 text-white border-none">
                    Confirmar Saída
                  </Button>
                </div>
              </form>
            </CardGlass>
          )}

          {/* Tabela de transações */}
          <CardGlass className="overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="bg-foreground/5 border-b border-border-subtle">
                    <th className="p-4 text-sm font-semibold text-foreground/60">Tipo</th>
                    <th className="p-4 text-sm font-semibold text-foreground/60">Descrição</th>
                    <th className="p-4 text-sm font-semibold text-foreground/60">Método</th>
                    <th className="p-4 text-sm font-semibold text-foreground/60 text-right">Valor</th>
                  </tr>
                </thead>
                <tbody>
                  {transacoes.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="p-8 text-center text-foreground/40">
                        Nenhuma despesa ou movimentação lançada neste caixa hoje.
                      </td>
                    </tr>
                  ) : (
                    transacoes.map(t => {
                      const cat = EXPENSE_CATEGORIES[t.category] || EXPENSE_CATEGORIES.OTHER;
                      const Icon = cat.icon;
                      const isIncome = t.type === 'INCOME';

                      return (
                        <tr key={t.id} className="border-b border-border-subtle/50 hover:bg-foreground/5 transition-colors">
                          <td className="p-4">
                            <div className="flex items-center gap-2">
                              <span className={`p-2 rounded-lg ${cat.color}`}>
                                <Icon size={16} />
                              </span>
                              <span className="text-sm font-medium text-foreground">{cat.label}</span>
                            </div>
                          </td>
                          <td className="p-4">
                            <p className="text-sm text-foreground">{t.description}</p>
                            <p className="text-xs text-foreground/40 mt-0.5">{new Date(t.transaction_date).toLocaleTimeString('pt-BR')}</p>
                          </td>
                          <td className="p-4">
                            <span className="text-xs font-semibold px-2 py-1 bg-foreground/10 rounded-md">
                              {t.payment_method}
                            </span>
                          </td>
                          <td className="p-4 text-right">
                            <span className={`font-bold ${isIncome ? 'text-black italic' : 'text-red-500'}`}>
                              {isIncome ? '+' : '-'} R$ {Number(t.amount).toFixed(2)}
                            </span>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </CardGlass>
        </>
      )}

      {/* SEÇÃO: HISTÓRICO DE ATENDIMENTOS E CONTABILIZAÇÃO DA GESTÃO */}
      <div className="mt-12 space-y-5 pt-8 border-t border-[var(--border-subtle)]">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h2 className="text-xl font-bold text-foreground flex items-center gap-2">
              <ShieldCheck size={22} className="text-gold" />
              Conferência & Contabilização dos Atendimentos (Gestão)
            </h2>
            <p className="text-xs text-foreground/60 mt-0.5">
              Validação gerencial dos fechamentos prévios realizados pela secretaria. Somente após a confirmação aqui os valores são oficializados no financeiro.
            </p>
          </div>

          {/* Filtro de Data */}
          <div className="flex items-center gap-2 self-start sm:self-auto">
            <span className="text-xs text-foreground/60 flex items-center gap-1 font-medium">
              <Calendar size={14} /> Data:
            </span>
            <input
              type="date"
              value={dataFiltro}
              onChange={(e) => {
                setDataFiltro(e.target.value);
                carregarAtendimentosDia(e.target.value);
              }}
              className="bg-background border border-border-subtle rounded-md px-3 py-1.5 text-xs text-foreground focus:border-gold outline-none"
            />
            <Button
              variant="outline"
              size="sm"
              onClick={() => carregarAtendimentosDia(dataFiltro)}
              className="text-xs py-1.5 px-3 h-auto"
            >
              Atualizar
            </Button>
          </div>
        </div>

        {/* ALERTA DE FECHAMENTOS PRÉVIOS PENDENTES DA SECRETARIA */}
        {preFechadosPendentes.length > 0 && (
          <div className="p-4 rounded-xl bg-gradient-to-r from-amber-500/15 via-amber-500/10 to-transparent border border-amber-500/30 flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div className="flex items-start gap-3">
              <div className="p-2.5 rounded-lg bg-amber-500/20 text-amber-500 shrink-0 mt-0.5">
                <Clock size={20} className="animate-pulse" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-foreground flex items-center gap-2">
                  Fechamentos Prévios da Secretaria Aguardando Conferência
                  <span className="text-xs px-2 py-0.5 rounded-full bg-amber-500 text-black font-extrabold">
                    {preFechadosPendentes.length} pendente(s)
                  </span>
                </h3>
                <p className="text-xs text-foreground/70 mt-1 max-w-2xl">
                  A recepção liberou as clientes e registrou o pré-fechamento no total de <strong className="text-amber-500 font-bold">R$ {totalPendenteGestao.toFixed(2)}</strong>.
                  Confira os valores abaixo e clique em <strong>Confirmar e Contabilizar</strong> para oficializar no caixa e financeiro do Studio.
                </p>
              </div>
            </div>

            {!isReadOnly && (
              <div className="flex items-center gap-2 shrink-0">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={batchLoading}
                  onClick={handleConfirmarTodosPendentes}
                  className="gap-1.5 bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-600 hover:to-amber-700 text-black font-bold border-none shadow-md shadow-amber-500/20 text-xs py-2 px-3"
                >
                  <CheckCheck size={16} />
                  {batchLoading ? 'Confirmando...' : 'Confirmar Todos da Secretaria'}
                </Button>
              </div>
            )}
          </div>
        )}

        {/* Resumo Gerencial: Confirmado vs Pendente + Fundo de Insumos para Recompra */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
          <CardGlass className="p-4 border-l-4 border-l-emerald-600 bg-emerald-500/5">
            <div className="flex items-center justify-between">
              <span className="text-xs text-foreground/70 font-semibold">Contabilizado (Gestão)</span>
              <span className="p-1.5 bg-emerald-100 text-emerald-800 rounded-md"><ShieldCheck size={14} /></span>
            </div>
            <p className="text-xl font-black text-emerald-700 mt-1">
              R$ {totalConfirmadoGestao.toFixed(2)}
            </p>
            <p className="text-[11px] text-stone-600 font-medium mt-0.5">
              Líq. s/ Insumos: R$ {faturamentoLiquidoSemInsumosConfirmado.toFixed(2)} ({contabilizadosGestao.length})
            </p>
          </CardGlass>

          <CardGlass className="p-4 border-l-4 border-l-orange-600 bg-orange-500/10 ring-1 ring-orange-500/20">
            <div className="flex items-center justify-between">
              <span className="text-xs text-orange-950 font-extrabold">Separar p/ Recompra (Insumos)</span>
              <span className="p-1.5 bg-orange-100 text-orange-800 rounded-md"><Beaker size={14} /></span>
            </div>
            <p className="text-xl font-black text-orange-800 mt-1">
              R$ {totalInsumosDia.toFixed(2)}
            </p>
            <p className="text-[11px] text-stone-700 font-semibold mt-0.5">
              Conf.: R$ {totalInsumosConfirmado.toFixed(2)} {totalInsumosPendente > 0 ? `| Pend.: R$ ${totalInsumosPendente.toFixed(2)}` : `(${atendimentosComInsumosDia.length} atend.)`}
            </p>
          </CardGlass>

          <CardGlass className="p-4 border-l-4 border-l-amber-600 bg-amber-500/5">
            <div className="flex items-center justify-between">
              <span className="text-xs text-foreground/70 font-semibold">Aguardando Gestão</span>
              <span className="p-1.5 bg-amber-100 text-amber-800 rounded-md"><Clock size={14} /></span>
            </div>
            <p className="text-xl font-black text-amber-800 mt-1">
              R$ {totalPendenteGestao.toFixed(2)}
            </p>
            <p className="text-[11px] text-stone-600 font-medium mt-0.5">{preFechadosPendentes.length} pré-fechado(s) secretaria</p>
          </CardGlass>

          <CardGlass className="p-4 border-l-4 border-l-gold bg-gold/5">
            <div className="flex items-center justify-between">
              <span className="text-xs text-foreground/70 font-semibold">Dinheiro Contabilizado</span>
              <span className="p-1.5 bg-gold/15 text-gold-dim rounded-md"><Banknote size={14} /></span>
            </div>
            <p className="text-xl font-black text-foreground mt-1">
              R$ {totalDinheiroConfirmado.toFixed(2)}
            </p>
            <p className="text-[11px] text-stone-600 font-medium mt-0.5">Espécie confirmada</p>
          </CardGlass>

          <CardGlass className="p-4 border-l-4 border-l-blue-600 bg-blue-500/5">
            <div className="flex items-center justify-between">
              <span className="text-xs text-foreground/70 font-semibold">Cartões e PIX Contabilizados</span>
              <span className="p-1.5 bg-blue-100 text-blue-800 rounded-md"><CreditCard size={14} /></span>
            </div>
            <p className="text-xl font-black text-foreground mt-1">
              R$ {(totalCartoesConfirmado + totalPixConfirmado).toFixed(2)}
            </p>
            <p className="text-[11px] text-stone-600 font-medium mt-0.5">PIX R$ {totalPixConfirmado.toFixed(2)} | Cartões R$ {totalCartoesConfirmado.toFixed(2)}</p>
          </CardGlass>
        </div>

        {/* PAINEL EXCLUSIVO: DISCRIMINAÇÃO EM SEPARADO DO QUE FOI GERADO COM INSUMOS (PARA RECOMPRA DE ESTOQUE) */}
        <CardGlass className="p-5 border-2 border-orange-500/30 bg-gradient-to-br from-orange-500/10 via-amber-500/5 to-transparent space-y-4">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-orange-500/20 pb-4">
            <div className="flex items-start gap-3">
              <div className="p-2.5 rounded-xl bg-orange-500/20 text-orange-700 border border-orange-500/30 shrink-0 mt-0.5">
                <Beaker size={22} />
              </div>
              <div>
                <h3 className="text-base font-extrabold text-foreground flex flex-wrap items-center gap-2">
                  Discriminação de Insumos no Fechamento — Fundo de Recompra de Produtos
                  <span className="text-[11px] px-2.5 py-0.5 rounded-full bg-orange-600 text-white font-bold uppercase tracking-wider">
                    Separar do Financeiro
                  </span>
                </h3>
                <p className="text-xs text-foreground/70 mt-1 max-w-3xl">
                  Relatório isolado exclusivamente do que foi gasto/gerado com <strong>insumos de bancada</strong> (coloração, pó descolorante, oxidante, ampolas, etc.) nesta data para que a gestão separe este valor do faturamento e realize a reposição do estoque.
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 shrink-0">
              <div className="px-3.5 py-2 rounded-xl bg-orange-100/90 border border-orange-300 text-right">
                <span className="text-[10px] uppercase font-bold text-orange-900 block">Separar p/ Recompra (Total)</span>
                <span className="text-lg font-black font-mono text-orange-950">R$ {totalInsumosDia.toFixed(2)}</span>
                <span className="text-[10px] text-orange-800 font-semibold block">
                  {insumosConsolidadosDia.length} produto(s) • {atendimentosComInsumosDia.length} atend.
                </span>
              </div>
              <div className="px-3.5 py-2 rounded-xl bg-emerald-100/80 border border-emerald-300 text-right">
                <span className="text-[10px] uppercase font-bold text-emerald-900 block">Já Contabilizado p/ Separar</span>
                <span className="text-lg font-black font-mono text-emerald-950">R$ {totalInsumosConfirmado.toFixed(2)}</span>
                <span className="text-[10px] text-emerald-800 font-semibold block">
                  Pend. conferência: R$ {totalInsumosPendente.toFixed(2)}
                </span>
              </div>
              <div className="px-3.5 py-2 rounded-xl bg-stone-100 border border-stone-300 text-right">
                <span className="text-[10px] uppercase font-bold text-stone-700 block">Faturamento Líq. (s/ Insumos)</span>
                <span className="text-lg font-black font-mono text-stone-900">R$ {faturamentoLiquidoSemInsumosTotal.toFixed(2)}</span>
                <span className="text-[10px] text-stone-600 font-semibold block">
                  Bruto do dia: R$ {(totalConfirmadoGestao + totalPendenteGestao).toFixed(2)}
                </span>
              </div>
            </div>
          </div>

          {insumosConsolidadosDia.length === 0 ? (
            <div className="p-4 rounded-xl bg-foreground/5 border border-border-subtle text-center text-xs text-foreground/60">
              Nenhum consumo de insumo foi registrado nos atendimentos concluídos desta data ({dataFiltro}).
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              {/* Tabela 1: Consolidado por Produto para Recompra */}
              <div className="rounded-xl border border-orange-500/25 bg-background/80 overflow-hidden">
                <div className="px-4 py-2.5 bg-orange-500/10 border-b border-orange-500/20 flex items-center justify-between">
                  <span className="text-xs font-extrabold uppercase tracking-wider text-orange-950 flex items-center gap-1.5">
                    <Scale size={14} className="text-orange-700" />
                    1. Produtos Gastos no Dia (Lista p/ Recompra)
                  </span>
                  <span className="text-[11px] font-bold text-orange-900">
                    {insumosConsolidadosDia.length} {insumosConsolidadosDia.length === 1 ? 'item consumido' : 'itens consumidos'}
                  </span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="border-b border-border-subtle bg-foreground/5 text-[11px] text-foreground/70 uppercase">
                        <th className="p-2.5 font-bold">Produto / Insumo</th>
                        <th className="p-2.5 font-bold text-center">Qtd. Gasta</th>
                        <th className="p-2.5 font-bold text-right">Custo Unit.</th>
                        <th className="p-2.5 font-bold text-right">Separar (R$)</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border-subtle/50">
                      {insumosConsolidadosDia.map((item, idx) => (
                        <tr key={idx} className="hover:bg-foreground/5">
                          <td className="p-2.5">
                            <p className="font-bold text-foreground">{item.nome}</p>
                            <p className="text-[10px] text-foreground/50">
                              Usado em {item.atendimentosCount} {item.atendimentosCount === 1 ? 'atendimento' : 'atendimentos'}
                            </p>
                          </td>
                          <td className="p-2.5 text-center font-mono font-bold text-foreground">
                            {item.qtdTotal} {item.unidade}
                          </td>
                          <td className="p-2.5 text-right font-mono text-foreground/60">
                            R$ {item.custoUnitarioMedio.toFixed(2)}/{item.unidade}
                          </td>
                          <td className="p-2.5 text-right font-mono font-black text-orange-800">
                            R$ {item.custoTotal.toFixed(2)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr className="bg-orange-500/15 border-t border-orange-500/30 font-bold">
                        <td colSpan={3} className="p-2.5 text-xs uppercase text-orange-950">
                          Total a Separar do Financeiro p/ Recompra:
                        </td>
                        <td className="p-2.5 text-right font-mono text-sm font-black text-orange-950">
                          R$ {totalInsumosDia.toFixed(2)}
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </div>

              {/* Tabela 2: Discriminação de Insumos por Atendimento */}
              <div className="rounded-xl border border-orange-500/25 bg-background/80 overflow-hidden">
                <div className="px-4 py-2.5 bg-orange-500/10 border-b border-orange-500/20 flex items-center justify-between">
                  <span className="text-xs font-extrabold uppercase tracking-wider text-orange-950 flex items-center gap-1.5">
                    <Receipt size={14} className="text-orange-700" />
                    2. Origem dos Insumos por Atendimento
                  </span>
                  <span className="text-[11px] font-bold text-orange-900">
                    {atendimentosComInsumosDia.length} {atendimentosComInsumosDia.length === 1 ? 'atendimento com insumo' : 'atendimentos com insumos'}
                  </span>
                </div>
                <div className="overflow-x-auto max-h-64 overflow-y-auto">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="border-b border-border-subtle bg-foreground/5 text-[11px] text-foreground/70 uppercase">
                        <th className="p-2.5 font-bold">Cliente / Serviço</th>
                        <th className="p-2.5 font-bold">Insumos Utilizados</th>
                        <th className="p-2.5 font-bold text-right">Separar (R$)</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border-subtle/50">
                      {atendimentosComInsumosDia.map(ag => {
                        const cli = clientes.find(c => c.id === ag.cliente_id);
                        const srv = getServicoNome(ag.servico_id, servicos);
                        const prof = getProfissionalNome(ag.profissional_id, profissionais);
                        const itensIns = obterInsumosAtendimento(ag);
                        const custoIns = getCustoInsumosEfetivo(ag);
                        return (
                          <tr key={ag.id} className="hover:bg-foreground/5">
                            <td className="p-2.5 align-top">
                              <p className="font-bold text-foreground">{ag.hora_inicio} • {cli?.nome || 'Cliente'}</p>
                              <p className="text-[10px] text-foreground/60">{srv} ({prof})</p>
                            </td>
                            <td className="p-2.5 align-top">
                              <div className="space-y-0.5">
                                {itensIns.map((ins, iIdx) => (
                                  <div key={iIdx} className="text-[11px] text-foreground/80 flex items-center justify-between gap-2">
                                    <span>• {ins.name} <strong className="font-mono">({ins.qty_used}{ins.unit})</strong></span>
                                    <span className="font-mono text-foreground/60">R$ {ins.custo_total.toFixed(2)}</span>
                                  </div>
                                ))}
                              </div>
                            </td>
                            <td className="p-2.5 text-right font-mono font-black text-orange-800 align-top">
                              R$ {custoIns.toFixed(2)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
        </CardGlass>

        {/* Abas de Filtro de Status */}
        <div className="flex items-center gap-2 border-b border-border-subtle pb-2">
          <span className="text-xs text-foreground/70 font-semibold flex items-center gap-1 mr-1">
            <Filter size={13} /> Filtrar:
          </span>
          <button
            onClick={() => setFiltroStatus('TODOS')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${filtroStatus === 'TODOS'
                ? 'bg-foreground text-background shadow-sm'
                : 'text-foreground/70 hover:text-foreground hover:bg-foreground/5'
              }`}
          >
            Todos ({agendamentosDia.length})
          </button>
          <button
            onClick={() => setFiltroStatus('PENDING_CONFIRMATION')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 ${filtroStatus === 'PENDING_CONFIRMATION'
                ? 'bg-amber-600 text-white shadow-sm'
                : 'text-amber-800 hover:bg-amber-100/70 border border-amber-200/60'
              }`}
          >
            <Clock size={13} /> Aguardando Gestão ({preFechadosPendentes.length})
          </button>
          <button
            onClick={() => setFiltroStatus('CONFIRMED')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 ${filtroStatus === 'CONFIRMED'
                ? 'bg-emerald-600 text-white shadow-sm'
                : 'text-emerald-800 hover:bg-emerald-100/70 border border-emerald-200/60'
              }`}
          >
            <ShieldCheck size={13} /> Contabilizados Gestão ({contabilizadosGestao.length})
          </button>
        </div>

        {/* Tabela de Atendimentos do Dia com Fechamento e Contabilização */}
        <CardGlass className="overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-foreground/5 border-b border-border-subtle">
                  <th className="p-4 text-xs font-bold text-foreground/80 uppercase tracking-wider">Horário</th>
                  <th className="p-4 text-xs font-bold text-foreground/80 uppercase tracking-wider">Cliente</th>
                  <th className="p-4 text-xs font-bold text-foreground/80 uppercase tracking-wider">Procedimento / Profissional</th>
                  <th className="p-4 text-xs font-bold text-foreground/80 uppercase tracking-wider">Forma Declarada</th>
                  <th className="p-4 text-xs font-bold text-foreground/80 uppercase tracking-wider text-right">Valor</th>
                  <th className="p-4 text-xs font-bold text-foreground/80 uppercase tracking-wider text-center">Status Atendimento</th>
                  <th className="p-4 text-xs font-bold text-foreground/80 uppercase tracking-wider text-center">Status Financeiro</th>
                  <th className="p-4 text-xs font-bold text-foreground/80 uppercase tracking-wider text-center">Ações da Gestão</th>
                </tr>
              </thead>
              <tbody>
                {loadingAtendimentos ? (
                  <tr>
                    <td colSpan={8} className="p-8 text-center text-foreground/50">
                      Carregando atendimentos do dia...
                    </td>
                  </tr>
                ) : agendamentosFiltrados.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="p-8 text-center text-foreground/40">
                      Nenhum agendamento encontrado para o filtro selecionado nesta data ({dataFiltro}).
                    </td>
                  </tr>
                ) : (
                  agendamentosFiltrados.map(ag => {
                    const cli = clientes.find(c => c.id === ag.cliente_id);
                    const nomeCliente = cli?.nome || 'Cliente';
                    const cpfCliente = cli?.cpf;
                    const nomeServico = getServicoNome(ag.servico_id, servicos);
                    const nomeProf = getProfissionalNome(ag.profissional_id, profissionais);
                    const valor = getValorEfetivo(ag);
                    const insumosLinha = obterInsumosAtendimento(ag);
                    const custoInsumosLinha = getCustoInsumosEfetivo(ag);

                    const isPendingConfirmation = ag.status === 'concluido' && ag.financial_status === 'PENDING_CONFIRMATION';
                    const isConfirmed = ag.status === 'concluido' && (ag.financial_status === 'CONFIRMED' || !ag.financial_status);
                    const isUnificado = Boolean(ag.unificado_em_id);
                    const procedimentosLinha = obterProcedimentosAtendimento(ag);
                    const isMultiProf = procedimentosLinha.length > 1 || Boolean(ag.comanda_unificada && ag.comanda_unificada.procedimentos && ag.comanda_unificada.procedimentos.length > 0);
                    const agendamentoPai = isUnificado ? agendamentosDia.find(x => x.id === ag.unificado_em_id) : null;

                    return (
                      <tr
                        key={ag.id}
                        className={`border-b border-border-subtle/50 transition-colors ${isPendingConfirmation ? 'bg-amber-500/5 hover:bg-amber-500/10' : 'hover:bg-foreground/5'
                          }`}
                      >
                        <td className="p-4 text-sm font-mono font-medium text-foreground">
                          {ag.hora_inicio || '—'}
                        </td>
                        <td className="p-4">
                          <p className="text-sm font-bold text-foreground">{nomeCliente}</p>
                          <p className="text-xs text-foreground/50 font-mono mt-0.5">
                            {cpfCliente ? `CPF: ${cpfCliente}` : <span className="text-stone-500 font-medium text-[11px]">Sem CPF</span>}
                          </p>
                        </td>
                        <td className="p-4">
                          {isMultiProf ? (
                            <div className="space-y-1.5">
                              <div className="flex items-center gap-1.5">
                                <span className="text-[11px] px-2.5 py-0.5 rounded-full bg-gold/15 text-gold font-bold border border-gold/30 inline-flex items-center gap-1 shadow-sm">
                                  <Sparkles size={11} className="text-gold" /> {procedimentosLinha.length} {procedimentosLinha.length === 1 ? 'procedimento realizado' : 'procedimentos realizados'}
                                </span>
                              </div>
                              <div className="space-y-1">
                                {procedimentosLinha.map((p, idx) => (
                                  <div key={idx} className="flex items-center justify-between text-xs bg-foreground/5 px-2.5 py-1 rounded-md border border-white/5">
                                    <div className="flex items-center gap-1.5">
                                      <Scissors size={11} className="text-gold" />
                                      <span className="font-semibold text-foreground">{p.servico_nome}</span>
                                      <span className="text-foreground/40">•</span>
                                      <span className="text-foreground/70">{p.profissional_nome}</span>
                                    </div>
                                    <div className="flex items-center gap-2">
                                      {p.desconto_valor > 0 && (
                                        <span className="text-amber-800 font-bold text-[10px]">
                                          Desc: -R$ {p.desconto_valor.toFixed(2)}
                                        </span>
                                      )}
                                      <span className="font-mono text-foreground/80 font-bold">
                                        R$ {(p.preco_tabela - p.desconto_valor).toFixed(2)}
                                      </span>
                                    </div>
                                  </div>
                                ))}
                              </div>
                              {((ag.comanda_unificada?.produtos_venda && ag.comanda_unificada.produtos_venda.length > 0) || (ag.comanda_unificada?.produtos_comprados && ag.comanda_unificada.produtos_comprados.length > 0)) && (
                                <p className="text-[11px] text-teal-800 font-bold font-mono flex items-center gap-1 pt-0.5">
                                  <ShoppingBag size={11} /> {(ag.comanda_unificada?.produtos_venda?.length || ag.comanda_unificada?.produtos_comprados?.length || 0)} produto(s) vendidos no balcão inclusos
                                </p>
                              )}
                              {custoInsumosLinha > 0 && (
                                <div className="mt-1 p-2 rounded-lg bg-orange-500/10 border border-orange-500/25 space-y-1">
                                  <p className="text-[11px] text-orange-900 font-extrabold font-mono flex items-center justify-between gap-2">
                                    <span className="flex items-center gap-1"><Beaker size={11} /> Separar p/ Recompra (Insumos):</span>
                                    <span>R$ {custoInsumosLinha.toFixed(2)}</span>
                                  </p>
                                  <div className="flex flex-wrap gap-1">
                                    {insumosLinha.map((ins, iIdx) => (
                                      <span key={iIdx} className="text-[10px] px-1.5 py-0.5 rounded bg-orange-100 text-orange-950 font-semibold border border-orange-200">
                                        {ins.name}: {ins.qty_used}{ins.unit} (R$ {ins.custo_total.toFixed(2)})
                                      </span>
                                    ))}
                                  </div>
                                </div>
                              )}
                            </div>
                          ) : isUnificado ? (
                            <div>
                              <p className="text-sm font-medium text-foreground">{nomeServico}</p>
                              <div className="flex items-center gap-2 mt-1">
                                <span className="text-xs text-foreground/60">Prof.: {nomeProf}</span>
                                <span className="text-[10px] px-2 py-0.5 rounded-full bg-blue-100 text-blue-900 font-bold border border-blue-300 flex items-center gap-1">
                                  <Layers size={10} /> Integrado na Comanda Conjunta
                                </span>
                              </div>
                            </div>
                          ) : (
                            <div>
                              <p className="text-sm font-medium text-foreground">{nomeServico}</p>
                              <div className="flex flex-wrap items-center gap-1.5 mt-0.5">
                                <span className="text-xs text-foreground/60">Prof.: {nomeProf}</span>
                                {ag.auxiliares_ids && ag.auxiliares_ids.length > 0 && (
                                  <span className="text-[11px] px-2.5 py-0.5 rounded-full bg-purple-100 text-purple-950 font-bold border border-purple-300 flex items-center gap-1 shadow-xs">
                                    <Users size={12} className="text-purple-800" /> +{ag.auxiliares_ids.length} Aux: {ag.auxiliares_ids.map(aid => getProfissionalNome(aid, profissionais)).join(', ')}
                                  </span>
                                )}
                              </div>
                              {custoInsumosLinha > 0 && (
                                <div className="mt-1.5 p-2 rounded-lg bg-orange-500/10 border border-orange-500/25 space-y-1">
                                  <p className="text-[11px] text-orange-900 font-extrabold font-mono flex items-center justify-between gap-2">
                                    <span className="flex items-center gap-1"><Beaker size={11} /> Separar p/ Recompra (Insumos):</span>
                                    <span>R$ {custoInsumosLinha.toFixed(2)}</span>
                                  </p>
                                  <div className="flex flex-wrap gap-1">
                                    {insumosLinha.map((ins, iIdx) => (
                                      <span key={iIdx} className="text-[10px] px-1.5 py-0.5 rounded bg-orange-100 text-orange-950 font-semibold border border-orange-200">
                                        {ins.name}: {ins.qty_used}{ins.unit} (R$ {ins.custo_total.toFixed(2)})
                                      </span>
                                    ))}
                                  </div>
                                </div>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="p-4">
                          {isUnificado ? (
                            <span className="text-xs px-2.5 py-0.5 rounded-full font-bold bg-blue-100 text-blue-900 border border-blue-300 inline-flex items-center gap-1 shadow-xs">
                              <Layers size={11} /> Comanda Única
                            </span>
                          ) : (() => {
                            const m = (ag.payment_method || '').toUpperCase();
                            if (m === 'DINHEIRO') {
                              return <span className="text-xs px-2.5 py-0.5 rounded-full font-bold bg-amber-100 text-amber-950 border border-amber-300 inline-flex items-center gap-1 shadow-xs"><Banknote size={12} /> Dinheiro</span>;
                            }
                            if (m === 'PIX') {
                              return <span className="text-xs px-2.5 py-0.5 rounded-full font-bold bg-emerald-100 text-emerald-950 border border-emerald-300 inline-flex items-center gap-1 shadow-xs"><Smartphone size={12} /> PIX</span>;
                            }
                            if (m.includes('CREDITO') || m.includes('CRÉDITO')) {
                              return <span className="text-xs px-2.5 py-0.5 rounded-full font-bold bg-blue-100 text-blue-950 border border-blue-300 inline-flex items-center gap-1 shadow-xs"><CreditCard size={12} /> C. Crédito</span>;
                            }
                            if (m.includes('DEBITO') || m.includes('DÉBITO')) {
                              return <span className="text-xs px-2.5 py-0.5 rounded-full font-bold bg-indigo-100 text-indigo-950 border border-indigo-300 inline-flex items-center gap-1 shadow-xs"><CreditCard size={12} /> C. Débito</span>;
                            }
                            if (m) {
                              return <span className="text-xs px-2.5 py-0.5 rounded-full font-bold bg-stone-100 text-stone-900 border border-stone-300 inline-flex items-center gap-1 shadow-xs">💳 {ag.payment_method}</span>;
                            }
                            return <span className="text-xs text-stone-500 font-medium">Aguardando</span>;
                          })()}
                        </td>
                        <td className="p-4 text-right">
                          {isUnificado ? (
                            <div className="flex flex-col items-end">
                              <span className="font-mono text-xs text-foreground/40 line-through">
                                R$ {getServicoPreco(ag.servico_id, servicos).toFixed(2)}
                              </span>
                              <span className="text-[11px] text-blue-700 font-bold">
                                Faturado em conjunto
                              </span>
                            </div>
                          ) : (
                            <div className="flex flex-col items-end">
                              <span className={`font-black text-sm ${isConfirmed
                                  ? 'text-emerald-700'
                                  : isPendingConfirmation
                                    ? 'text-amber-800'
                                    : 'text-stone-900'
                                }`}>
                                R$ {valor.toFixed(2)}
                              </span>
                              {custoInsumosLinha > 0 && (
                                <span className="text-[10px] font-mono font-bold text-orange-800 bg-orange-100 px-1.5 py-0.5 rounded border border-orange-200 mt-0.5">
                                  Insumos: R$ {custoInsumosLinha.toFixed(2)}
                                </span>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="p-4 text-center">
                          <span className={`text-[11px] uppercase px-2.5 py-0.5 rounded-full font-bold border shadow-xs
                            ${ag.status === 'concluido'
                              ? 'bg-emerald-100 text-emerald-900 border-emerald-300'
                              : ag.status === 'em_atendimento'
                                ? 'bg-blue-100 text-blue-900 border-blue-300'
                                : ag.status === 'cancelado' || ag.status === 'no_show'
                                  ? 'bg-red-100 text-red-900 border-red-300'
                                  : 'bg-amber-100 text-amber-950 border-amber-300'}`}
                          >
                            {STATUS_LABELS[ag.status] || ag.status}
                          </span>
                        </td>
                        <td className="p-4 text-center">
                          {isUnificado ? (
                            <div className="flex flex-col items-center gap-0.5">
                              <span className="text-[11px] px-2.5 py-0.5 rounded-full font-bold bg-blue-100 text-blue-900 border border-blue-300 inline-flex items-center gap-1 shadow-xs">
                                <Layers size={11} /> Unificado
                              </span>
                              <span className="text-[10px] text-foreground/50 font-medium">Comanda da Cliente</span>
                            </div>
                          ) : isPendingConfirmation ? (
                            <div className="flex flex-col items-center gap-0.5">
                              <span className="text-[11px] px-2.5 py-0.5 rounded-full font-bold bg-amber-100 text-amber-950 border border-amber-300 inline-flex items-center gap-1 shadow-xs">
                                <Clock size={12} className="animate-spin text-amber-700" /> Pré-fechado ({ag.pre_fechado_por || 'Cadeira'})
                              </span>
                              <span className="text-[10px] text-stone-600 font-semibold">Aguardando Gestão</span>
                            </div>
                          ) : isConfirmed ? (
                            <div className="flex flex-col items-center gap-0.5">
                              <span className="text-[11px] px-2.5 py-0.5 rounded-full font-bold bg-emerald-100 text-emerald-950 border border-emerald-300 inline-flex items-center gap-1 shadow-xs">
                                <ShieldCheck size={12} className="text-emerald-700" /> Contabilizado
                              </span>
                              <span className="text-[10px] text-stone-600 font-mono font-semibold">Oficial</span>
                            </div>
                          ) : (
                            <span className="text-xs text-stone-500 font-medium">Ainda não concluído</span>
                          )}
                        </td>
                        <td className="p-4 text-center">
                          {isUnificado ? (
                            <div className="flex items-center justify-center">
                              <button
                                onClick={() => {
                                  if (agendamentoPai) {
                                    handleAbrirExtratoFaturamento(agendamentoPai);
                                  } else {
                                    toast.warning('A comanda principal está registrada em outro lote ou registro.');
                                  }
                                }}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-foreground/10 hover:bg-foreground/20 text-foreground transition-colors border border-border-subtle"
                                title="Ver a comanda unificada da cliente"
                              >
                                <Eye size={13} /> Ver Comanda Conjunta
                              </button>
                            </div>
                          ) : (
                            <div className="flex flex-wrap items-center justify-center gap-1.5">
                              {/* Botão Unificado de Extrato & Faturamento */}
                              <button
                                onClick={() => handleAbrirExtratoFaturamento(ag)}
                                className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold transition-all shadow-sm ${
                                  isPendingConfirmation
                                    ? 'bg-gold/20 hover:bg-gold/30 text-gold border border-gold/40'
                                    : isMultiProf
                                      ? 'bg-gold/15 text-gold border border-gold/40 hover:bg-gold hover:text-black'
                                      : 'bg-foreground/10 hover:bg-foreground/20 text-foreground border border-border-subtle'
                                }`}
                                title="Conferir extrato discriminado, forma de pagamento, divisão em 3 partes e faturar"
                              >
                                <Receipt size={13} />
                                {isPendingConfirmation ? 'Extrato & Faturar' : (isMultiProf ? 'Extrato Discriminado' : 'Extrato')}
                              </button>

                              {isPendingConfirmation ? (
                                !isReadOnly ? (
                                  <button
                                    onClick={() => handleConfirmarGestao(ag)}
                                    disabled={actionLoadingId === ag.id}
                                    className="px-2.5 py-1.5 rounded-lg text-xs font-bold bg-emerald-600 hover:bg-emerald-500 text-white transition-all flex items-center gap-1 shadow-sm shadow-emerald-600/30 disabled:opacity-50"
                                    title="Confirmar conferência rápida e contabilizar oficialmente no financeiro"
                                  >
                                    <CheckCircle2 size={13} />
                                    {actionLoadingId === ag.id ? 'Gravando...' : 'Confirmar'}
                                  </button>
                                ) : (
                                  <span className="text-[11px] text-amber-500 font-semibold px-2 py-1 bg-amber-500/10 rounded border border-amber-500/20">
                                    Aguardando Gestão
                                  </span>
                                )
                              ) : isConfirmed ? (
                                <>
                                  {cpfCliente ? (
                                    <Link
                                      href={`/admin/notas-fiscais?cpf=${cpfCliente.replace(/\D/g, '')}&agendamentoId=${ag.id}`}
                                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold bg-gold/10 text-gold border border-gold/30 hover:bg-gold hover:text-black transition-colors"
                                      title="Emitir Nota Fiscal para este atendimento contabilizado"
                                    >
                                      <FileText size={13} /> Emitir NF
                                    </Link>
                                  ) : (
                                    <Link
                                      href="/admin/clientes"
                                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-bold bg-amber-100 text-amber-900 border border-amber-300 hover:bg-amber-200"
                                      title="Cadastre o CPF do cliente na aba Clientes para emitir nota"
                                    >
                                      <AlertTriangle size={12} /> Cadastrar CPF
                                    </Link>
                                  )}
                                </>
                              ) : (
                                <span className="text-xs text-stone-400 font-semibold">—</span>
                              )}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </CardGlass>
      </div>

      {/* MODAL UNIFICADO: EXTRATO DISCRIMINADO & CONFERÊNCIA DE FATURAMENTO DA GESTÃO */}
      {extratoComandaAppt && (() => {
        const ag = extratoComandaAppt;
        const cli = clientes.find(c => c.id === ag.cliente_id);
        const comanda = ag.comanda_unificada;
        // Procedimentos a listar (Serviço Principal + Todos os Serviços Adicionais / Sub-serviços + Comanda Unificada)
        const procedimentos = obterProcedimentosAtendimento(ag);
        const isMulti = procedimentos.length > 1 || Boolean(comanda && comanda.procedimentos && comanda.procedimentos.length > 0);

        const subtotalServicos = procedimentos.reduce((acc: number, p) => acc + p.preco_tabela, 0);
        const totalDescontos = procedimentos.reduce((acc: number, p) => acc + p.desconto_valor, 0);
        const produtosComprados = (comanda?.produtos_venda && comanda.produtos_venda.length > 0)
          ? comanda.produtos_venda
          : (comanda?.produtos_comprados || []);
        const totalProdutos = produtosComprados.reduce((acc: number, prod: any) => acc + (Number(prod.preco_unitario ?? prod.preco ?? 0) * Number(prod.quantidade ?? prod.qty ?? 1)), 0);
        const insumosListaModal = obterInsumosAtendimento(ag);
        const totalInsumos = getCustoInsumosEfetivo(ag);
        const totalCalculadoComServicosEProdutos = Number((subtotalServicos - totalDescontos + totalProdutos).toFixed(2));
        const valorBasePadrao = totalCalculadoComServicosEProdutos > 0
          ? totalCalculadoComServicosEProdutos
          : ((ag.total_amount != null && Number(ag.total_amount) > 0) ? Number(ag.total_amount) : 0);

        const valorFinalCliente = valorFinalEditado !== ''
          ? (parseFloat(valorFinalEditado.replace(',', '.')) || 0)
          : valorBasePadrao;

        const demoExtrato = calcularDemonstrativo3Partes(ag, valorFinalCliente, profissionais, regrasComissao);
        const isPending = ag.status === 'concluido' && ag.financial_status === 'PENDING_CONFIRMATION';

        return (
          <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-3 sm:p-4 overflow-y-auto">
            <div className="dark bg-[#121214] text-stone-100 border border-gold/40 rounded-2xl w-full max-w-2xl my-6 shadow-2xl space-y-4 max-h-[92vh] flex flex-col overflow-hidden animate-in fade-in zoom-in-95 duration-200">

              {/* Header Unificado */}
              <div className="flex items-center justify-between p-5 border-b border-white/10 bg-gradient-to-r from-gold/15 via-gold/5 to-transparent">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-gold/20 border border-gold/40 flex items-center justify-center text-gold shadow-sm">
                    <Receipt size={22} />
                  </div>
                  <div>
                    <h3 className="font-bold text-lg text-stone-100 flex items-center gap-2">
                      Extrato & Conferência de Faturamento
                    </h3>
                    <p className="text-xs text-stone-400">
                      {isMulti ? 'Comanda Multi-Profissional Consolidada' : 'Conferência do recebimento e divisão em 3 partes'}
                    </p>
                  </div>
                </div>
                <button
                  onClick={() => setExtratoComandaAppt(null)}
                  className="text-stone-400 hover:text-white p-1.5 rounded-lg hover:bg-white/10 transition-colors"
                >
                  <X size={20} />
                </button>
              </div>

              {/* Conteúdo do Modal Unificado */}
              <div className="p-5 space-y-5 overflow-y-auto flex-1 text-sm custom-scrollbar">

                {/* Cartão de Identificação da Cliente e Atendimento */}
                <div className="p-4 rounded-xl bg-white/[0.04] border border-white/10 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div>
                    <p className="text-stone-400 text-[11px] uppercase font-bold tracking-wider">Cliente</p>
                    <p className="font-bold text-base text-stone-100 mt-0.5">{cli?.nome || 'Cliente'}</p>
                    <p className="text-stone-400 font-mono mt-0.5">
                      {cli?.cpf ? `CPF: ${cli.cpf}` : 'Sem CPF informado'} {cli?.telefone ? `• ${cli.telefone}` : ''}
                    </p>
                  </div>
                  <div className="sm:text-right">
                    <p className="text-stone-400 text-[11px] uppercase font-bold tracking-wider">Data e Horário</p>
                    <p className="font-bold text-stone-100 mt-0.5">
                      {ag.data ? new Date(ag.data + 'T12:00:00').toLocaleDateString('pt-BR') : 'Hoje'} às {ag.hora_inicio || '—'}
                    </p>
                    <div className="mt-1 flex items-center sm:justify-end gap-1.5">
                      <span className="text-stone-400">Forma:</span>
                      <span className="font-semibold text-gold uppercase">{modalMetodo || ag.payment_method || 'Não definida'}</span>
                      <span className="text-stone-600">•</span>
                      <span className={`font-bold ${ag.financial_status === 'CONFIRMED' ? 'bg-stone-200 px-2 py-0.5 rounded text-black italic' : 'text-amber-400'}`}>
                        {ag.financial_status === 'CONFIRMED' ? 'Contabilizado' : 'Aguardando Gestão'}
                      </span>
                    </div>
                  </div>
                </div>

                {/* TABELA DE PROCEDIMENTOS DISCRIMINADOS E PROFISSIONAIS EXECUTORES */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <h4 className="text-xs font-bold text-stone-200 uppercase tracking-wider flex items-center gap-1.5">
                      <Scissors size={14} className="text-gold" />
                      Procedimentos Realizados ({procedimentos.length})
                    </h4>
                    <span className="text-[11px] text-stone-400 font-medium">
                      Discriminado por profissional com descontos aplicados
                    </span>
                  </div>

                  <div className="rounded-xl border border-white/10 overflow-hidden bg-black/40">
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs border-collapse">
                        <thead>
                          <tr className="bg-white/[0.06] border-b border-white/10 text-stone-300 font-semibold">
                            <th className="p-3">Procedimento</th>
                            <th className="p-3">Profissional</th>
                            <th className="p-3 text-right">Tabela</th>
                            <th className="p-3 text-right">Desconto Prof.</th>
                            <th className="p-3 text-right">Líquido Procedimento</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-white/5">
                          {procedimentos.map((p, idx) => {
                            const liquido = p.preco_tabela - p.desconto_valor;
                            return (
                              <tr key={idx} className="hover:bg-white/[0.03]">
                                <td className="p-3">
                                  <p className="font-bold text-stone-100">{p.servico_nome}</p>
                                  {p.desconto_motivo && (
                                    <p className="text-[10px] text-amber-400 font-medium italic mt-0.5">
                                      Motivo desconto: "{p.desconto_motivo}"
                                    </p>
                                  )}
                                </td>
                                <td className="p-3">
                                  <span className="font-medium text-stone-300">{p.profissional_nome}</span>
                                </td>
                                <td className="p-3 text-right font-mono text-stone-400">
                                  R$ {p.preco_tabela.toFixed(2)}
                                </td>
                                <td className="p-3 text-right">
                                  {p.desconto_valor > 0 ? (
                                    <span className="font-bold text-amber-400 font-mono">
                                      -R$ {p.desconto_valor.toFixed(2)} ({p.desconto_pct}%)
                                    </span>
                                  ) : (
                                    <span className="text-stone-500 font-mono">—</span>
                                  )}
                                </td>
                                <td className="p-3 text-right font-bold text-stone-100 font-mono">
                                  R$ {liquido.toFixed(2)}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>

                {/* DISCRIMINAÇÃO EM SEPARADO DE INSUMOS PARA RECOMPRA DE ESTOQUE */}
                <div className="p-4 rounded-xl bg-amber-500/10 border-2 border-amber-500/35 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/20 pb-2">
                    <div className="flex items-center gap-2 text-xs font-extrabold uppercase tracking-wider text-amber-300">
                      <Beaker size={15} className="text-amber-400" />
                      Insumos Gastos no Procedimento (Separar do Financeiro p/ Recompra)
                    </div>
                    <span className="px-2.5 py-0.5 rounded-full bg-amber-400 text-black font-black font-mono text-xs">
                      Separar: R$ {totalInsumos.toFixed(2)}
                    </span>
                  </div>

                  {insumosListaModal.length === 0 ? (
                    <p className="text-xs text-stone-400">
                      Nenhum insumo registrado neste atendimento (R$ 0,00 a separar para reposição de estoque).
                    </p>
                  ) : (
                    <div className="rounded-lg border border-amber-500/25 overflow-hidden bg-black/50">
                      <table className="w-full text-left text-xs border-collapse">
                        <thead>
                          <tr className="bg-amber-500/15 text-amber-200 border-b border-amber-500/20 text-[11px] uppercase">
                            <th className="p-2.5 font-bold">Produto / Insumo Utilizado</th>
                            <th className="p-2.5 font-bold text-center">Qtd. Usada</th>
                            <th className="p-2.5 font-bold text-right">Custo Unit.</th>
                            <th className="p-2.5 font-bold text-right">Separar p/ Recompra</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-white/10">
                          {insumosListaModal.map((ins, iIdx) => (
                            <tr key={iIdx} className="hover:bg-white/[0.03]">
                              <td className="p-2.5 font-semibold text-stone-100">
                                {ins.name}
                                {ins.etapa && <span className="text-[10px] text-amber-300/70 ml-1.5">({ins.etapa})</span>}
                              </td>
                              <td className="p-2.5 text-center font-mono font-bold text-amber-200">
                                {ins.qty_used} {ins.unit}
                              </td>
                              <td className="p-2.5 text-right font-mono text-stone-400">
                                R$ {ins.price_per_gram.toFixed(2)}/{ins.unit}
                              </td>
                              <td className="p-2.5 text-right font-mono font-bold text-amber-300">
                                R$ {ins.custo_total.toFixed(2)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                        <tfoot>
                          <tr className="bg-amber-500/20 border-t border-amber-500/30 font-bold">
                            <td colSpan={3} className="p-2.5 text-amber-200 uppercase text-[11px]">
                              Total a Separar do Financeiro p/ Recompra desses Produtos:
                            </td>
                            <td className="p-2.5 text-right font-mono text-sm font-black text-amber-300">
                              R$ {totalInsumos.toFixed(2)}
                            </td>
                          </tr>
                        </tfoot>
                      </table>
                    </div>
                  )}
                </div>

                {/* PRODUTOS COMPRADOS PELA CLIENTE (BALCÃO / HOME CARE) */}
                {produtosComprados.length > 0 && (
                  <div className="p-3.5 rounded-xl bg-teal-500/10 border border-teal-500/30 space-y-1.5">
                    <div className="flex items-center gap-1.5 text-xs font-bold text-teal-300">
                      <ShoppingBag size={14} className="text-teal-400" /> Produtos Vendidos (Balcão / Home Care)
                    </div>
                    <div className="space-y-1 pt-1">
                      {produtosComprados.map((prod: any, pIdx: number) => {
                        const vendId = prod.profissional_id || ag.profissional_id;
                        const vendNome = prod.profissional_nome || getProfissionalNome(vendId, profissionais);
                        const qtd = Number(prod.quantidade ?? prod.qty ?? 1);
                        const unit = Number(prod.preco_unitario ?? prod.preco ?? 0);
                        return (
                          <div key={pIdx} className="flex items-center justify-between text-xs gap-2">
                            <span className="text-stone-200 font-medium truncate">
                              {prod.nome || prod.name} (x{qtd})
                              {vendNome && <span className="text-[10px] text-teal-300/80 ml-1">• Por: {vendNome}</span>}
                            </span>
                            <span className="font-mono text-teal-300 font-bold shrink-0">
                              R$ {(unit * qtd).toFixed(2)}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* ✨ DEMONSTRATIVO DA DIVISÃO EM 3 PARTES */}
                <div className="p-4 rounded-xl bg-gradient-to-br from-gold/15 via-foreground/[0.02] to-background border-2 border-gold/40 space-y-3.5 shadow-md">
                  <div className="flex justify-between items-center border-b border-gold/20 pb-2">
                    <h4 className="text-xs font-bold uppercase tracking-wider text-gold flex items-center gap-1.5">
                      <Sparkles size={14} /> Demonstrativo da Divisão em 3 Partes
                    </h4>
                    <span className="text-[11px] text-stone-400 font-mono">
                      Total: R$ {valorFinalCliente.toFixed(2)}
                    </span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    {/* 1ª PARTE • INSUMOS */}
                    <div className="p-3 rounded-lg bg-stone-200 border border-stone-300 space-y-1">
                      <span className="text-[10px] font-bold uppercase text-black italic block">1ª Parte • Insumos</span>
                      <p className="text-base font-bold font-mono text-black italic">R$ {demoExtrato.custoInsumos.toFixed(2)}</p>
                      <p className="text-[10px] text-stone-700 leading-tight">
                        Separado p/ recompra do estoque ({demoExtrato.numItensInsumos} {demoExtrato.numItensInsumos === 1 ? 'item' : 'itens'})
                      </p>
                    </div>

                    {/* 2ª PARTE • COMISSÃO */}
                    <div className="p-3 rounded-lg bg-black/40 border border-blue-500/30 space-y-1">
                      <span className="text-[10px] font-bold uppercase text-blue-400 block">2ª Parte • Comissões</span>
                      <p className="text-base font-bold font-mono text-blue-300">R$ {demoExtrato.parte2ComissaoTotal.toFixed(2)}</p>
                      <p className="text-[10px] text-stone-400 leading-tight">
                        Serviço: R$ {demoExtrato.totalComissaoServicos.toFixed(2)}
                        {demoExtrato.totalComissaoProdutos > 0 ? ` + Prod.: R$ ${demoExtrato.totalComissaoProdutos.toFixed(2)}` : ` (${demoExtrato.pctComissaoBase}%)`}
                      </p>
                    </div>

                    {/* 3ª PARTE • SALÃO */}
                    <div className="p-3 rounded-lg bg-black/40 border border-gold/30 space-y-1">
                      <span className="text-[10px] font-bold uppercase text-gold block">3ª Parte • Salão</span>
                      <p className="text-base font-bold font-mono text-gold">R$ {demoExtrato.parte3Salao.toFixed(2)}</p>
                      <p className="text-[10px] text-stone-400 leading-tight">
                        Estrutura, salão e margem operacional
                      </p>
                    </div>
                  </div>

                  {/* DISTRIBUIÇÃO DA COMISSÃO ENTRE PROFISSIONAIS */}
                  <div className="space-y-1.5 pt-2 border-t border-gold/20">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-stone-400 block">
                      Distribuição da Comissão entre Profissionais (Serviço + Venda de Produtos):
                    </span>
                    {demoExtrato.comissoesIndividuais.map((c, i) => (
                      <div key={i} className="flex flex-wrap justify-between items-center text-xs p-2 rounded-lg bg-white/[0.04] border border-white/10 gap-2">
                        <div className="flex items-center gap-2 flex-wrap">
                          <Users size={13} className="text-gold" />
                          <span className="font-semibold text-stone-100">{c.nome}</span>
                          {c.isAuxiliar && (
                            <span className="px-1.5 py-0.2 rounded bg-gold/15 text-gold text-[9px] font-bold">Auxiliar</span>
                          )}
                          {c.observacao && (
                            <span className="text-[10px] text-amber-400 font-medium italic">({c.observacao})</span>
                          )}
                        </div>
                        <div className="text-right font-mono">
                          <span className="font-bold text-stone-100">
                            R$ {c.valor.toFixed(2)}
                          </span>
                          {(c.valorServico > 0 && c.valorProduto > 0) && (
                            <span className="block text-[10px] text-stone-400">
                              Serv. ({c.pct}%): R$ {c.valorServico.toFixed(2)} + Prod. ({c.pctProduto ?? 10}%): R$ {c.valorProduto.toFixed(2)}
                            </span>
                          )}
                          {(c.valorServico > 0 && c.valorProduto === 0) && (
                            <span className="text-stone-400 font-normal ml-1">({c.pct}%)</span>
                          )}
                          {(c.valorServico === 0 && c.valorProduto > 0) && (
                            <span className="text-teal-300 font-normal ml-1">(Prod. {c.pctProduto ?? 10}%)</span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* FORMA DE PAGAMENTO CONFERIDA E VALOR TOTAL FINAL (UNIFICADOS) */}
                <div className="p-4 rounded-xl bg-gold/10 border border-gold/40 space-y-4">
                  <div className="space-y-1.5 text-xs text-stone-300 pb-3 border-b border-gold/20">
                    <div className="flex justify-between">
                      <span className="text-stone-300">Subtotal Procedimentos:</span>
                      <span className="font-mono font-bold text-stone-100">R$ {subtotalServicos.toFixed(2)}</span>
                    </div>
                    {totalDescontos > 0 && (
                      <div className="flex justify-between text-amber-400 font-bold">
                        <span>(-) Total Descontos dos Profissionais:</span>
                        <span className="font-mono font-bold">-R$ {totalDescontos.toFixed(2)}</span>
                      </div>
                    )}
                    {totalProdutos > 0 && (
                      <div className="flex justify-between text-teal-300 font-bold">
                        <span>(+) Produtos Adicionais (Balcão):</span>
                        <span className="font-mono font-bold">+R$ {totalProdutos.toFixed(2)}</span>
                      </div>
                    )}
                    <div className="flex justify-between items-center pt-1.5 mt-1 border-t border-white/10 text-amber-300 font-extrabold">
                      <span className="flex items-center gap-1">
                        <Beaker size={13} className="text-amber-400" />
                        (-) Separar do Financeiro p/ Recompra de Insumos:
                      </span>
                      <span className="font-mono text-sm font-black">-R$ {demoExtrato.custoInsumos.toFixed(2)}</span>
                    </div>
                    <div className="flex justify-between items-center text-emerald-300 font-extrabold">
                      <span>(=) Faturamento Líquido Restante (Livre de Insumos):</span>
                      <span className="font-mono text-sm font-black">
                        R$ {Math.max(0, valorFinalCliente - demoExtrato.custoInsumos).toFixed(2)}
                      </span>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1.5">
                      <label className="text-xs text-stone-200 font-semibold block">
                        Forma de Pagamento Conferida
                      </label>
                      <select
                        value={modalMetodo}
                        disabled={isReadOnly || !isPending}
                        onChange={e => setModalMetodo(e.target.value)}
                        className="w-full bg-[#18181b] border border-white/20 rounded-lg px-3 py-2.5 text-sm text-stone-100 focus:border-gold focus:ring-1 focus:ring-gold/40 outline-none transition-all disabled:opacity-60"
                      >
                        <option value="DINHEIRO" className="bg-[#18181b] text-stone-100">Dinheiro (Espécie)</option>
                        <option value="PIX" className="bg-[#18181b] text-stone-100">PIX</option>
                        <option value="CARTAO_CREDITO" className="bg-[#18181b] text-stone-100">Cartão de Crédito</option>
                        <option value="CARTAO_DEBITO" className="bg-[#18181b] text-stone-100">Cartão de Débito</option>
                        <option value="PACOTE" className="bg-[#18181b] text-stone-100">Pacote Pré-Pago</option>
                        <option value="OUTRO" className="bg-[#18181b] text-stone-100">Outro</option>
                      </select>
                    </div>

                    <div className="space-y-1.5">
                      <label className="text-xs text-stone-200 font-semibold block">
                        Valor Total Final (R$)
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        disabled={isReadOnly || !isPending}
                        value={valorFinalEditado !== '' ? valorFinalEditado : valorBasePadrao.toFixed(2)}
                        onChange={(e) => setValorFinalEditado(e.target.value)}
                        className="w-full bg-stone-100 border border-gold/50 rounded-lg px-3 py-2 text-base text-black italic focus:border-gold focus:ring-1 focus:ring-gold/50 outline-none font-bold font-mono transition-all disabled:opacity-70"
                        placeholder="0.00"
                      />
                      {isPending && (
                        <p className="text-[10px] text-stone-400">
                          Ajuste caso tenha havido diferença de cobrança no caixa.
                        </p>
                      )}
                    </div>
                  </div>
                </div>

              </div>

              {/* Footer com Ações */}
              <div className="p-4 border-t border-white/10 bg-black/60 flex flex-wrap items-center justify-end gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setExtratoComandaAppt(null)}
                  className="text-xs text-stone-300 hover:text-white hover:bg-white/10 border border-white/10"
                >
                  {isPending ? 'Cancelar' : 'Fechar'}
                </Button>

                {isPending && !isReadOnly && (
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={actionLoadingId === ag.id}
                    onClick={() => handleConfirmarGestao(ag, modalMetodo, valorFinalCliente)}
                    className="bg-emerald-600 hover:bg-emerald-500 text-white font-bold border-none gap-1.5 shadow-lg shadow-emerald-600/30 px-5"
                  >
                    <CheckCircle2 size={16} />
                    {actionLoadingId === ag.id ? 'Confirmando...' : 'Confirmar & Contabilizar'}
                  </Button>
                )}

                {/* Já confirmado: re-sincronizar só a comissão (idempotente,
                    sem reconfirmar fechamento nem duplicar caixa) */}
                {!isPending && ag.status === 'concluido' && !isReadOnly && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={actionLoadingId === ag.id}
                    onClick={async () => {
                      setActionLoadingId(ag.id);
                      try {
                        const sync = await sincronizarComissoesDoAgendamento({ appointmentId: ag.id });
                        if (sync.ok) {
                          toast.success('Comissão sincronizada no servidor (sem duplicar).');
                        } else {
                          toast.warning('Comissão NÃO foi gerada.', { description: `Motivo: ${sync.error || 'erro desconhecido'}`, duration: 10000 });
                        }
                      } finally {
                        setActionLoadingId(null);
                      }
                    }}
                    className="text-xs"
                  >
                    {actionLoadingId === ag.id ? 'Sincronizando...' : 'Re-sincronizar comissão'}
                  </Button>
                )}
              </div>

            </div>
          </div>
        );
      })()}

    </div>
  );
}
