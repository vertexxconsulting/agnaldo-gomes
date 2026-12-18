'use client';

import { useState, useEffect } from 'react';
import { Plus, Edit, Trash2, Search, Clock, User2, CheckCircle2, Calendar, ChevronDown, Lock } from 'lucide-react';
import Image from 'next/image';

import { toast } from 'sonner';
import { SectionTitle } from '@/components/SectionTitle';
import { ReadOnlyNotice } from '@/components/ReadOnlyNotice';
import { useModulePermission } from '@/lib/use-module-permission';
import { CardGlass } from '@/components/CardGlass';
import { Button } from '@/components/Button';
import { ViewToggle } from '@/components/ViewToggle';
import { 
  getProfissionais, getServicos, getProfissionalServico, getServicoPreco
} from '@/lib/mock-data';
import { 
  criarProfissional, atualizarProfissional, excluirProfissional, vincularProfissionalServicos
} from '@/lib/supabase-queries';
import { supabase } from '@/lib/supabase';
import type { Profissional, JornadaSemanal, Servico, ProfissionalServico, PeriodoRecebimentoComissao } from '@/lib/gestao-types';
import { ROLES, Role, ROLE_LABELS } from '@/lib/auth';
import { 
  STUDIO_MODULES, LOJA_MODULES, ACADEMY_MODULES, 
  UserPermissions, PermissionLevel, DEFAULT_PERMISSIONS 
} from '@/lib/permissions';

const DIAS_SEMANA = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];

function getCategoriaIcon(cat?: string | null, isAux?: boolean): string {
  const c = (cat || '').toLowerCase();
  if (isAux || c.includes('auxiliar')) return '🤝';
  if (c.includes('unha') || c.includes('manicure') || c.includes('pedic') || c.includes('podolog')) return '💅';
  if (c.includes('barb')) return '💈';
  return '✂️';
}

function getCategoriaLabel(prof: Profissional): string {
  const rawCat = (prof.categoria || '').trim();
  const isAux = Boolean(
    rawCat.toLowerCase().includes('auxiliar') ||
    (!rawCat && (
      prof.is_auxiliar ||
      prof.cargo?.toLowerCase().includes('auxiliar') ||
      prof.role_title?.toLowerCase().includes('auxiliar')
    ))
  );
  if (isAux) {
    return rawCat && rawCat.toLowerCase().includes('auxiliar') ? rawCat : 'Auxiliar (Cabelo)';
  }
  if (rawCat) return rawCat;
  if (prof.especialidades?.some(e => e.toLowerCase().includes('unha') || e.toLowerCase().includes('manicure'))) {
    return 'Manicure';
  }
  return 'Cabeleireiro(a)';
}

