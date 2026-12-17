'use client';

import { Suspense, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Eye, EyeOff, KeyRound } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { getRoleHome, getUserRole, mustChangePassword } from '@/lib/auth';
import { Button } from '@/components/Button';
import Image from 'next/image';

/**
 * Primeiro acesso com senha padrão: antes de abrir qualquer área, a pessoa
 * define a própria senha. Só aparece para contas com
 * app_metadata.must_change_password (o proxy e o login mandam para cá).
 */
function TrocarSenhaContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [currentPassword, setCurrentPassword] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [checking, setChecking] = useState(true);

  useEffect(() => {
    supabase.auth.getUser().then(({ data }: { data: { user: any } }) => {
      if (!data.user) {
        router.replace('/login');
        return;
      }
      // Sem senha padrão ativa (ex.: resíduo ao trocar de conta no mesmo
      // navegador), não mostra o formulário: segue para a área da pessoa.
      if (!mustChangePassword(data.user)) {
        const next = searchParams.get('next');
        router.replace(
          next && next.startsWith('/') && !next.startsWith('//')
            ? next
            : getRoleHome(getUserRole(data.user)) || '/admin'
        );
        return;
      }
      setChecking(false);
    }).catch(() => router.replace('/login'));
  }, [router, searchParams]);

  const destino = async () => {
    const next = searchParams.get('next');
    if (next && next.startsWith('/') && !next.startsWith('//')) return next;
    const { data } = await supabase.auth.getUser();
    return getRoleHome(getUserRole(data.user)) || '/admin';
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage('');
    if (password !== confirmPassword) {
      setErrorMessage('As senhas não coincidem.');
      return;
    }
    if (password.length < 8) {
      setErrorMessage('A nova senha deve ter pelo menos 8 caracteres.');
      return;
    }
    if (password === currentPassword) {
      setErrorMessage('A nova senha precisa ser diferente da senha padrão.');
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await fetch('/api/auth/definir-senha', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword, newPassword: password }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorMessage(data.error || 'Não foi possível salvar a nova senha. Tente de novo.');
        return;
      }
      router.replace(await destino());
      router.refresh();
    } catch {
      setErrorMessage('Não foi possível salvar a nova senha. Tente de novo.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const sair = async () => {
    await supabase.auth.signOut();
    router.replace('/login');
  };

  const inputClass =
    'w-full px-4 py-3 bg-black/25 border border-white/15 rounded-xl text-sm text-foreground placeholder:text-white/40 focus:outline-none focus:ring-2 focus:ring-primary/50 focus:border-gold transition-all focus:bg-black/40 pr-12';

  return (
    <div className="min-h-screen relative overflow-hidden flex items-center justify-center p-4 sm:p-6 md:p-10 bg-background">
      <div className="absolute inset-0 bg-cover bg-center bg-no-repeat" style={{ backgroundImage: 'url(/Metodo-AG.webp)' }} />
      <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" />

      <div className="w-full max-w-md relative z-10 bg-black/30 backdrop-blur-xl border border-white/10 p-8 sm:p-12 rounded-[2rem] shadow-2xl">
        <div className="flex justify-center mb-8">
          <div className="rounded-2xl overflow-hidden shadow-2xl border border-white/10 flex items-center justify-center">
            <Image src="/icon-192x192.png" alt="Logo" width={100} height={100} className="object-cover" />
          </div>
        </div>

        <h1 className="text-2xl font-bold text-center text-foreground mb-2">Crie a sua senha</h1>
        <p className="text-sm text-center text-white/70 mb-8">
          Você entrou com a senha padrão. Para a sua segurança, defina agora uma senha só sua —
          é com ela que você vai entrar da próxima vez.
        </p>

        {checking ? (
          <p className="text-center text-sm text-white/60">Verificando sua sessão...</p>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-5">
            <div className="relative">
              <label className="block text-sm font-medium mb-1.5 text-white/90">Senha padrão (a que você recebeu)</label>
              <input
                type={showPassword ? 'text' : 'password'}
                required
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                placeholder="********"
                autoComplete="current-password"
                className={inputClass}
              />
            </div>
            <div className="relative">
              <label className="block text-sm font-medium mb-1.5 text-white/90">Nova senha (mínimo 8 caracteres)</label>
              <input
                type={showPassword ? 'text' : 'password'}
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="********"
                autoComplete="new-password"
                className={inputClass}
              />
              <button
                type="button"
                onClick={() => setShowPassword(!showPassword)}
                className="absolute right-3 top-10 text-white/40 hover:text-foreground"
                aria-label={showPassword ? 'Ocultar senhas' : 'Mostrar senhas'}
              >
                {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
              </button>
            </div>
            <div className="relative">
              <label className="block text-sm font-medium mb-1.5 text-white/90">Confirmar nova senha</label>
              <input
                type={showPassword ? 'text' : 'password'}
                required
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="********"
                autoComplete="new-password"
                className={inputClass}
              />
            </div>

            {errorMessage && (
              <div className="p-3 bg-red-500/10 border border-red-500/50 text-red-200 rounded-lg text-sm text-center font-medium">
                {errorMessage}
              </div>
            )}

            <Button type="submit" variant="primary" size="lg" className="w-full mt-4" disabled={isSubmitting}>
              {isSubmitting ? 'Salvando...' : (
                <span className="flex items-center justify-center gap-2">
                  <KeyRound size={18} /> Salvar minha senha e entrar
                </span>
              )}
            </Button>
            <div className="text-center">
              <button type="button" onClick={sair} className="text-sm text-white/60 hover:text-foreground hover:underline">
                Sair e trocar depois
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

export default function TrocarSenhaPage() {
  return (
    <Suspense fallback={null}>
      <TrocarSenhaContent />
    </Suspense>
  );
}
