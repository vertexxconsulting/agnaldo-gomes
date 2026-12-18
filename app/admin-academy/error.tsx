'use client';

import { useEffect } from 'react';
import Link from 'next/link';

/**
 * Fronteira de erro da área — captura falhas de renderização sem derrubar
 * o restante do app. Não expõe detalhes internos: só mensagem amigável e,
 * quando o Next fornece, o código de referência (digest) para suporte.
 */
export default function ErrorPage({
  error,
  retry,
}: {
  error: unknown;
  retry: () => void;
}) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  const digest =
    error instanceof Error && 'digest' in error
      ? String((error as Error & { digest?: string }).digest ?? '')
      : '';

  return (
    <div className="flex items-center justify-center min-h-[50vh] px-4 py-10">
      <div className="w-full max-w-md rounded-3xl border border-gold/20 bg-card-bg/90 p-8 text-center shadow-xl backdrop-blur-xl">
        <div className="mx-auto mb-5 flex h-16 w-16 items-center justify-center rounded-full bg-gold/10">
          <svg className="h-8 w-8 text-gold" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v4m0 4h.01M10.3 3.9L1.8 18a2 2 0 001.7 3h17a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z" />
          </svg>
        </div>
        <h1 className="font-serif text-2xl font-bold text-foreground">Algo deu errado</h1>
        <p className="mt-3 text-base leading-relaxed text-foreground/60">
          Não foi possível carregar esta tela agora. Tente novamente em instantes;
          se o problema continuar, volte para o painel da Academy.
        </p>
        {digest ? (
          <p className="mt-3 text-xs text-foreground/40">Código de referência: {digest}</p>
        ) : null}
        <div className="mt-7 flex flex-col items-center justify-center gap-3 sm:flex-row">
          <button
            type="button"
            onClick={() => retry()}
            className="inline-flex items-center gap-2 rounded-xl bg-gold px-6 py-3 font-semibold text-foreground transition-colors hover:bg-gold-dim focus:outline-none focus:ring-2 focus:ring-gold"
          >
            Tentar de novo
          </button>
          <Link
            href="/admin-academy"
            className="inline-flex items-center gap-2 rounded-xl border border-gold/30 px-6 py-3 font-semibold text-gold transition-colors hover:bg-gold/5 focus:outline-none focus:ring-2 focus:ring-gold"
          >
            Voltar
          </Link>
        </div>
      </div>
    </div>
  );
}
