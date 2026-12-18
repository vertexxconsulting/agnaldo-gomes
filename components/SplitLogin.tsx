'use client';

import { useState, useEffect, useRef } from 'react';
import { motion, type Transition } from 'framer-motion';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import Image from 'next/image';
import { Eye, EyeOff, LogIn, ArrowLeft } from 'lucide-react';
import { Button } from '@/components/Button';
import { supabase } from '@/lib/supabase';
import { getUserRole, getTrustedRole, getLowPrivilegeRole, fromDbRole, normalizeRole, resolvePostLoginDest, mustChangePassword, AREA_LABELS, ROLES, type Role } from '@/lib/auth';

/**
 * Papel para a trava de login dedicado, sem confiar em user_metadata
 * privilegiado (forjável): app_metadata → profiles (próprio profile) →
 * baixo privilégio (STUDENT/CUSTOMER). Null = desconhecido aqui (ex.: RLS
 * não deixou ler o profile): NÃO negar nem encerrar a sessão por isso —
 * quem decide é o proxy no servidor, que lê profiles via service role e
 * faz o self-healing de app_metadata. Assim a equipe atual não fica
 * trancada fora e aluno forjando ADMIN cai no gate do servidor.
 */
async function resolveLoginRole(user: any): Promise<Role | null> {
  if (!user) return null;
  const trusted = getTrustedRole(user);
  if (trusted) return trusted;
  try {
    const { data: profile } = await supabase
      .from('profiles')
      .select('role, permissions')
      .eq('id', user.id)
      .maybeSingle();
    const profileRole = profile?.role
      ? normalizeRole(fromDbRole(profile.role, profile.permissions))
      : null;
    if (profileRole) return profileRole;
  } catch {
    // segue para baixo privilégio / decisão do proxy
  }
  return getLowPrivilegeRole(user);
}

/**
 * Variants inspirados no Clerk SignIn de https://examples.motion.dev/react/clerk-sign-in
 * Título: blur 10px → 0px (TEXT_VARIANTS)
 * Form: container com stagger de entrada
 * Transição spring: { type: "spring", bounce: 0.3, visualDuration: 0.4 }
 */
const TEXT_VARIANTS = {
  initial: { opacity: 0, filter: 'blur(10px)', y: -10 },
  animate: { opacity: 1, filter: 'blur(0px)', y: 0 },
  exit: { opacity: 0, filter: 'blur(10px)', y: 10 },
};

const ITEM_VARIANTS = {
  initial: { opacity: 0, y: 12 },
  animate: { opacity: 1, y: 0 },
};

const SPRING: Transition = { type: 'spring', bounce: 0.3, visualDuration: 0.4 };

interface SplitLoginProps {
  logoSrc: string;
  sideBg: 'light' | 'dark';
  title: string;
  subtitle?: string;
  redirectTo: string;
  formTitle?: string;
  formSubtitle?: string;
  cta?: string;
  registerHref?: string;
  registerLabel?: string;
  hint?: string;
  backHref?: string;
  backLabel?: string;
  titleClassName?: string;
  sideBgImage?: string;
  /** Papel exigido para entrar nesta área. Se o usuário não tiver esse papel, o acesso é negado. */
  requiredRole?: Role;
  /** Lista de papéis permitidos para entrar nesta área (alternativa a requiredRole). */
  allowedRoles?: Role[];
  /** Centraliza o card de login na tela, oculta a coluna da hero e aplica glassmorphism translúcido */
  centeredCard?: boolean;
}

/**
 * Tela de login dividida: painel de marca (logo) à esquerda + formulário animado à direita.
 * Realiza autenticação no Supabase via supabase.auth.signInWithPassword
 */
