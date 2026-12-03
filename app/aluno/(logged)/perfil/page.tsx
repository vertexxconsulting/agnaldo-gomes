'use client';

import { useState, useEffect } from 'react';
import { User, Mail, Phone, Lock, Trophy, Flame, Star, Award, Eye, EyeOff } from 'lucide-react';
import { Button } from '@/components/Button';
import { supabase } from '@/lib/supabase';

interface UserProfile {
  nome: string;
  email: string;
  telefone: string;
  pontos: number;
  nivel: string;
  streak: number;
  medalhas: { nome: string; cor: string }[];
}

// Fallback vazio
const DEFAULT_PROFILE: UserProfile = {
  nome: '',
  email: '',
  telefone: '',
  pontos: 0,
  nivel: 'Iniciante',
  streak: 1,
  medalhas: [],
};

export default function PerfilAlunoPage() {
  const [profile, setProfile] = useState<UserProfile>(DEFAULT_PROFILE);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const [nome, setNome] = useState('');
  const [email, setEmail] = useState('');
  const [telefone, setTelefone] = useState('');

  // Troca opcional de senha pelo próprio aluno
  const [novaSenha, setNovaSenha] = useState('');
  const [confirmarSenha, setConfirmarSenha] = useState('');
  const [mostrarSenha, setMostrarSenha] = useState(false);
  const [savingPassword, setSavingPassword] = useState(false);
  const [passwordFeedback, setPasswordFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  useEffect(() => {
    const carregarPerfil = async () => {
      try {
        const { data: { user } } = await supabase.auth.getUser();
        if (!user) {
          return;
        }

        // Busca dados de 'profiles' sem requisitar a coluna 'phone' (inexistente na tabela)
        let perfilData: { id?: string; email?: string; full_name?: string; avatar_url?: string; role?: string } | null = null;
        try {
          const { data, error: perfisError } = await supabase
            .from('profiles')
            .select('id, email, full_name, avatar_url, role')
            .eq('id', user.id)
            .maybeSingle();

          if (!perfisError && data) {
            perfilData = data;
          }
        } catch (e) {
          console.warn('Erro ao consultar profiles:', e);
        }

        // Obter nome com fallbacks (profiles -> user_metadata)
        const nomeDb =
          perfilData?.full_name ||
          (user.user_metadata?.full_name as string) ||
          (user.user_metadata?.name as string) ||
          (user.user_metadata?.nome as string) ||
          '';

        // Obter email com fallbacks (auth user -> profiles)
        const emailDb = user.email || perfilData?.email || '';

        // Obter telefone com fallbacks (auth user -> user_metadata)
        const telefoneDb =
          (user.phone as string) ||
          (user.user_metadata?.phone as string) ||
          (user.user_metadata?.telefone as string) ||
          '';

        // Buscar dados reais de cursos e certificados para cálculo de pontuação
        let totalCursos = 0;
        let totalCerts = 0;
        try {
          const [enrollmentsRes, certsRes] = await Promise.all([
            supabase.from('course_enrollments').select('id', { count: 'exact', head: true }).eq('user_id', user.id),
            supabase.from('certificates').select('id', { count: 'exact', head: true }).eq('user_id', user.id),
          ]);
          totalCursos = enrollmentsRes.count || 0;
          totalCerts = certsRes.count || 0;
        } catch {
          // não bloqueante
        }

        const pontosCalculados = (totalCursos * 100) + (totalCerts * 500);
        let nivelCalculado = 'Iniciante';
        if (pontosCalculados >= 1000) nivelCalculado = 'Diamante';
        else if (pontosCalculados >= 500) nivelCalculado = 'Ouro';
        else if (pontosCalculados >= 200) nivelCalculado = 'Prata';
        else if (pontosCalculados >= 100) nivelCalculado = 'Bronze';

        const medalhasCalculadas: { nome: string; cor: string }[] = [];
        if (totalCursos > 0) medalhasCalculadas.push({ nome: 'Primeiro Curso', cor: 'yellow' });
        if (totalCerts > 0) medalhasCalculadas.push({ nome: 'Certificado', cor: 'emerald' });
        if (pontosCalculados >= 300) medalhasCalculadas.push({ nome: 'Dedicado', cor: 'blue' });

        setProfile({
          nome: nomeDb || 'Aluno(a)',
          email: emailDb,
          telefone: telefoneDb,
          pontos: pontosCalculados,
          nivel: nivelCalculado,
          streak: 1,
          medalhas: medalhasCalculadas,
        });

        setNome(nomeDb);
        setEmail(emailDb);
        setTelefone(telefoneDb);
      } catch (err) {
        console.error('Erro ao carregar perfil:', err);
      } finally {
        setLoading(false);
      }
    };

    carregarPerfil();
  }, []);

  const handleSalvar = async () => {
    setSaving(true);
    setFeedback(null);
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) {
        setFeedback({ type: 'error', message: 'Sessão expirada. Faça login novamente.' });
        setSaving(false);
        return;
      }

      // 1. Salva na tabela profiles apenas colunas válidas existentes (full_name, email)
      const { error: profileError } = await supabase
        .from('profiles')
        .upsert({
          id: user.id,
          full_name: nome.trim(),
          email: user.email || email.trim(),
          updated_at: new Date().toISOString(),
        });

      if (profileError) {
        console.warn('Aviso ao sincronizar profiles:', profileError);
      }

      // 2. Salva nome e telefone no user_metadata do Supabase Auth
      const updatePayload: { data: Record<string, any> } = {
        data: {
          full_name: nome.trim(),
          name: nome.trim(),
          phone: telefone.trim(),
          telefone: telefone.trim(),
        },
      };

      const { error: authError } = await supabase.auth.updateUser(updatePayload);
      if (authError) {
        console.warn('Aviso ao atualizar user_metadata:', authError);
      }

      setProfile(prev => ({
        ...prev,
        nome: nome.trim() || prev.nome,
        telefone: telefone.trim(),
      }));

      setFeedback({ type: 'success', message: 'Dados salvos com sucesso!' });
      setTimeout(() => setFeedback(null), 4000);
    } catch (err) {
      console.error('Erro ao salvar dados do perfil:', err);
      setFeedback({ type: 'error', message: 'Erro ao salvar alterações. Tente novamente.' });
    } finally {
      setSaving(false);
    }
  };

  const handleAlterarSenha = async (e: React.FormEvent) => {
    e.preventDefault();
    setPasswordFeedback(null);

    if (!novaSenha || novaSenha.length < 6) {
      setPasswordFeedback({ type: 'error', message: 'A nova senha deve ter pelo menos 6 caracteres.' });
      return;
    }
    if (novaSenha !== confirmarSenha) {
      setPasswordFeedback({ type: 'error', message: 'A confirmação de senha não confere.' });
      return;
    }

    setSavingPassword(true);
    try {
      const { error } = await supabase.auth.updateUser({ password: novaSenha });
      if (error) {
        setPasswordFeedback({ type: 'error', message: error.message || 'Não foi possível alterar a senha.' });
      } else {
        setNovaSenha('');
        setConfirmarSenha('');
        setPasswordFeedback({ type: 'success', message: 'Sua senha foi atualizada com sucesso!' });
        setTimeout(() => setPasswordFeedback(null), 5000);
      }
    } catch {
      setPasswordFeedback({ type: 'error', message: 'Erro inesperado ao alterar a senha.' });
    } finally {
      setSavingPassword(false);
    }
  };

  if (loading) {
    return (
      <div className="flex flex-col min-h-screen bg-[#141414] px-4 sm:px-8 lg:px-16 pt-10 pb-20">
        <div className="max-w-4xl mx-auto w-full">
          <div className="h-8 bg-white/10 rounded w-48 animate-pulse mb-2" />
          <div className="h-5 bg-white/10 rounded w-72 animate-pulse mb-8" />
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
            <div className="lg:col-span-2 space-y-6">
              <div className="bg-white/5 border border-white/10 rounded-xl p-6 h-64 animate-pulse" />
              <div className="bg-white/5 border border-white/10 rounded-xl p-6 h-32 animate-pulse" />
            </div>
            <div className="space-y-6">
              <div className="bg-white/5 border border-white/10 rounded-xl p-6 h-48 animate-pulse" />
              <div className="bg-white/5 border border-white/10 rounded-xl p-6 h-32 animate-pulse" />
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col min-h-screen bg-[#141414] px-4 sm:px-8 lg:px-16 pt-10 pb-20">
      <div className="max-w-4xl mx-auto w-full">

        <div className="mb-8">
          <h1 className="text-3xl font-black text-foreground mb-2">Minha Conta</h1>
          <p className="text-white/60">Gerencie seus dados pessoais e acompanhe suas conquistas.</p>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">

          {/* Lado Esquerdo - Dados Pessoais */}
          <div className="lg:col-span-2 flex flex-col gap-6">

            <div className="bg-white/5 border border-white/10 rounded-xl p-6">
              <h2 className="text-xl font-bold text-foreground mb-6">Dados Pessoais</h2>

              {feedback && (
                <div
                  className={`mb-5 p-3.5 rounded-lg text-sm border flex items-center gap-2.5 transition-all ${
                    feedback.type === 'success'
                      ? 'bg-emerald-500/10 border-emerald-500/30 text-black italic'
                      : 'bg-red-500/10 border-red-500/30 text-red-400'
                  }`}
                >
                  <span>{feedback.message}</span>
                </div>
              )}

              <div className="flex flex-col gap-4">
                <div>
                  <label className="block text-sm font-medium text-white/70 mb-1">Nome Completo</label>
                  <div className="relative">
                    <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                      <User size={18} className="text-white/40" />
                    </div>
                    <input
                      type="text"
                      value={nome}
                      onChange={e => setNome(e.target.value)}
                      placeholder="Seu nome completo"
                      className="w-full bg-black/50 border border-white/10 rounded-lg py-2.5 pl-10 pr-4 text-foreground placeholder:text-white/20 focus:outline-none focus:border-gold transition-colors"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-sm font-medium text-white/70 mb-1">E-mail</label>
                    <div className="relative">
                      <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                        <Mail size={18} className="text-white/40" />
                      </div>
                      <input
                        type="email"
                        value={email}
                        readOnly
                        title="E-mail de acesso vinculado à sua conta"
                        placeholder="seu@email.com"
                        className="w-full bg-black/30 border border-white/10 rounded-lg py-2.5 pl-10 pr-4 text-white/60 cursor-not-allowed focus:outline-none"
                      />
                    </div>
                    <span className="text-[11px] text-white/40 mt-1 block">E-mail cadastrado da sua conta</span>
                  </div>

                  <div>
                    <label className="block text-sm font-medium text-white/70 mb-1">Telefone / WhatsApp</label>
                    <div className="relative">
                      <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                        <Phone size={18} className="text-white/40" />
                      </div>
                      <input
                        type="tel"
                        value={telefone}
                        onChange={e => setTelefone(e.target.value)}
                        placeholder="(00) 00000-0000"
                        className="w-full bg-black/50 border border-white/10 rounded-lg py-2.5 pl-10 pr-4 text-foreground placeholder:text-white/20 focus:outline-none focus:border-gold transition-colors"
                      />
                    </div>
                  </div>
                </div>
              </div>

              <div className="mt-6 pt-6 border-t border-white/10 flex justify-end">
                <Button
                  variant="primary"
                  onClick={handleSalvar}
                  disabled={saving}
                >
                  {saving ? 'Salvando...' : 'Salvar Alterações'}
                </Button>
              </div>
            </div>

            {/* Card Opcional de Troca de Senha */}
            <form
              id="alterar-senha"
              onSubmit={handleAlterarSenha}
              className="bg-white/5 border border-white/10 rounded-xl p-6 scroll-mt-24"
            >
              <div className="flex items-center gap-2.5 mb-2">
                <Lock size={18} className="text-gold" />
                <h2 className="text-xl font-bold text-foreground">Alterar Senha</h2>
              </div>
              <p className="text-sm text-white/60 mb-6">
                Caso deseje substituir sua senha inicial por uma senha personalizada de sua preferência, preencha abaixo.
              </p>

              {passwordFeedback && (
                <div
                  className={`mb-5 p-3.5 rounded-lg text-sm border flex items-center gap-2.5 transition-all ${
                    passwordFeedback.type === 'success'
                      ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                      : 'bg-red-500/10 border-red-500/30 text-red-400'
                  }`}
                >
                  <span>{passwordFeedback.message}</span>
                </div>
              )}

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-white/70 mb-1">Nova Senha</label>
                  <div className="relative">
                    <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                      <Lock size={16} className="text-white/40" />
                    </div>
                    <input
                      type={mostrarSenha ? 'text' : 'password'}
                      value={novaSenha}
                      onChange={e => setNovaSenha(e.target.value)}
                      placeholder="Mínimo de 6 caracteres"
                      className="w-full bg-black/50 border border-white/10 rounded-lg py-2.5 pl-10 pr-10 text-foreground placeholder:text-white/20 focus:outline-none focus:border-gold transition-colors"
                    />
                    <button
                      type="button"
                      onClick={() => setMostrarSenha(v => !v)}
                      className="absolute inset-y-0 right-0 pr-3 flex items-center text-white/40 hover:text-white/80 transition-colors"
                      aria-label={mostrarSenha ? 'Ocultar senha' : 'Mostrar senha'}
                    >
                      {mostrarSenha ? <EyeOff size={16} /> : <Eye size={16} />}
                    </button>
                  </div>
                </div>

                <div>
                  <label className="block text-sm font-medium text-white/70 mb-1">Confirmar Nova Senha</label>
                  <div className="relative">
                    <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                      <Lock size={16} className="text-white/40" />
                    </div>
                    <input
                      type={mostrarSenha ? 'text' : 'password'}
                      value={confirmarSenha}
                      onChange={e => setConfirmarSenha(e.target.value)}
                      placeholder="Repita a nova senha"
                      className="w-full bg-black/50 border border-white/10 rounded-lg py-2.5 pl-10 pr-4 text-foreground placeholder:text-white/20 focus:outline-none focus:border-gold transition-colors"
                    />
                  </div>
                </div>
              </div>

              <div className="mt-6 pt-6 border-t border-white/10 flex justify-end">
                <Button
                  type="submit"
                  variant="outline"
                  disabled={savingPassword || !novaSenha || !confirmarSenha}
                >
                  {savingPassword ? 'Atualizando...' : 'Atualizar Senha'}
                </Button>
              </div>
            </form>

          </div>

          {/* Lado Direito - Gamificação */}
          <div className="flex flex-col gap-6">

            {/* Box de Pontuação */}
            <div className="bg-gradient-to-br from-gold/20 to-foreground border border-gold/30 rounded-xl p-6 text-center relative overflow-hidden">
              <div className="absolute -top-10 -right-10 text-primary/10">
                <Trophy size={120} />
              </div>

              <div className="relative z-10">
                <h3 className="text-white/80 font-medium mb-1">Seus Pontos</h3>
                <div className="text-4xl font-black text-foreground mb-2 flex items-center justify-center gap-2">
                  {profile.pontos.toLocaleString('pt-BR')} <Star size={24} className="text-yellow-500 fill-yellow-500" />
                </div>
                <p className="text-xs text-white/50">Você está no <strong className="text-gold">Nível {profile.nivel}</strong></p>

                <div className="w-full bg-black/50 h-2 rounded-full overflow-hidden mt-4 mb-2">
                  <div className="bg-gold h-full" style={{ width: '75%' }} />
                </div>
                <p className="text-[10px] text-white/40 text-right">Faltam 550 pts para o Nível Diamante</p>
              </div>
            </div>

            {/* Streak / Ofensiva */}
            <div className="bg-white/5 border border-white/10 rounded-xl p-6 flex items-center justify-between">
              <div>
                <h3 className="text-foreground font-bold mb-1">Ofensiva Atual</h3>
                <p className="text-xs text-white/50">Dias seguidos estudando</p>
              </div>
              <div className="flex items-center gap-1 text-2xl font-black text-orange-500">
                <Flame size={28} className="fill-orange-500" /> {profile.streak}
              </div>
            </div>

            {/* Medalhas */}
            <div className="bg-white/5 border border-white/10 rounded-xl p-6">
              <h3 className="text-foreground font-bold mb-4">Suas Medalhas</h3>
              <div className="grid grid-cols-3 gap-3 text-center">
                {profile.medalhas.map((medalha, idx) => (
                  <div
                    key={idx}
                    className={`flex flex-col items-center gap-2 ${medalha.cor === 'gray' ? 'opacity-30 grayscale' : 'opacity-100'}`}
                  >
                    <div className={`w-12 h-12 rounded-full bg-${medalha.cor}-500/20 flex items-center justify-center border border-${medalha.cor}-500/50`}>
                      <Award size={24} className={`text-${medalha.cor}-500`} />
                    </div>
                    <span className="text-[10px] text-white/80">{medalha.nome}</span>
                  </div>
                ))}
                {/* Medalha bloqueada */}
                <div className="flex flex-col items-center gap-2 opacity-30 grayscale">
                  <div className="w-12 h-12 rounded-full bg-white/10 flex items-center justify-center border border-white/20">
                    <Award size={24} className="text-foreground" />
                  </div>
                  <span className="text-[10px] text-white/80">Mestre</span>
                </div>
              </div>
            </div>

          </div>
        </div>

      </div>
    </div>
  );
}
