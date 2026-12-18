'use client';

import { useState, useEffect } from 'react';
import { SectionTitle } from '@/components/SectionTitle';
import { ReadOnlyNotice } from '@/components/ReadOnlyNotice';
import { useModulePermission } from '@/lib/use-module-permission';
import { CardGlass } from '@/components/CardGlass';
import { Button } from '@/components/Button';
import { fetchEstoque, atualizarProdutoEstoqueParcial, salvarProdutoEstoque } from '@/lib/supabase-queries';
import type { ProdutoEstoque } from '@/lib/gestao-types';
import { Gift, Package, Plus, X, Search, History } from 'lucide-react';
import { FIDELIDADE_PADRAO } from '@/lib/fidelidade';

export default function FidelidadePage() {
  const { isReadOnly } = useModulePermission('fidelidade');
  const [produtos, setProdutos] = useState<ProdutoEstoque[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState<string | null>(null);

  const [fidelidadeAtiva, setFidelidadeAtiva] = useState(true);
  const [loadingConfig, setLoadingConfig] = useState(true);

  // Regra de pontos (fase 6): padrão 1 ponto/R$ 1; 100 pontos = R$ 5.
  const [pontosPorReal, setPontosPorReal] = useState(String(FIDELIDADE_PADRAO.pontosPorReal));
  const [resgatePontos, setResgatePontos] = useState(String(FIDELIDADE_PADRAO.resgatePontos));
  const [resgateValor, setResgateValor] = useState(String(FIDELIDADE_PADRAO.resgateValor));
  const [salvandoRegra, setSalvandoRegra] = useState(false);

  // Resgate/saldo/extrato
  const [buscaCliente, setBuscaCliente] = useState('');
  const [buscandoCliente, setBuscandoCliente] = useState(false);
  const [clientesBusca, setClientesBusca] = useState<{ id: string; nome: string; telefone: string; saldo: number }[]>([]);
  const [clienteSel, setClienteSel] = useState<{ id: string; nome: string; telefone: string; saldo: number } | null>(null);
  const [transacoes, setTransacoes] = useState<{ id: string; tipo: string; pontos: number; descricao?: string | null; created_at: string }[]>([]);
  const [extratoDisponivel, setExtratoDisponivel] = useState(true);
  const [blocosResgate, setBlocosResgate] = useState('1');
  const [descricaoResgate, setDescricaoResgate] = useState('');
  const [resgatando, setResgatando] = useState(false);

  // Modal de Adicionar
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [addMode, setAddMode] = useState<'existente' | 'novo'>('existente');
  const [selectedProductId, setSelectedProductId] = useState('');
  const [newProductName, setNewProductName] = useState('');
  const [newPointsCost, setNewPointsCost] = useState('');
  const [savingNew, setSavingNew] = useState(false);

  useEffect(() => {
    carregarDados();
    carregarConfig();
  }, []);

  const carregarConfig = async () => {
    try {
      const res = await fetch('/api/admin/loja/settings');
      if (res.ok) {
        const data = await res.json();
        setFidelidadeAtiva(data.fidelidade_ativa ?? true);
        if (Number(data.fidelidade_pontos_por_real) > 0) setPontosPorReal(String(data.fidelidade_pontos_por_real));
        if (Number(data.fidelidade_resgate_pontos) > 0) setResgatePontos(String(data.fidelidade_resgate_pontos));
        if (Number(data.fidelidade_resgate_valor) > 0) setResgateValor(String(data.fidelidade_resgate_valor));
      }
    } catch (e) {
      console.error(e);
    }
    setLoadingConfig(false);
  };

  const toggleFidelidade = async () => {
    if (isReadOnly) { alert('Ação bloqueada: seu perfil possui permissão somente de leitura em Fidelidade.'); return; }
    const novoStatus = !fidelidadeAtiva;
    setFidelidadeAtiva(novoStatus);
    try {
      const res = await fetch('/api/admin/loja/settings');
      const current = await res.json();

      const postRes = await fetch('/api/admin/loja/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...current, fidelidade_ativa: novoStatus }),
      });
      if (!postRes.ok) throw new Error('Falha ao salvar');
    } catch (e) {
      console.error('Erro ao salvar config:', e);
      setFidelidadeAtiva(!novoStatus);
      alert('Não foi possível salvar o liga/desliga da fidelidade. Confira sua permissão e tente de novo.');
    }
  };

  const salvarRegra = async () => {
    if (isReadOnly) return;
    const ppr = Number(pontosPorReal.replace(',', '.'));
    const rp = Math.floor(Number(resgatePontos));
    const rv = Number(resgateValor.replace(',', '.'));
    if (!(ppr > 0) || !(rp > 0) || !(rv > 0)) {
      alert('Regra inválida: pontos por R$ 1, pontos do resgate e valor do resgate precisam ser maiores que zero.');
      return;
    }
    setSalvandoRegra(true);
    try {
      const atual = await (await fetch('/api/admin/loja/settings')).json();
      const res = await fetch('/api/admin/loja/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...atual,
          fidelidade_pontos_por_real: ppr,
          fidelidade_resgate_pontos: rp,
          fidelidade_resgate_valor: rv,
        }),
      });
      if (!res.ok) throw new Error('Falha ao salvar');
      alert('Regra de pontos salva. Vale para os próximos atendimentos e resgates.');
    } catch (e) {
      console.error('Erro ao salvar regra:', e);
      alert('Não foi possível salvar a regra de pontos. Confira sua permissão e tente de novo.');
    }
    setSalvandoRegra(false);
  };

  const buscarClientes = async () => {
    if (buscaCliente.trim().length < 2) return;
    setBuscandoCliente(true);
    try {
      const res = await fetch(`/api/admin/fidelidade?search=${encodeURIComponent(buscaCliente.trim())}`);
      const data = await res.json();
      setClientesBusca(res.ok && Array.isArray(data.clientes) ? data.clientes : []);
    } catch {
      setClientesBusca([]);
    }
    setBuscandoCliente(false);
  };

  const selecionarCliente = async (cliente: { id: string; nome: string; telefone: string; saldo: number }) => {
    setClienteSel(cliente);
    setClientesBusca([]);
    try {
      const res = await fetch(`/api/admin/fidelidade?customer_id=${cliente.id}`);
      const data = await res.json();
      if (res.ok) {
        setClienteSel(data.cliente);
        setTransacoes(Array.isArray(data.transacoes) ? data.transacoes : []);
        setExtratoDisponivel(data.extratoDisponivel !== false);
      }
    } catch { /* mantém o saldo da busca */ }
  };

  const resgatar = async () => {
    if (isReadOnly || !clienteSel || resgatando) return;
    const blocos = Math.floor(Number(blocosResgate));
    const rp = Math.floor(Number(resgatePontos)) || FIDELIDADE_PADRAO.resgatePontos;
    const rv = Number(resgateValor.replace(',', '.')) || FIDELIDADE_PADRAO.resgateValor;
    if (!(blocos > 0)) { alert('Informe quantos blocos de pontos serão resgatados.'); return; }
    const pontos = blocos * rp;
    const valor = blocos * rv;
    if (!window.confirm(`Resgatar ${pontos} pontos de ${clienteSel.nome} por R$ ${valor.toFixed(2).replace('.', ',')} de desconto? Saldo atual: ${clienteSel.saldo} pontos.`)) return;
    setResgatando(true);
    try {
      const res = await fetch('/api/admin/fidelidade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customer_id: clienteSel.id,
          pontos,
          descricao: descricaoResgate.trim() || undefined,
          idempotency_key: crypto.randomUUID(),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        alert(data.error || 'Não foi possível resgatar.');
      } else {
        alert(`Resgate registrado: ${data.pontos} pontos = R$ ${Number(data.valor_reais).toFixed(2).replace('.', ',')} de desconto. Novo saldo: ${data.saldo} pontos.${data.registrado === false ? ' (Extrato detalhado entra quando o SQL da fase 6 for aplicado.)' : ''}`);
        setDescricaoResgate('');
        await selecionarCliente({ ...clienteSel, saldo: data.saldo });
      }
    } catch {
      alert('Não foi possível resgatar. Tente de novo.');
    }
    setResgatando(false);
  };

  const carregarDados = async () => {
    setLoading(true);
    const dadosProdutos = await fetchEstoque(false);
    setProdutos(dadosProdutos);
    setLoading(false);
  };

  const handleUpdateProduto = async (produtoId: string, cost: number) => {
    if (isReadOnly) return;
    setSaving(produtoId);
    await atualizarProdutoEstoqueParcial(produtoId, { points_cost: cost });
    setSaving(null);
    carregarDados();
  };

  const handleRemoveProduto = async (produtoId: string) => {
    if (isReadOnly) return;
    setSaving(produtoId);
    // Remover do resgate = colocar pontos como 0 (ou null)
    await atualizarProdutoEstoqueParcial(produtoId, { points_cost: 0 });
    setSaving(null);
    carregarDados();
  };

  const handleAddProduto = async () => {
    if (isReadOnly) return;
    const cost = Number(newPointsCost);
    if (!cost || cost <= 0) {
      alert('Informe um custo em pontos válido.');
      return;
    }

    setSavingNew(true);

    if (addMode === 'existente') {
      if (!selectedProductId) {
        alert('Selecione um produto.');
        setSavingNew(false);
        return;
      }
      await atualizarProdutoEstoqueParcial(selectedProductId, { points_cost: cost });
    } else {
      if (!newProductName.trim()) {
        alert('Informe o nome do produto.');
        setSavingNew(false);
        return;
      }
      // Criar novo produto direto no estoque como "Fidelidade"
      await salvarProdutoEstoque({
        name: newProductName.trim(),
        category: 'Fidelidade',
        unit: 'un',
        stock_qty: 0,
        cost_price: 0,
        allow_sale: false,
        allow_procedure_use: false,
        active: true,
        points_cost: cost
      });
    }

    setSavingNew(false);
    setIsModalOpen(false);
    setNewPointsCost('');
    setNewProductName('');
    setSelectedProductId('');
    carregarDados();
  };

  // Produtos que estão no programa de fidelidade (points_cost > 0)
  const produtosResgate = produtos.filter(p => (p.points_cost || 0) > 0);

  // Produtos do estoque que ainda NÃO estão no programa
  const produtosDisponiveis = produtos.filter(p => (p.points_cost || 0) <= 0);

  return (
    <div className="space-y-6 relative">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <SectionTitle title="Programa de Fidelidade" />

        {!loadingConfig && (
          <button
            disabled={isReadOnly}
            onClick={toggleFidelidade}
            className={`px-4 py-2 rounded-xl text-sm font-bold transition-colors ${fidelidadeAtiva
              ? 'bg-emerald-500/15 text-black italic hover:bg-emerald-500/25'
              : 'bg-red-500/15 text-red-500 hover:bg-red-500/25'
              } ${isReadOnly ? 'opacity-60 cursor-not-allowed' : ''}`}
          >
            {fidelidadeAtiva ? '🟢 Fidelidade Ativa' : '🔴 Fidelidade Desativada'}
          </button>
        )}
      </div>

      {isReadOnly && <ReadOnlyNotice modulo="Fidelidade" />}

      <div className="bg-[var(--accent)]/10 text-[var(--accent)] p-4 rounded-xl flex gap-3 items-start border border-[var(--accent)]/20">
        <Gift className="w-5 h-5 flex-shrink-0 mt-0.5" />
        <div className="text-sm">
          <p className="font-semibold mb-1">Catálogo de Resgate</p>
          <p>
            Adicione produtos do seu estoque que as clientes podem resgatar usando seus pontos de fidelidade.
            Você também pode criar produtos exclusivos de resgate.
          </p>
        </div>
      </div>

      {/* Regra de pontos + resgate (fase 6) */}
      <CardGlass>
        <div className="p-6 space-y-6">
          <div>
            <h2 className="text-lg font-semibold text-[var(--foreground)] flex items-center gap-2 mb-1">
              <Gift className="w-5 h-5 text-rose-500" />
              Regra de Pontos
            </h2>
            <p className="text-sm text-[var(--muted-foreground)] mb-4">
              Atendimento concluído e pago credita pontos automaticamente ao cliente.
              {fidelidadeAtiva ? '' : ' O programa está DESLIGADO: nada é creditado nem resgatado, e a faixa some da loja.'}
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <label className="block">
                <span className="block text-sm text-[var(--muted-foreground)] mb-1">Pontos por R$ 1 pago</span>
                <input type="number" min="0" step="0.1" disabled={isReadOnly} value={pontosPorReal}
                  onChange={(e) => setPontosPorReal(e.target.value)}
                  className="w-full bg-[var(--background)] border border-[var(--border-subtle)] rounded-xl px-4 py-3 text-[var(--foreground)] outline-none focus:border-[var(--accent)] disabled:opacity-60" />
              </label>
              <label className="block">
                <span className="block text-sm text-[var(--muted-foreground)] mb-1">Resgate: pontos por bloco</span>
                <input type="number" min="1" step="1" disabled={isReadOnly} value={resgatePontos}
                  onChange={(e) => setResgatePontos(e.target.value)}
                  className="w-full bg-[var(--background)] border border-[var(--border-subtle)] rounded-xl px-4 py-3 text-[var(--foreground)] outline-none focus:border-[var(--accent)] disabled:opacity-60" />
              </label>
              <label className="block">
                <span className="block text-sm text-[var(--muted-foreground)] mb-1">Resgate: R$ de desconto por bloco</span>
                <input type="number" min="0" step="0.5" disabled={isReadOnly} value={resgateValor}
                  onChange={(e) => setResgateValor(e.target.value)}
                  className="w-full bg-[var(--background)] border border-[var(--border-subtle)] rounded-xl px-4 py-3 text-[var(--foreground)] outline-none focus:border-[var(--accent)] disabled:opacity-60" />
              </label>
            </div>
            {!isReadOnly && (
              <Button size="sm" className="mt-4" onClick={salvarRegra} disabled={salvandoRegra}>
                {salvandoRegra ? 'Salvando...' : 'Salvar regra'}
              </Button>
            )}
          </div>

          <div className="border-t border-[var(--border-subtle)] pt-6">
            <h2 className="text-lg font-semibold text-[var(--foreground)] flex items-center gap-2 mb-4">
              <Search className="w-5 h-5 text-rose-500" />
              Saldo e Resgate do Cliente
            </h2>
            <div className="flex gap-2">
              <input
                type="text"
                value={buscaCliente}
                onChange={(e) => setBuscaCliente(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') buscarClientes(); }}
                placeholder="Buscar cliente por nome ou telefone"
                className="flex-1 bg-[var(--background)] border border-[var(--border-subtle)] rounded-xl px-4 py-3 text-[var(--foreground)] outline-none focus:border-[var(--accent)]"
              />
              <Button size="sm" onClick={buscarClientes} disabled={buscandoCliente}>
                {buscandoCliente ? 'Buscando...' : 'Buscar'}
              </Button>
            </div>
            {clientesBusca.length > 0 && (
              <div className="mt-3 divide-y divide-[var(--border-subtle)] border border-[var(--border-subtle)] rounded-xl overflow-hidden">
                {clientesBusca.map((c) => (
                  <button key={c.id} onClick={() => selecionarCliente(c)}
                    className="w-full flex items-center justify-between px-4 py-3 text-left hover:bg-[var(--background)]/60 transition-colors">
                    <span className="text-sm text-[var(--foreground)]">
                      {c.nome} <span className="text-[var(--muted-foreground)]">{c.telefone}</span>
                    </span>
                    <span className="text-sm font-bold text-[var(--accent)]">{c.saldo} pontos</span>
                  </button>
                ))}
              </div>
            )}

            {clienteSel && (
              <div className="mt-4 space-y-4">
                <p className="text-sm text-[var(--foreground)]">
                  <strong>{clienteSel.nome}</strong> — saldo atual:{' '}
                  <strong className="text-[var(--accent)]">{clienteSel.saldo} pontos</strong>
                </p>
                {!isReadOnly && (
                  <div className="flex flex-wrap items-end gap-3">
                    <label className="block">
                      <span className="block text-sm text-[var(--muted-foreground)] mb-1">
                        Blocos de {resgatePontos} pontos (R$ {Number(resgateValor.replace(',', '.') || 0).toFixed(2).replace('.', ',')} cada)
                      </span>
                      <input type="number" min="1" step="1" value={blocosResgate}
                        onChange={(e) => setBlocosResgate(e.target.value)}
                        className="w-28 bg-[var(--background)] border border-[var(--border-subtle)] rounded-xl px-4 py-3 text-[var(--foreground)] outline-none focus:border-[var(--accent)]" />
                    </label>
                    <label className="block flex-1 min-w-[180px]">
                      <span className="block text-sm text-[var(--muted-foreground)] mb-1">Descrição (opcional)</span>
                      <input type="text" value={descricaoResgate}
                        onChange={(e) => setDescricaoResgate(e.target.value)}
                        placeholder="Ex.: desconto no corte de hoje"
                        className="w-full bg-[var(--background)] border border-[var(--border-subtle)] rounded-xl px-4 py-3 text-[var(--foreground)] outline-none focus:border-[var(--accent)]" />
                    </label>
                    <Button size="sm" onClick={resgatar} disabled={resgatando || !fidelidadeAtiva}>
                      {resgatando ? 'Resgatando...' : 'Resgatar'}
                    </Button>
                  </div>
                )}
                <div>
                  <h3 className="text-sm font-semibold text-[var(--foreground)] flex items-center gap-2 mb-2">
                    <History className="w-4 h-4 text-rose-500" /> Extrato recente
                  </h3>
                  {!extratoDisponivel ? (
                    <p className="text-sm text-[var(--muted-foreground)]">
                      Extrato detalhado disponível após aplicar o SQL da fase 6. O saldo acima já é o saldo real.
                    </p>
                  ) : transacoes.length === 0 ? (
                    <p className="text-sm text-[var(--muted-foreground)]">Nenhuma movimentação de pontos ainda.</p>
                  ) : (
                    <ul className="text-sm divide-y divide-[var(--border-subtle)]">
                      {transacoes.map((t) => (
                        <li key={t.id} className="py-2 flex items-center justify-between gap-3">
                          <span className="text-[var(--muted-foreground)]">
                            {new Date(t.created_at).toLocaleDateString('pt-BR')} — {t.descricao || t.tipo}
                          </span>
                          <span className={t.pontos > 0 ? 'font-bold text-emerald-600' : 'font-bold text-red-500'}>
                            {t.pontos > 0 ? '+' : ''}{t.pontos} pontos
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </CardGlass>

      <CardGlass>
        <div className="p-6">
          <div className="flex justify-between items-center mb-6">
            <h2 className="text-lg font-semibold text-[var(--foreground)] flex items-center gap-2">
              <Package className="w-5 h-5 text-rose-500" />
              Produtos Disponíveis para Resgate
            </h2>
            {!isReadOnly && (
              <Button size="sm" onClick={() => setIsModalOpen(true)} className="flex items-center gap-2">
                <Plus className="w-4 h-4" />
                Adicionar Produto
              </Button>
            )}
          </div>

          {loading ? (
            <p className="text-[var(--muted-foreground)]">Carregando catálogo...</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-[var(--border-subtle)] text-[var(--muted-foreground)] text-sm">
                    <th className="pb-3 px-4 font-medium">Produto</th>
                    <th className="pb-3 px-4 font-medium text-center">Custo (Pontos)</th>
                    <th className="pb-3 px-4 font-medium text-right">Ação</th>
                  </tr>
                </thead>
                <tbody className="text-sm">
                  {produtosResgate.map((p) => (
                    <ProdutoFidelidadeRow
                      key={p.id}
                      produto={p}
                      saving={saving === p.id}
                      isReadOnly={isReadOnly}
                      onSave={handleUpdateProduto}
                      onRemove={handleRemoveProduto}
                    />
                  ))}
                  {produtosResgate.length === 0 && (
                    <tr>
                      <td colSpan={3} className="py-8 text-center text-[var(--muted-foreground)]">
                        Nenhum produto cadastrado para resgate.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </CardGlass>

      {/* MODAL DE ADICIONAR PRODUTO */}
      {isModalOpen && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <div className="bg-[var(--card)] sm:bg-[var(--background)] border border-[var(--border-subtle)] w-full max-w-md rounded-2xl p-6 shadow-xl relative">
            <button
              onClick={() => setIsModalOpen(false)}
              className="absolute top-4 right-4 text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
            >
              <X className="w-5 h-5" />
            </button>
            <h2 className="text-xl font-bold text-[var(--foreground)] mb-6">Adicionar ao Resgate</h2>

            <div className="flex gap-2 mb-6 bg-[var(--background)] border border-[var(--border-subtle)] p-1 rounded-lg">
              <button
                className={`flex-1 py-2 text-sm font-medium rounded-md transition-colors border-2 ${addMode === 'existente' ? 'border-foreground bg-foreground text-background shadow-sm' : 'border-transparent text-foreground/60 hover:text-foreground'}`}
                onClick={() => setAddMode('existente')}
              >
                Do Estoque
              </button>
              <button
                className={`flex-1 py-2 text-sm font-medium rounded-md transition-colors border-2 ${addMode === 'novo' ? 'border-foreground bg-foreground text-background shadow-sm' : 'border-transparent text-foreground/60 hover:text-foreground'}`}
                onClick={() => setAddMode('novo')}
              >
                Criar Novo
              </button>
            </div>

            <div className="space-y-4">
              {addMode === 'existente' ? (
                <div>
                  <label className="block text-sm text-[var(--muted-foreground)] mb-1">Selecione um Produto</label>
                  <select
                    value={selectedProductId}
                    onChange={(e) => setSelectedProductId(e.target.value)}
                    className="w-full bg-[var(--background)] border border-[var(--border-subtle)] rounded-xl px-4 py-3 text-[var(--foreground)] outline-none focus:border-[var(--accent)] overflow-hidden text-ellipsis whitespace-nowrap"
                  >
                    <option value="">-- Selecione --</option>
                    {produtosDisponiveis.map(p => (
                      <option key={p.id} value={p.id}>
                        {p.name.length > 35 ? p.name.substring(0, 35) + '...' : p.name} (Estoque: {p.stock_qty})
                      </option>
                    ))}
                  </select>
                </div>
              ) : (
                <div>
                  <label className="block text-sm text-[var(--muted-foreground)] mb-1">Nome do Produto Especial</label>
                  <input
                    type="text"
                    value={newProductName}
                    onChange={(e) => setNewProductName(e.target.value)}
                    placeholder="Ex: Copo Térmico Personalizado"
                    className="w-full bg-[var(--background)] border border-[var(--border-subtle)] rounded-xl px-4 py-3 text-[var(--foreground)] outline-none focus:border-[var(--accent)]"
                  />
                  <p className="text-xs text-[var(--muted-foreground)] mt-1">Este produto será criado no estoque na categoria "Fidelidade".</p>
                </div>
              )}

              <div>
                <label className="block text-sm text-[var(--muted-foreground)] mb-1">Custo para Resgate (Pontos)</label>
                <input
                  type="number"
                  min="1"
                  value={newPointsCost}
                  onChange={(e) => setNewPointsCost(e.target.value)}
                  placeholder="Ex: 500"
                  className="w-full bg-[var(--background)] border border-[var(--border-subtle)] rounded-xl px-4 py-3 text-[var(--foreground)] outline-none focus:border-[var(--accent)]"
                />
              </div>

              <Button
                className="w-full mt-2"
                onClick={handleAddProduto}
                disabled={savingNew}
              >
                {savingNew ? 'Adicionando...' : 'Confirmar'}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function ProdutoFidelidadeRow({
  produto,
  saving,
  isReadOnly,
  onSave,
  onRemove
}: {
  produto: ProdutoEstoque;
  saving: boolean;
  isReadOnly?: boolean;
  onSave: (id: string, cost: number) => void;
  onRemove: (id: string) => void;
}) {
  const [cost, setCost] = useState(produto.points_cost?.toString() || '0');
  const isChanged = Number(cost) !== (produto.points_cost || 0);

  return (
    <tr className="border-b border-[var(--border-subtle)] hover:bg-[var(--background)]/50 transition-colors">
      <td className="py-4 px-4">
        <span className="font-medium text-[var(--foreground)]">{produto.name}</span>
        <div className="text-xs text-[var(--muted-foreground)]">Estoque: {produto.stock_qty} {produto.unit}</div>
      </td>
      <td className="py-4 px-4">
        <div className="flex items-center justify-center gap-2">
          <span className="text-rose-500 font-semibold">-</span>
          <input
            type="number"
            disabled={isReadOnly}
            value={cost}
            onChange={(e) => setCost(e.target.value)}
            className="w-24 bg-[var(--background)] border border-[var(--border-subtle)] rounded-lg px-3 py-1.5 text-[var(--foreground)] focus:border-[var(--accent)] focus:ring-1 focus:ring-[var(--accent)] outline-none text-center disabled:opacity-60"
            min="1"
          />
        </div>
      </td>
      <td className="py-4 px-4 text-right space-x-2">
        {isReadOnly ? (
          <span className="text-xs text-foreground/40 italic">Somente leitura</span>
        ) : (
          <>
            {isChanged && (
              <Button
                size="sm"
                disabled={saving}
                onClick={() => onSave(produto.id, Number(cost))}
                className="h-8"
              >
                {saving ? '...' : 'Salvar'}
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              className="h-8 text-red-500 border-red-500/20 hover:bg-red-500/10"
              disabled={saving}
              onClick={() => {
                if (window.confirm(`Remover "${produto.name}" do programa de fidelidade?`)) {
                  onRemove(produto.id);
                }
              }}
            >
              Remover
            </Button>
          </>
        )}
      </td>
    </tr>
  );
}