export function SplitLogin({
  logoSrc,
  sideBg,
  title,
  subtitle,
  redirectTo,
  formTitle = 'Acesse sua conta',
  formSubtitle,
  cta = 'Entrar',
  registerHref,
  registerLabel = 'Criar conta',
  hint,
  backHref = '/',
  backLabel = 'Voltar ao site',
  titleClassName,
  sideBgImage,
  requiredRole,
  allowedRoles,
  centeredCard = false,
}: SplitLoginProps) {
  const router = useRouter();
  const [formData, setFormData] = useState({ identifier: '', password: '' });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  // Enquanto verifica se já existe sessão, mostra "Conectando..." em vez do
  // formulário — abrir o appweb já logado não pode piscar a tela de login.
  const [checkingSession, setCheckingSession] = useState(Boolean(requiredRole || allowedRoles));
  // Se a pessoa já submeteu o formulário (troca de conta no mesmo navegador),
  // a verificação da sessão anterior não pode redirecionar por cima do login novo.
  const submittedRef = useRef(false);

  // Se já houver sessão: redireciona para a área se o papel for o correto,
  // ou encerra a sessão se for de outra área (evita acesso cruzado).
  useEffect(() => {
    if (!requiredRole && !allowedRoles) {
      setCheckingSession(false);
      return;
    }
    let cancelled = false;
    // Rede lenta não pode prender o usuário no "Conectando...": libera o
    // formulário após 6s (se a sessão existir, o redirect ainda acontece).
    const timer = setTimeout(() => {
      if (!cancelled) setCheckingSession(false);
    }, 6000);
    supabase.auth.getUser()
      .then(async ({ data }: { data: { user: any } }) => {
        if (cancelled || submittedRef.current) return;
        const role = await resolveLoginRole(data.user);
        if (cancelled || submittedRef.current) return;
        // Papel desconhecido no client: deixa o proxy decidir (não signOut).
        const roleAllowed = !data.user
          ? false
          : role === null
            ? true
            : requiredRole
              ? (role === requiredRole || role === ROLES.ADMIN)
              : (allowedRoles
                  ? (allowedRoles.includes(role as Role) || role === ROLES.ADMIN)
                  : false);
        if (roleAllowed && data.user) {
          // Mantém o "Conectando..." até a área abrir (sem flash do login).
          // Com senha padrão ativa, o destino é definir a própria senha.
          const dest = resolvePostLoginDest(role, redirectTo);
          router.replace(mustChangePassword(data.user) ? `/trocar-senha?next=${encodeURIComponent(dest)}` : dest);
        } else {
          if (role) supabase.auth.signOut();
          clearTimeout(timer);
          setCheckingSession(false);
        }
      })
      .catch(() => {
        if (cancelled) return;
        clearTimeout(timer);
        setCheckingSession(false);
      });
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [requiredRole, allowedRoles, redirectTo, router]);

  const senhaMensagens = {
    obrigatoria: 'A senha é obrigatória.',
    minimo: 'A senha deve ter pelo menos 6 caracteres.',
  };

  const validateForm = (): Record<string, string> => {
    const newErrors: Record<string, string> = {};
    if (!formData.identifier.trim()) {
      newErrors.identifier = 'Informe seu e-mail ou nickname.';
    }
    if (!formData.password) {
      newErrors.password = senhaMensagens.obrigatoria;
    } else if (formData.password.length < 6) {
      newErrors.password = senhaMensagens.minimo;
    }
    return newErrors;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    submittedRef.current = true;
    const newErrors = validateForm();
    setErrors(newErrors);
    if (Object.keys(newErrors).length > 0) return;

    setIsSubmitting(true);

    const identifier = formData.identifier.trim();
    // Usuário autenticado + dicas do servidor (login por nickname devolve
    // papel/must_change_password da própria conta; e-mail nunca volta).
    let authUser: any = null;
    let roleHint: Role | null = null;
    let mustChangeHint: boolean | null = null;

    if (!identifier.includes('@')) {
      // Nickname: resolução e signIn acontecem no servidor
      // (/api/auth/login-nickname grava os cookies de sessão). Antes o
      // front recebia o e-mail da conta via resolve-identifier, o que
      // permitia enumerar e-mails/nomes por nickname sem autenticação.
      try {
        const res = await fetch('/api/auth/login-nickname', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ identifier, password: formData.password }),
        });
        const resData = await res.json().catch(() => ({}));
        if (!res.ok || !resData.success) {
          setIsSubmitting(false);
          setErrors({ form: resData.error || 'E-mail, nickname ou senha incorretos.' });
          return;
        }
        roleHint = (resData.role as Role | null) ?? null;
        mustChangeHint = typeof resData.must_change_password === 'boolean'
          ? resData.must_change_password
          : null;
        // Sessão veio em cookie: busca o usuário para o pós-login
        // (papel, troca obrigatória de senha, sessão única).
        const { data: userData } = await supabase.auth.getUser();
        authUser = userData?.user ?? null;
      } catch (err: any) {
        setIsSubmitting(false);
        setErrors({ form: 'Erro ao conectar ao servidor para validar o nickname.' });
        return;
      }
    } else {
      const { data, error } = await supabase.auth.signInWithPassword({
        email: identifier,
        password: formData.password,
      });
      if (error || !data.user) {
        setIsSubmitting(false);
        setErrors({ form: 'E-mail, nickname ou senha incorretos.' });
        return;
      }
      authUser = data.user;
    }

    setIsSubmitting(false);

    // Valida se a conta tem permissão para esta área (login dedicado), com
    // papel confiável/profiles. Desconhecido no client não nega: o proxy
    // decide no servidor (equipe antiga sem app_metadata não fica fora).
    const role = (authUser ? await resolveLoginRole(authUser) : null) ?? roleHint;
    const roleDenied = role === null
      ? false
      : requiredRole
        ? (role !== requiredRole && role !== ROLES.ADMIN)
        : (allowedRoles
            ? (!allowedRoles.includes(role as Role) && role !== ROLES.ADMIN)
            : false);
    if (roleDenied) {
      await supabase.auth.signOut();
      setErrors({
        form: role
          ? `Acesso negado: esta conta pertence a area de ${AREA_LABELS[role]}. Use o login da sua area.`
          : 'Acesso negado: esta conta nao tem permissao para esta area. Contate o administrador.',
      });
      return;
    }

    {
      // Registrar sessão única no Supabase (metadados do usuário) e no localStorage.
      // No login por nickname a sessão veio em cookie do servidor; se o
      // getUser acima não a enxergou ainda, pula o registro e deixa o
      // proxy decidir — o redirecionamento usa as dicas do servidor.
      if (authUser) {
        const sessionId = crypto.randomUUID();
        const { error: updateError } = await supabase.auth.updateUser({
          data: { active_session_id: sessionId }
        });

        if (!updateError) {
          localStorage.setItem('ag_active_session', sessionId);
        }
      }
      // Salvar o papel do usuário no localStorage para que a sidebar carregue sem piscar
      if (role) {
        localStorage.setItem('ag-user-role', role);
      }
      // Destino conforme o papel (secretaria/profissional/loja/academy têm
      // home própria); papel de exibição só escolhe a tela, o proxy barra.
      const finalRedirectTo = resolvePostLoginDest(role ?? getUserRole(authUser), redirectTo);

      // Guarda o identificador digitado (e-mail ou nickname), nunca um
      // e-mail resolvido no servidor.
      localStorage.setItem('ag-sessao', JSON.stringify({ email: identifier, sistema: finalRedirectTo, em: new Date().toISOString() }));
      // Senha padrão: primeiro acesso define a própria senha, depois entra.
      const precisaTrocarSenha = authUser ? mustChangePassword(authUser) : mustChangeHint === true;
      router.push(precisaTrocarSenha ? `/trocar-senha?next=${encodeURIComponent(finalRedirectTo)}` : finalRedirectTo);
    }
  };

  if (checkingSession) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center gap-3 bg-[#0a0a0a]">
        <div className="w-8 h-8 border-2 border-[#b8860b] border-t-transparent rounded-full animate-spin" />
        <p className="text-sm font-semibold text-white/80">Conectando...</p>
        <p className="text-xs text-white/40">Verificando sua sessão</p>
      </div>
    );
  }

  const darkSide = sideBg === 'dark';

  return (
    <motion.div
      className={`min-h-screen relative overflow-hidden flex bg-[#0a0a0a] ${
        centeredCard
          ? 'items-center justify-center p-4 sm:p-6 md:p-10'
          : 'items-stretch'
      }`}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={SPRING}
    >
      {sideBgImage && (
        <>
          <div
            className="absolute inset-0 bg-cover bg-top md:bg-center bg-no-repeat hidden md:block"
            style={{ backgroundImage: `url(${sideBgImage})` }}
          />
          <div
            className={`absolute inset-0 hidden md:block ${
              centeredCard
                ? 'bg-black/50'
                : 'bg-background/60 backdrop-blur-[2px]'
            }`}
          />
        </>
      )}
      {/* Painel esquerdo — marca/logo (oculto quando centralizado para não sobrepor o fundo) */}
      {!centeredCard && (
        <motion.div
          className={`hidden lg:flex w-1/2 flex-col items-center justify-center gap-8 p-12 relative overflow-hidden ${
            !sideBgImage && darkSide
              ? 'bg-gradient-to-br from-card-bg via-background to-gold/10 text-foreground'
              : !sideBgImage
              ? 'bg-white text-gray-900'
              : 'text-foreground bg-transparent' // If full bg image, background is on parent
          }`}
          initial={{ x: -40, opacity: 0 }}
          animate={{ x: 0, opacity: 1 }}
          transition={SPRING}
        >

          {/* Brilho dourado decorativo */}
          <div className="pointer-events-none absolute -top-24 -left-24 h-72 w-72 rounded-full bg-gold/10 blur-3xl" />
          <div className="pointer-events-none absolute -bottom-32 -right-24 h-80 w-80 rounded-full bg-gold/8 blur-3xl" />
          <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-gold/40 to-transparent" />

          <div className="relative p-12 rounded-3xl bg-gradient-to-b from-white/[0.07] to-white/[0.02] border border-gold/25 shadow-[0_20px_60px_-15px_rgba(0,0,0,0.5)]">
            <Image
              src={darkSide ? '/logo-branca.png' : logoSrc}
              alt={title}
              width={darkSide ? 240 : 220}
              height={darkSide ? 240 : 220}
              priority
              className={darkSide ? 'drop-shadow-[0_8px_24px_rgba(212,175,55,0.35)]' : ''}
            />
          </div>
          <div>
            <motion.h1
              className={`text-3xl font-serif font-bold tracking-tight text-center ${titleClassName ?? (darkSide || sideBgImage ? 'text-foreground' : 'text-gray-900')}`}
              variants={TEXT_VARIANTS}
              initial="initial"
              animate="animate"
            >
              {title}
            </motion.h1>
            <motion.div
              className="mx-auto mt-4 mb-5 h-px w-16 bg-gold/50"
              variants={ITEM_VARIANTS}
              initial="initial"
              animate="animate"
            />
            {subtitle && (
              <motion.p
                className={`text-lg max-w-md text-center leading-relaxed ${darkSide || sideBgImage ? 'text-foreground/60' : 'text-foreground/60'}`}
                variants={TEXT_VARIANTS}
                initial="initial"
                animate="animate"
              >
                {subtitle}
              </motion.p>
            )}
          </div>
          <motion.p
            className="mt-6 text-[11px] uppercase tracking-[0.3em] text-gold/70 font-semibold"
            variants={ITEM_VARIANTS}
            initial="initial"
            animate="animate"
          >
            Agnaldo Gomes - Ecossistema Digital
          </motion.p>
        </motion.div>
      )}

      {/* Painel do formulário — centralizado na tela ou coluna direita */}
      <div className={`flex flex-col items-center justify-center relative z-10 ${
        centeredCard
          ? 'w-full max-w-md my-auto'
          : `w-full lg:w-1/2 px-6 py-20 ${sideBgImage ? 'bg-transparent text-foreground' : 'bg-background'}`
      }`}>
        <motion.div
          className={`w-full max-w-md ${
            centeredCard
              ? 'bg-black/60 backdrop-blur-md border border-white/10 p-6 sm:p-12 rounded-[2.5rem] shadow-[0_20px_50px_-15px_rgba(0,0,0,0.5)]'
              : sideBgImage
              ? 'bg-black/60 backdrop-blur-xl border border-white/10 p-6 sm:p-12 rounded-[2rem] shadow-2xl'
              : ''
          }`}
          initial="initial"
          animate="animate"
          variants={{ animate: { transition: { staggerChildren: 0.1 } } }}
        >


          {centeredCard && (
            <div className="flex justify-center mb-6">
              <Image
                src={logoSrc}
                alt={title}
                width={120}
                height={120}
                priority
                className="drop-shadow-lg"
              />
            </div>
          )}

          <motion.h2
            className={`text-2xl font-bold mb-1 ${
              centeredCard ? 'text-center text-white' : sideBgImage ? 'text-white' : 'text-foreground'
            }`}
            variants={TEXT_VARIANTS}
          >
            {formTitle}
          </motion.h2>
          {formSubtitle && (
            <motion.p
              className={`text-sm mb-6 ${
                centeredCard ? 'text-center text-white/70' : sideBgImage ? 'text-white/70' : 'text-foreground/60'
              }`}
              variants={ITEM_VARIANTS}
            >
              {formSubtitle}
            </motion.p>
          )}

          <form onSubmit={handleSubmit} className="mt-6 space-y-5">
            <motion.div variants={ITEM_VARIANTS}>
              <label htmlFor="split-identifier" className={`block text-sm font-medium mb-1.5 ${sideBgImage || centeredCard ? 'text-white/90' : 'text-foreground/80'}`}>
                E-mail ou Nickname
              </label>
              <input
                id="split-identifier"
                type="text"
                name="identifier"
                placeholder="Seu e-mail ou apelido (ex: agnaldo)"
                value={formData.identifier}
                onChange={(e) => setFormData({ ...formData, identifier: e.target.value })}
                className={`w-full px-4 py-3 border rounded-xl text-sm transition-all focus:outline-none focus:ring-2 focus:ring-gold/50 focus:border-gold ${
                  sideBgImage || centeredCard
                    ? 'bg-black/40 border-white/20 text-white placeholder:text-white/40 focus:bg-black/60'
                    : 'bg-[var(--card-bg)] border-gold/20 text-foreground placeholder:text-foreground/40'
                }`}
                aria-label="E-mail ou Nickname"
                aria-invalid={!!errors.identifier}
                autoComplete="username"
              />
              {errors.identifier && <p className="text-[var(--color-danger)] text-xs mt-1.5" role="alert">{errors.identifier}</p>}
            </motion.div>

            <motion.div variants={ITEM_VARIANTS}>
              <div className="flex items-center justify-between mb-1.5">
                <label htmlFor="split-password" className={`block text-sm font-medium ${sideBgImage || centeredCard ? 'text-white/90' : 'text-foreground/80'}`}>
                  Senha
                </label>
                <Link href="/esqueci-senha" className="text-xs text-gold hover:text-gold-dim transition-colors">
                  Esqueceu a senha?
                </Link>
              </div>
              <div className="relative">
                <input
                  id="split-password"
                  type={showPassword ? 'text' : 'password'}
                  name="password"
                  placeholder="Sua senha"
                  value={formData.password}
                  onChange={(e) => setFormData({ ...formData, password: e.target.value })}
                  className={`w-full px-4 py-3 border rounded-xl text-sm transition-all focus:outline-none focus:ring-2 focus:ring-gold/50 focus:border-gold pr-12 ${
                    sideBgImage || centeredCard
                      ? 'bg-black/40 border-white/20 text-white placeholder:text-white/40 focus:bg-black/60'
                      : 'bg-[var(--card-bg)] border-gold/20 text-foreground placeholder:text-foreground/40'
                  }`}
                  aria-label="Senha"
                  aria-invalid={!!errors.password}
                  autoComplete="current-password"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className={`absolute right-3 top-1/2 -translate-y-1/2 p-1 rounded-md transition-colors ${
                    sideBgImage || centeredCard ? 'text-white/40 hover:text-white hover:bg-white/10' : 'text-foreground/40 hover:text-foreground hover:bg-foreground/5'
                  }`}
                  aria-label={showPassword ? 'Ocultar senha' : 'Mostrar senha'}
                >
                  {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                </button>
              </div>
              {errors.password && <p className="text-[var(--color-danger)] text-xs mt-1.5" role="alert">{errors.password}</p>}
            </motion.div>

            {/* Exibicao de Erro Geral */}
            {errors.form && (
              <motion.div variants={ITEM_VARIANTS} className="p-3 mb-6 bg-red-50 border border-red-200 text-red-600 rounded-lg text-sm text-center font-medium">
                {errors.form}
              </motion.div>
            )}

            <motion.div variants={ITEM_VARIANTS}>
              <Button type="submit" variant="primary" size="lg" className="w-full mt-2" disabled={isSubmitting}>
                {isSubmitting ? (
                  <span className="flex items-center gap-2">
                    <span className="w-4 h-4 border-2 border-background border-t-transparent rounded-full animate-spin" />
                    Entrando...
                  </span>
                ) : (
                  <span className="flex items-center gap-2">
                    <LogIn size={18} /> {cta}
                  </span>
                )}
              </Button>
            </motion.div>

            {registerHref && (
              <motion.p className={`text-center text-sm pt-1 ${sideBgImage || centeredCard ? 'text-white/60' : 'text-foreground/60'}`} variants={ITEM_VARIANTS}>
                Nao tem conta?{' '}
                <Link href={registerHref} className="text-gold hover:text-gold-dim font-medium transition-colors">
                  {registerLabel}
                </Link>
              </motion.p>
            )}

            <motion.div variants={ITEM_VARIANTS} className="text-center mt-6">
              <Link
                href={backHref}
                className={`inline-flex items-center gap-2 text-sm transition-colors hover:underline ${
                  sideBgImage || centeredCard ? 'text-white/60 hover:text-white' : 'text-foreground/50 hover:text-foreground'
                }`}
              >
                <ArrowLeft size={16} /> {backLabel}
              </Link>
            </motion.div>

            {hint && (
              <motion.p className="text-center text-xs text-foreground/40 pt-2 leading-relaxed" variants={ITEM_VARIANTS}>
                {hint}
              </motion.p>
            )}
          </form>
        </motion.div>
      </div>
    </motion.div>
  );
}
