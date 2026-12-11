'use client';

import { useEffect } from 'react';
import { supabase } from '@/lib/supabase';

/**
 * Logout direto por URL: encerra a sessão e volta para o login.
 * Rota pública no proxy (fora do guard) para nunca ficar presa em loop.
 */
export default function LogoutPage() {
  useEffect(() => {
    (async () => {
      try {
        await supabase.auth.signOut();
      } catch (err) {
        console.error('Erro ao fazer logout:', err);
      }
      localStorage.removeItem('ag-sessao');
      localStorage.removeItem('ag-user-role');
      localStorage.removeItem('ag_active_session');
      window.location.href = '/login';
    })();
  }, []);

  return (
    <div className="min-h-screen flex items-center justify-center bg-[#0a0a0a] text-white/70 text-sm">
      Saindo...
    </div>
  );
}
