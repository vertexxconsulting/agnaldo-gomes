'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

/**
 * Rota antiga de recuperação. O fluxo atual é /atualizar-senha (link do
 * "Esqueci minha senha"); aqui só repassa, preservando query e hash do
 * link que a pessoa recebeu.
 */
export default function ResetPasswordPage() {
  const router = useRouter();

  useEffect(() => {
    router.replace(`/atualizar-senha${window.location.search}${window.location.hash}`);
  }, [router]);

  return (
    <div className="min-h-screen flex items-center justify-center bg-[#0A0A0A]">
      <p className="text-sm text-white/60">Redirecionando para criar a nova senha...</p>
    </div>
  );
}