export default function ProfissionaisPage() {
  const { isReadOnly, isSuperAdmin } = useModulePermission('profissionais');
  // PIN de estoque nunca vem para o navegador (fase 4): o card mostra só
  // se está definido; definir/trocar é PUT /api/admin/estoque/pin (gestão).
  const [profissionais, setProfissionais] = useState<Profissional[]>([]);
  const [servicosCache, setServicosCache] = useState<Servico[]>([]);
  const [profServCache, setProfServCache] = useState<ProfissionalServico[]>([]);
  const [loading, setLoading] = useState(true);
  const [busca, setBusca] = useState('');
  const [expandido, setExpandido] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [editando, setEditando] = useState<Profissional | null>(null);
  const [fotoLocal, setFotoLocal] = useState<string | null>(null);
  const [fotoFile, setFotoFile] = useState<File | null>(null);
  const [viewMode, setViewMode] = useState<string>('grid');
  const [servicosSelecionados, setServicosSelecionados] = useState<string[]>([]);
  const [diasAtivos, setDiasAtivos] = useState<number[]>([]);
  const [nomeEditando, setNomeEditando] = useState('');
  const [categoriasColapsadas, setCategoriasColapsadas] = useState<string[]>([]);
  const [especialidadesSelecionadas, setEspecialidadesSelecionadas] = useState<string[]>([]);
  const [categoriaSelecionada, setCategoriaSelecionada] = useState<string>('Cabeleireiro(a)');
  const [isAuxiliarSelecionado, setIsAuxiliarSelecionado] = useState<boolean>(false);
  const [modoOutraCategoria, setModoOutraCategoria] = useState<boolean>(false);
  const [periodoRecebimento, setPeriodoRecebimento] = useState<PeriodoRecebimentoComissao>('semanal');

  // Lista dinâmica de categorias vinda do banco (com fallback para os padrões do salão)
  const categoriasOpcoes = Array.from(
    new Set([
      ...profissionais
        .map(p => (p.categoria || '').trim())
        .filter(Boolean),
      'Cabeleireiro(a)',
      'Auxiliar (Cabelo)',
      'Manicure',
    ])
  );

  // Estados para Acesso ao Sistema
  const [criarAcesso, setCriarAcesso] = useState(false);
  const [acessoData, setAcessoData] = useState({
    email: '',
    password: '',
    role: 'studio_profissional' as Role,
    permissions: { ...DEFAULT_PERMISSIONS, agenda: 'write', comissoes: 'read', servicos: 'read', relatorios: 'none' } as UserPermissions
  });

  // Carregar dados do Supabase (com fallback para mock)
  useEffect(() => {
    const carregarDados = async () => {
      setLoading(true);
      const [profData, servicosData, psData] = await Promise.all([
        getProfissionais(),
        getServicos(),
        getProfissionalServico(),
      ]);
      setProfissionais(Array.from(new Map(profData.map(p => [p.id, p])).values()));
      setServicosCache(servicosData);
      setProfServCache(psData);
      setLoading(false);
    };
    carregarDados();
  }, []);

  const filtrados = Array.from(
    new Map(
      profissionais
        .filter(p =>
          p.nome.toLowerCase().includes(busca.toLowerCase()) ||
          (p.especialidades ?? []).some(e => e.toLowerCase().includes(busca.toLowerCase()))
        )
        .map(p => [p.id, p])
    ).values()
  );

  const servicosDoProfissional = (profId: string): Servico[] => {
    const ids = profServCache.filter(ps => ps.profissional_id === profId).map(ps => ps.servico_id);
    return servicosCache.filter(s => ids.includes(s.id));
  };

  const statsProfissional = (profId: string) => {
    // Usa getServicoPreco do mock-data (que faz lookup no estado ou mock)
    const profs = profServCache.filter(ps => ps.profissional_id === profId);
    const servicoIds = profs.map(ps => ps.servico_id);
    const servicosRelacionados = servicosCache.filter(s => servicoIds.includes(s.id));
    const totalValor = servicosRelacionados.reduce((sum, s) => sum + s.preco, 0);
    return {
      totalServicos: servicosRelacionados.length,
      totalValor,
    };
  };

  const toggleAtivo = async (id: string) => {
    if (isReadOnly) return toast.error('Ação bloqueada: seu usuário possui permissão apenas de leitura.');
    const prof = profissionais.find(p => p.id === id);
    if (!prof) return;
    const novoAtivo = !prof.ativo;
    const resultado = await atualizarProfissional(id, { ativo: novoAtivo });
    if (resultado.ok) {
      setProfissionais(prev => prev.map(p => p.id === id ? { ...p, ativo: novoAtivo } : p));
    } else {
      toast.error(`Erro ao atualizar: ${resultado.error}`);
    }
  };

  const excluir = async (id: string) => {
    if (isReadOnly) return toast.error('Ação bloqueada: seu usuário possui permissão apenas de leitura.');
    if (!confirm('Excluir este profissional?')) return;
    const resultado = await excluirProfissional(id);
    if (resultado.ok) {
      setProfissionais(prev => prev.filter(p => p.id !== id));
      setProfServCache(prev => prev.filter(ps => ps.profissional_id !== id));
    } else {
      toast.error(`Erro ao excluir: ${resultado.error}`);
    }
  };

  const handleFotoUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      setFotoFile(file);
      const reader = new FileReader();
      reader.onload = (event) => {
        setFotoLocal(event.target?.result as string);
      };
      reader.readAsDataURL(file);
    }
  };

  const salvar = async (e: React.FormEvent<HTMLFormElement>) => {
    if (isReadOnly) { e.preventDefault(); return toast.error('Ação bloqueada: seu usuário possui permissão apenas de leitura.'); }
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const jornada: JornadaSemanal = {};
    for (let d = 0; d <= 6; d++) {
      const inicio = form.get(`jornada_${d}_inicio`) as string;
      const fim = form.get(`jornada_${d}_fim`) as string;
      const intervalo_inicio = form.get(`jornada_${d}_intervalo_inicio`) as string;
      const intervalo_fim = form.get(`jornada_${d}_intervalo_fim`) as string;
      if (inicio && fim) {
        jornada[d] = { inicio, fim, intervalo_inicio, intervalo_fim };
      }
    }

    let finalFotoUrl = editando?.foto_url || null;

    if (fotoFile) {
      const fileExt = fotoFile.name.split('.').pop();
      const fileName = `prof-${Date.now()}.${fileExt}`;
      const filePath = `profissionais/${fileName}`;
      
      const { error: uploadError } = await supabase.storage
        .from('avatars')
        .upload(filePath, fotoFile, { upsert: true });

      if (!uploadError) {
        const { data: { publicUrl } } = supabase.storage
          .from('avatars')
          .getPublicUrl(filePath);
        finalFotoUrl = publicUrl;
      } else {
        toast.error(`Erro ao salvar foto: ${uploadError.message}`);
      }
    }

    const pinDigitado = (form.get('stock_pin') as string)?.trim() || '';
    const catFinal = (categoriaSelecionada || '').trim() || (isAuxiliarSelecionado ? 'Auxiliar (Cabelo)' : 'Cabeleireiro(a)');
    const isAuxFinal = Boolean(isAuxiliarSelecionado || catFinal.toLowerCase().includes('auxiliar'));

    const profissionalData = {
      nome: editando ? nomeEditando : (form.get('nome') as string),
      foto_url: finalFotoUrl,
      categoria: catFinal,
      cargo: isAuxFinal ? 'Auxiliar (Cabelo)' : catFinal,
      role_title: isAuxFinal ? 'Auxiliar (Cabelo)' : catFinal,
      is_auxiliar: isAuxFinal,
      especialidades: isAuxFinal
        ? Array.from(new Set(['Auxiliar (Cabelo)', ...especialidadesSelecionadas]))
        : especialidadesSelecionadas.filter(e => e !== 'Auxiliar (Cabelo)'),
      ativo: true,
      jornada_semanal: jornada,
      product_commission_pct: editando?.product_commission_pct ?? 0,
      // stock_pin fora do payload: PIN só pela rota da gestão, hasheado
      // no servidor (PUT abaixo). Em branco na edição = manter o atual.
      periodo_recebimento: editando?.periodo_recebimento ?? periodoRecebimento,
    };

    let profissionalId: string;
    let profileId: string | null = null;

    if (criarAcesso && !editando) {
      try {
        const resAcesso = await fetch('/api/admin/equipe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ 
            email: acessoData.email, 
            password: acessoData.password, 
            full_name: form.get('nome') as string, 
            role: acessoData.role, 
            permissions: acessoData.permissions 
          }),
        });
        const dataAcesso = await resAcesso.json();
        if (!resAcesso.ok) throw new Error(dataAcesso.error || 'Erro ao criar acesso');
        profileId = dataAcesso.user?.id || null;
      } catch (err: any) {
        toast.error(`Erro ao criar acesso ao sistema: ${err.message}`);
        return;
      }
    }

    if (editando) {
      const resultado = await atualizarProfissional(editando.id, profissionalData);
      if (!resultado.ok) {
        toast.error(`Erro ao salvar: ${resultado.error}`);
        return;
      }
      profissionalId = editando.id;
      setProfissionais(prev => prev.map(p => p.id === editando.id ? { ...p, ...profissionalData, stock_pin: null } : p));
    } else {
      const payloadCriacao = { ...profissionalData, profile_id: profileId };
      const resultado = await criarProfissional(payloadCriacao);
      if (resultado.error || !resultado.id) {
        toast.error(`Erro ao salvar: ${resultado.error ?? 'resposta vazia do banco'}`);
        return;
      }
      profissionalId = resultado.id;
      const novo: Profissional = {
        id: profissionalId,
        ...profissionalData,
        stock_pin: null,
        criado_em: new Date().toISOString(),
      };
      setProfissionais(prev => [...prev, novo]);
    }

    // PIN de estoque: definido/trocado só pela gestão, hasheado no servidor.
    if (pinDigitado) {
      try {
        const resPin = await fetch('/api/admin/estoque/pin', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ profissionalId, pin: pinDigitado }),
        });
        const dataPin = await resPin.json().catch(() => ({}));
        if (!resPin.ok || dataPin?.ok !== true) {
          toast.warning(`Profissional salvo, mas o PIN não foi definido: ${dataPin?.error || 'só a gestão define o PIN de estoque.'}`);
        } else {
          setProfissionais(prev => prev.map(p => p.id === profissionalId ? { ...p, stock_pin: null, stock_pin_definido: true } as Profissional : p));
        }
      } catch {
        toast.warning('Profissional salvo, mas não foi possível definir o PIN de estoque agora.');
      }
    }

    // Vincular serviços
    const vinculo = await vincularProfissionalServicos(profissionalId, servicosSelecionados);
    if (!vinculo.ok) {
      toast.warning(`Profissional salvo, mas houve erro ao vincular serviços: ${vinculo.error}`);
    }
    if (vinculo.ok) {
      setProfServCache(prev => {
        const filtrado = prev.filter(ps => ps.profissional_id !== profissionalId);
        const novosVinculos = servicosSelecionados.map(sId => ({
          profissional_id: profissionalId,
          servico_id: sId
        }));
        return [...filtrado, ...novosVinculos];
      });
    }

    setEditando(null);
    setFotoLocal(null);
    setFotoFile(null);
    setServicosSelecionados([]);
    setEspecialidadesSelecionadas([]);
    setDiasAtivos([]);
    setCriarAcesso(false);
    setAcessoData({
      email: '',
      password: '',
      role: 'studio_profissional',
      permissions: { ...DEFAULT_PERMISSIONS, agenda: 'write', comissoes: 'read', servicos: 'read', relatorios: 'none' }
    });
    setShowForm(false);
  };

  const abrirForm = (prof?: Profissional) => {
    // Recolhe todas as categorias de serviços por padrão para deixar a tela limpa
    const todasCategorias = Array.from(new Set(servicosCache.map(s => s.categoria || 'Outros')));
    setCategoriasColapsadas(todasCategorias);

    if (prof) {
      setEditando(prof);
      setFotoLocal(prof.foto_url ?? null);
      setFotoFile(null);
      setNomeEditando(prof.nome);
      setServicosSelecionados(profServCache.filter(ps => ps.profissional_id === prof.id).map(ps => ps.servico_id));
      setDiasAtivos(Object.keys(prof.jornada_semanal || {}).map(Number));
      setEspecialidadesSelecionadas(prof.especialidades || []);
      const catLabel = getCategoriaLabel(prof);
      const isAux = catLabel.toLowerCase().includes('auxiliar');
      setIsAuxiliarSelecionado(isAux);
      setCategoriaSelecionada(catLabel);
      setModoOutraCategoria(false);
      setPeriodoRecebimento(prof.periodo_recebimento || 'semanal');
    } else {
      setEditando(null);
      setFotoLocal(null);
      setFotoFile(null);
      setNomeEditando('');
      setServicosSelecionados([]);
      setEspecialidadesSelecionadas([]);
      setIsAuxiliarSelecionado(false);
      setCategoriaSelecionada(categoriasOpcoes[0] || 'Cabeleireiro(a)');
      setModoOutraCategoria(false);
      setPeriodoRecebimento('semanal');
      setDiasAtivos([]);
      setCriarAcesso(false);
      setAcessoData({
        email: '',
        password: '',
        role: 'studio_profissional',
        permissions: { ...DEFAULT_PERMISSIONS, agenda: 'write', comissoes: 'read', servicos: 'read', relatorios: 'none' }
      });
    }
    setShowForm(true);
  };

  return (
    <div className="py-4 w-full">
      <SectionTitle title="Profissionais" subtitle="Cadastro · Jornada · Agenda" align="left" />
      {isReadOnly && <ReadOnlyNotice modulo="Profissionais" />}

        {/* Barra de ações */}
        <div className="flex flex-col sm:flex-row gap-4 mt-10 mb-6">
          <div className="relative flex-1">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-foreground/40" size={18} />
            <input
              value={busca} onChange={e => setBusca(e.target.value)}
              className="w-full pl-10 pr-3 py-2.5 bg-[var(--color-card)] border border-[var(--border-subtle)] rounded-lg text-foreground placeholder:text-foreground/40 focus:outline-none focus:ring-2 focus:ring-primary/50"
              placeholder="Buscar por nome ou especialidade..."
            />
          </div>

          <ViewToggle
            options={[
              { id: 'grid', label: 'Grade' },
              { id: 'list', label: 'Lista' }
            ]}
            selectedId={viewMode}
            onChange={setViewMode}
            className="hidden sm:flex self-center"
          />



          <Button variant="primary" size="md" className={isReadOnly ? 'hidden' : ''} onClick={() => abrirForm()}>
            <Plus size={18} className="mr-2" /> Novo Profissional
          </Button>
        </div>

        {loading && (
          <div className="text-center py-6 text-foreground/50">Carregando profissionais...</div>
        )}

        {/* Form Modal */}
        {showForm && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-foreground/[0.7] backdrop-blur-sm p-4">
            <div className="w-full max-w-4xl p-6 animate-in fade-in zoom-in-95 max-h-[90vh] overflow-y-auto bg-[var(--background)] rounded-2xl shadow-2xl border border-[var(--border-subtle)]">
              <div className="flex justify-between items-center mb-6">
                <h3 className="text-xl font-bold">{editando ? 'Editar Profissional' : 'Novo Profissional'}</h3>
                <button 
                  onClick={() => { setShowForm(false); setEditando(null); setFotoLocal(null); setServicosSelecionados([]); setDiasAtivos([]); }}
                  className="p-2 hover:bg-[var(--background)] rounded-full text-foreground/50 hover:text-foreground transition-colors"
                >
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
                </button>
              </div>
            <form onSubmit={salvar} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-12 gap-6">
                <div className="sm:col-span-12">
                  <label className="block text-xs text-foreground/60 mb-1">Nome</label>
                  <input 
                    name="nome" 
                    required
                    value={editando?.nome ?? ''}
                    onChange={e => setNomeEditando(e.target.value)}
                    className="w-full bg-[var(--color-card)] border border-[var(--border-subtle)] rounded-lg p-2.5 text-foreground text-sm focus:outline-none focus:border-gold" 
                  />
                </div>
                <div className="sm:col-span-6">
                  <label className="block text-xs text-foreground/60 mb-1">Categoria / Função Principal *</label>
                  <div className="flex flex-col gap-2">
                    <div className="flex gap-2 flex-wrap">
                      {categoriasOpcoes.map(catOpcao => {
                        const isAuxOpcao = catOpcao.toLowerCase().includes('auxiliar');
                        const selecionada = !modoOutraCategoria && categoriaSelecionada === catOpcao;
                        return (
                          <button
                            key={catOpcao}
                            type="button"
                            onClick={() => {
                              setModoOutraCategoria(false);
                              setCategoriaSelecionada(catOpcao);
                              setIsAuxiliarSelecionado(isAuxOpcao);
                              if (isAuxOpcao) {
                                setAcessoData(prev => ({ ...prev, role: 'studio_auxiliar' as Role }));
                              }
                            }}
                            className={`flex-1 min-w-[115px] py-2 px-2.5 text-xs font-bold rounded-lg border transition-all flex items-center justify-center gap-1.5 ${
                              selecionada
                                ? isAuxOpcao
                                  ? 'bg-blue-500 border-blue-500 text-white shadow-sm'
                                  : 'bg-gold border-gold text-background shadow-sm'
                                : isAuxOpcao
                                  ? 'bg-[var(--color-card)] border-[var(--border-subtle)] text-foreground/70 hover:border-blue-500/40'
                                  : 'bg-[var(--color-card)] border-[var(--border-subtle)] text-foreground/70 hover:border-gold/40'
                            }`}
                          >
                            <span>{getCategoriaIcon(catOpcao, isAuxOpcao)}</span> {catOpcao}
                          </button>
                        );
                      })}
                      <button
                        type="button"
                        onClick={() => {
                          setModoOutraCategoria(true);
                          setIsAuxiliarSelecionado(false);
                        }}
                        className={`py-2 px-2.5 text-xs font-bold rounded-lg border transition-all flex items-center justify-center gap-1 ${
                          modoOutraCategoria
                            ? 'bg-gold border-gold text-background shadow-sm'
                            : 'bg-[var(--color-card)] border-[var(--border-subtle)] text-foreground/70 hover:border-gold/40'
                        }`}
                      >
                        + Outra
                      </button>
                    </div>
                    {(modoOutraCategoria || !categoriasOpcoes.includes(categoriaSelecionada)) && (
                      <input
                        type="text"
                        value={categoriaSelecionada}
                        onChange={e => {
                          const val = e.target.value;
                          setCategoriaSelecionada(val);
                          setIsAuxiliarSelecionado(val.toLowerCase().includes('auxiliar'));
                        }}
                        placeholder="Digite ou edite o nome da categoria..."
                        required
                        className="w-full bg-[var(--color-card)] border border-[var(--border-subtle)] rounded-lg p-2.5 text-foreground text-sm focus:outline-none focus:border-gold"
                      />
                    )}
                  </div>
                </div>
                <div className="sm:col-span-6">
                  <label className="block text-xs text-foreground/60 mb-1 flex items-center gap-1">
                    <Lock size={12} className="text-gold" /> Senha / PIN Estoque
                  </label>
                  <div className="relative">
                    <input
                      name="stock_pin"
                      type="password"
                      autoComplete="new-password"
                      placeholder={editando ? 'Em branco mantém o PIN atual' : 'Defina um PIN individual (mín. 4 dígitos)'}
                      className="w-full bg-[var(--color-card)] border border-[var(--border-subtle)] rounded-lg p-2.5 text-foreground text-sm font-mono focus:outline-none focus:border-gold"
                    />
                  </div>
                  <p className="text-[10px] text-foreground/40 mt-1">Senha pessoal para dar entrada/baixa no estoque. Só a gestão define ou troca; o PIN atual não é exibido. Sem PIN definido, a retirada fica bloqueada.</p>
                </div>

                <div className="sm:col-span-7">
                  <label className="block text-xs text-foreground/60 mb-2">Especialidades</label>
                  <div className="flex flex-wrap gap-2">
                    {Array.from(new Set(servicosCache.map(s => s.categoria || 'Outros'))).map(cat => {
                      const isSelected = especialidadesSelecionadas.includes(cat);
                      return (
                        <button
                          key={cat}
                          type="button"
                          onClick={() => {
                            setEspecialidadesSelecionadas(prev =>
                              isSelected ? prev.filter(c => c !== cat) : [...prev, cat]
                            );
                          }}
                          className={`px-3 py-1 rounded-full text-xs font-semibold border transition-colors ${
                            isSelected
                              ? 'bg-gold/20 border-gold text-gold'
                              : 'bg-foreground/5 border-[var(--border-subtle)] text-foreground/60 hover:border-gold/50 hover:text-foreground'
                          }`}
                        >
                          {cat}
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-[10px] text-foreground/40 mt-2">Você pode clicar para adicionar manualmente, ou selecionar os serviços abaixo para adicionar automaticamente.</p>
                </div>
                <div className="sm:col-span-6">
                  <label className="block text-xs text-foreground/60 mb-1">Foto <span className="text-foreground/30">(opcional)</span></label>
                  <div className="flex items-center gap-3">
                    {fotoLocal && (
                      <div className="w-12 h-12 rounded-full overflow-hidden shrink-0 border border-[var(--border-subtle)] bg-foreground/5 relative">
                        <Image src={fotoLocal} alt="Prévia" fill className="object-cover" />
                      </div>
                    )}
                    <label className="flex-1 flex items-center gap-2 cursor-pointer bg-[var(--background)] border border-[var(--border-subtle)] rounded-lg p-2.5 text-foreground text-sm hover:border-gold transition-colors">
                      <span className="truncate flex-1">{fotoLocal ? 'Trocar Foto...' : 'Selecionar Arquivo...'}</span>
                      <input type="file" accept="image/*" className="hidden" onChange={handleFotoUpload} />
                    </label>
                  </div>
                  {fotoLocal && (
                    <p className="text-[10px] text-foreground/40 mt-1">A imagem será ajustada num círculo automaticamente.</p>
                  )}
                </div>
              </div>

              {/* Acesso ao Sistema */}
              {!editando && (
                <div className="bg-[var(--color-card)] p-4 rounded-xl border border-[var(--border-subtle)] space-y-4">
                  <label className="flex items-center gap-2 cursor-pointer font-bold text-sm text-gold">
                    <input 
                      type="checkbox" 
                      checked={criarAcesso} 
                      onChange={(e) => setCriarAcesso(e.target.checked)}
                      className="accent-primary w-4 h-4"
                    />
                    Gerar Acesso ao Sistema para este Profissional
                  </label>
                  
                  {criarAcesso && (
                    <div className="animate-in fade-in slide-in-from-top-2 space-y-4">
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                        <div>
                          <label className="block text-xs font-bold text-foreground/60 uppercase mb-1">E-mail de Acesso</label>
                          <input 
                            type="email" 
                            required={criarAcesso}
                            value={acessoData.email}
                            onChange={e => setAcessoData({...acessoData, email: e.target.value})}
                            className="w-full bg-[var(--color-card)] border border-[var(--border-subtle)] rounded-lg px-3 py-2 text-foreground focus:ring-1 focus:ring-primary outline-none"
                            placeholder="email@salao.com"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-bold text-foreground/60 uppercase mb-1">Senha Provisória</label>
                          <input 
                            type="password" 
                            required={criarAcesso}
                            value={acessoData.password}
                            onChange={e => setAcessoData({...acessoData, password: e.target.value})}
                            className="w-full bg-[var(--color-card)] border border-[var(--border-subtle)] rounded-lg px-3 py-2 text-foreground focus:ring-1 focus:ring-primary outline-none"
                            placeholder="••••••••"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-bold text-foreground/60 uppercase mb-1">Função (Role)</label>
                          <select 
                            value={acessoData.role}
                            onChange={e => setAcessoData({...acessoData, role: e.target.value as Role})}
                            className="w-full bg-[var(--color-card)] border border-[var(--border-subtle)] rounded-lg px-3 py-2 text-foreground focus:ring-1 focus:ring-primary outline-none"
                          >
                            {Object.entries(ROLES)
                              .filter(([_, value]) => value !== ROLES.ALUNO && value !== ROLES.CUSTOMER)
                              .map(([key, value]) => (
                              <option key={key} value={value}>{ROLE_LABELS[value as Role] || value}</option>
                            ))}
                          </select>
                        </div>
                      </div>

                      <div className="flex flex-col gap-1 mt-2">
                        <label className="block text-xs font-bold text-foreground/60 uppercase mb-2">Permissões de Abas</label>
                        <div className="max-h-64 overflow-y-auto bg-[var(--color-card)] rounded-xl border border-[var(--border-subtle)] p-2 space-y-4">
                          
                          {/* STUDIO */}
                          <div>
                            <h4 className="text-xs font-bold text-gold uppercase mb-2 px-2">Studio (Salão)</h4>
                            <div className="space-y-1">
                              {STUDIO_MODULES.map(mod => (
                                <div key={mod.id} className="flex justify-between items-center text-sm px-2 py-1 border-b border-[var(--border-subtle)] last:border-0">
                                  <span className="font-medium text-foreground/80">{mod.label}</span>
                                  <select 
                                    value={acessoData.permissions[mod.id] || 'none'}
                                    onChange={(e) => setAcessoData({...acessoData, permissions: {...acessoData.permissions, [mod.id]: e.target.value as PermissionLevel}})}
                                    className="bg-[var(--background)] border border-[var(--border-subtle)] text-xs rounded px-2 py-1 outline-none focus:border-gold"
                                  >
                                    <option value="none">Ocultar</option>
                                    <option value="read">Leitura</option>
                                    <option value="write">Edição</option>
                                  </select>
                                </div>
                              ))}
                            </div>
                          </div>

                          {/* LOJA */}
                          <div>
                            <h4 className="text-xs font-bold text-gold uppercase mb-2 px-2 mt-4">Loja Física / E-commerce</h4>
                            <div className="space-y-1">
                              {LOJA_MODULES.map(mod => (
                                <div key={mod.id} className="flex justify-between items-center text-sm px-2 py-1 border-b border-[var(--border-subtle)] last:border-0">
                                  <span className="font-medium text-foreground/80">{mod.label}</span>
                                  <select 
                                    value={acessoData.permissions[mod.id] || 'none'}
                                    onChange={(e) => setAcessoData({...acessoData, permissions: {...acessoData.permissions, [mod.id]: e.target.value as PermissionLevel}})}
                                    className="bg-[var(--background)] border border-[var(--border-subtle)] text-xs rounded px-2 py-1 outline-none focus:border-gold"
                                  >
                                    <option value="none">Ocultar</option>
                                    <option value="read">Leitura</option>
                                    <option value="write">Edição</option>
                                  </select>
                                </div>
                              ))}
                            </div>
                          </div>

                          {/* ACADEMY */}
                          <div>
                            <h4 className="text-xs font-bold text-gold uppercase mb-2 px-2 mt-4">Academy (Cursos)</h4>
                            <div className="space-y-1">
                              {ACADEMY_MODULES.map(mod => (
                                <div key={mod.id} className="flex justify-between items-center text-sm px-2 py-1 border-b border-[var(--border-subtle)] last:border-0">
                                  <span className="font-medium text-foreground/80">{mod.label}</span>
                                  <select 
                                    value={acessoData.permissions[mod.id] || 'none'}
                                    onChange={(e) => setAcessoData({...acessoData, permissions: {...acessoData.permissions, [mod.id]: e.target.value as PermissionLevel}})}
                                    className="bg-[var(--background)] border border-[var(--border-subtle)] text-xs rounded px-2 py-1 outline-none focus:border-gold"
                                  >
                                    <option value="none">Ocultar</option>
                                    <option value="read">Leitura</option>
                                    <option value="write">Edição</option>
                                  </select>
                                </div>
                              ))}
                            </div>
                          </div>

                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Serviços que realiza */}
              <div>
                <label className="block text-xs text-foreground/60 mb-3">Serviços Oferecidos (por categoria)</label>
                <div className="space-y-4">
                  {Object.entries(
                    servicosCache.reduce((acc, servico) => {
                      const cat = servico.categoria || 'Outros';
                      if (!acc[cat]) acc[cat] = [];
                      acc[cat].push(servico);
                      return acc;
                    }, {} as Record<string, Servico[]>)
                  ).map(([categoria, servicos]) => (
                    <div key={categoria} className="bg-[var(--background)] p-3 rounded-lg border border-[var(--border-subtle)]">
                      <button
                        type="button"
                        className="w-full text-xs font-bold uppercase tracking-wider text-gold flex items-center justify-between cursor-pointer"
                        onClick={() => setCategoriasColapsadas(prev =>
                          prev.includes(categoria)
                            ? prev.filter(c => c !== categoria)
                            : [...prev, categoria]
                        )}
                      >
                        <span className="flex items-center gap-2">
                          {categoria}
                          <ChevronDown
                            size={14}
                            className={`transition-transform duration-200 ${categoriasColapsadas.includes(categoria) ? '-rotate-90' : 'rotate-0'}`}
                          />
                        </span>
                        <span className="text-[10px] text-foreground/40 font-normal">{servicos.length} serviços</span>
                      </button>
                      {!categoriasColapsadas.includes(categoria) && (
                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 mt-2">
                          {servicos.map(servico => (
                            <label key={servico.id} className="flex items-center gap-2 text-sm text-foreground bg-[var(--color-card)] border border-[var(--border-subtle)] p-2 rounded cursor-pointer hover:border-gold transition-colors">
                              <input 
                                type="checkbox" 
                                checked={servicosSelecionados.includes(servico.id)} 
                                onChange={(e) => {
                                  if (e.target.checked) {
                                    setServicosSelecionados(prev => [...prev, servico.id]);
                                    const cat = servico.categoria || 'Outros';
                                    setEspecialidadesSelecionadas(prev => prev.includes(cat) ? prev : [...prev, cat]);
                                  } else {
                                    setServicosSelecionados(prev => prev.filter(id => id !== servico.id));
                                  }
                                }}
                                className="accent-primary w-4 h-4 shrink-0"
                              />
                              <span className="truncate flex-1">{servico.nome}</span>
                            </label>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>

              {/* Jornada semanal */}
              <div>
                <label className="block text-xs text-foreground/60 mb-2">Jornada Semanal</label>
                <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3">
                  {DIAS_SEMANA.map((dia, i) => {
                    const isAtivo = diasAtivos.includes(i);
                    const jornada = editando?.jornada_semanal?.[i];
                    return (
                      <div key={i} className={`rounded-lg p-3 border transition-colors ${isAtivo ? 'bg-[var(--background)] border-gold/50' : 'bg-foreground/5 border-[var(--border-subtle)]'}`}>
                        <label className="flex items-center justify-center gap-2 cursor-pointer mb-2">
                          <input 
                            type="checkbox" 
                            checked={isAtivo}
                            onChange={(e) => {
                              if (e.target.checked) setDiasAtivos(prev => [...prev, i]);
                              else setDiasAtivos(prev => prev.filter(d => d !== i));
                            }}
                            className="accent-primary"
                          />
                          <span className={`text-sm font-bold ${isAtivo ? 'text-gold' : 'text-foreground/60'}`}>{dia}</span>
                        </label>
                        
                        {isAtivo ? (
                          <div className="space-y-1 animate-in fade-in">
                            <input name={`jornada_${i}_inicio`} type="time" defaultValue={jornada?.inicio ?? '09:00'} className="w-full bg-transparent border border-[var(--border-subtle)] rounded px-2 py-1 text-xs text-center text-foreground focus:outline-none focus:border-gold" required />
                            <input name={`jornada_${i}_fim`} type="time" defaultValue={jornada?.fim ?? '18:00'} className="w-full bg-transparent border border-[var(--border-subtle)] rounded px-2 py-1 text-xs text-center text-foreground focus:outline-none focus:border-gold" required />
                            <div className="pt-2 border-t border-[var(--border-subtle)] mt-1">
                              <span className="text-[9px] text-foreground/50 block text-center mb-1">Intervalo</span>
                              <input name={`jornada_${i}_intervalo_inicio`} type="time" defaultValue={jornada?.intervalo_inicio ?? '12:00'} className="w-full bg-transparent border border-[var(--border-subtle)] rounded px-2 py-1 text-xs text-center text-foreground focus:outline-none focus:border-gold mb-1" />
                              <input name={`jornada_${i}_intervalo_fim`} type="time" defaultValue={jornada?.intervalo_fim ?? '13:00'} className="w-full bg-transparent border border-[var(--border-subtle)] rounded px-2 py-1 text-xs text-center text-foreground focus:outline-none focus:border-gold" />
                            </div>
                          </div>
                        ) : (
                          <div className="text-[10px] text-foreground/40 text-center py-2">Folga</div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-6 mt-6 border-t border-[var(--border-subtle)] sticky bottom-0 bg-[var(--background)] py-4 z-10">
                <Button type="button" variant="ghost" size="md" onClick={() => { setShowForm(false); setEditando(null); setFotoLocal(null); setServicosSelecionados([]); setDiasAtivos([]); }}>Cancelar</Button>
                <Button type="submit" variant="primary" size="md">Salvar</Button>
              </div>
            </form>
            </div>
          </div>
        )}

        {/* Cards de profissionais */}
        <div className={viewMode === 'grid' ? "grid grid-cols-1 md:grid-cols-2 gap-6" : "flex flex-col gap-4"}>
          {filtrados.map(prof => {
            const stats = statsProfissional(prof.id);
            const servicos = servicosDoProfissional(prof.id);
            const isExpanded = expandido === prof.id;
            return (
              <CardGlass key={prof.id} className={`transition-all duration-300 ${!prof.ativo ? 'opacity-50' : ''}`}>
                <div className="flex items-start gap-4">
                  {/* Avatar compacto */}
                  <div className="relative w-14 h-14 rounded-full bg-gold/10 flex items-center justify-center text-gold shrink-0 overflow-hidden border border-gold/20">
                    {prof.foto_url ? (
                      <Image src={prof.foto_url} alt={prof.nome} fill className="object-cover" sizes="56px" />
                    ) : (
                      <User2 size={24} />
                    )}
                  </div>

                  {/* Info */}
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-1 flex-wrap">
                      <h3 className="font-bold text-lg truncate">{prof.nome}</h3>
                      {(() => {
                        const catLabel = getCategoriaLabel(prof);
                        const catLower = catLabel.toLowerCase();
                        const isAux = catLower.includes('auxiliar');
                        const isUnha = catLower.includes('unha') || catLower.includes('manicure') || catLower.includes('pedic') || catLower.includes('podolog');
                        return (
                          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                            isAux
                              ? 'bg-blue-500/15 text-blue-600 dark:text-blue-400 border border-blue-500/30'
                              : isUnha
                                ? 'bg-purple-100 text-purple-950 border border-purple-300'
                                : 'bg-gold/15 text-gold-dim border border-gold/40'
                          }`}>
                            {getCategoriaIcon(catLabel, isAux)} {catLabel}
                          </span>
                        );
                      })()}
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${prof.ativo ? 'bg-emerald-100 text-emerald-900 border-emerald-300' : 'bg-red-100 text-red-900 border-red-300'}`}>
                        {prof.ativo ? 'Ativo' : 'Inativo'}
                      </span>
                    </div>

                    {/* Especialidades */}
                    {prof.especialidades && prof.especialidades.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 mb-3">
                        {prof.especialidades.map(esp => (
                          <span key={esp} className="px-2 py-0.5 rounded-full text-[10px] bg-gold/15 text-gold-dim border border-gold/30 font-bold">{esp}</span>
                        ))}
                      </div>
                    )}

                    {/* Stats */}
                    <div className="flex flex-wrap gap-4 text-xs text-foreground/70 mt-2 font-medium">
                      <span className="flex items-center gap-1"><Calendar size={12} /> {stats.totalServicos} serviços</span>
                      <span className="flex items-center gap-1" title="Valor total de serviços executados"><CheckCircle2 size={12} className="text-emerald-700" /> R$ {stats.totalValor.toFixed(2)}</span>
                      <span className="flex items-center gap-1 text-gold-dim font-bold" title="PIN individual para autorizar entradas e baixas de estoque (validado no servidor; nunca exibido)">
                        <Lock size={12} className="text-gold-dim" /> PIN Estoque:{' '}
                        <span className="font-mono bg-gold/15 px-1.5 py-0.5 rounded text-gold-dim">
                          {(prof as any).stock_pin_definido ? '••••' : 'não definido'}
                        </span>
                      </span>
                    </div>

                    {/* Expandido */}
                    {isExpanded && (
                      <div className="mt-4 pt-4 border-t border-[var(--border-subtle)] space-y-3">
                        {/* Serviços */}
                        <div>
                          <span className="text-xs text-foreground/40 uppercase tracking-wider">Serviços que executa</span>
                          <div className="flex flex-wrap gap-1.5 mt-1.5">
                            {servicos.length > 0 ? servicos.map(s => (
                              <span key={s.id} className="px-2 py-0.5 rounded text-[10px] bg-foreground/5 text-foreground/70">{s.nome} ({s.duracao_min}min · R$ {Number(s.preco).toFixed(2)})</span>
                            )) : <span className="text-xs text-foreground/30">Nenhum vínculo</span>}
                          </div>
                        </div>
                        {/* Jornada */}
                        <div>
                          <span className="text-xs text-foreground/40 uppercase tracking-wider">Jornada Semanal</span>
                          <div className="grid grid-cols-4 sm:grid-cols-7 gap-1.5 mt-1.5">
                            {DIAS_SEMANA.map((dia, i) => {
                              const j = prof.jornada_semanal[i];
                              return (
                                <div key={i} className={`text-center rounded p-1.5 text-[10px] ${j ? 'bg-gold/10 text-gold' : 'bg-foreground/5 text-foreground/30'}`}>
                                  <div className="font-bold">{dia}</div>
                                  {j ? (
                                    <>
                                      <div>{j.inicio}-{j.fim}</div>
                                      {(j.intervalo_inicio && j.intervalo_fim) && <div className="text-[8.5px] opacity-70 mt-0.5">Pausa: {j.intervalo_inicio}-{j.intervalo_fim}</div>}
                                    </>
                                  ) : <div>Folga</div>}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Ações */}
                  <div className={`flex flex-col gap-1 shrink-0 ${isReadOnly ? 'hidden' : ''}`}>
                    <button onClick={() => setExpandido(isExpanded ? null : prof.id)} className="p-1.5 rounded-md hover:bg-foreground/5 text-foreground/40 hover:text-foreground/70 text-xs">{isExpanded ? '▲' : '▼'}</button>
                    <button onClick={() => abrirForm(prof)} title="Editar" className="p-1.5 rounded-md hover:bg-foreground/5 text-foreground/60 hover:text-gold transition-colors"><Edit size={14} /></button>
                    <button onClick={() => toggleAtivo(prof.id)} title={prof.ativo ? 'Desativar' : 'Ativar'} className="p-1.5 rounded-md hover:bg-foreground/5 text-foreground/60 hover:text-amber-400 transition-colors"><User2 size={14} /></button>
                    <button onClick={() => excluir(prof.id)} title="Excluir" className="p-1.5 rounded-md hover:bg-red-500/10 text-foreground/60 hover:text-red-400 transition-colors"><Trash2 size={14} /></button>
                  </div>
                </div>
              </CardGlass>
            );
          })}
        </div>

        {filtrados.length === 0 && (
          <CardGlass className="text-center py-6 mt-4">
            <p className="text-xs text-foreground/50">Nenhum profissional encontrado.</p>
          </CardGlass>
        )}
    </div>
  );
}
