'use client';

import { useEffect } from 'react';

/**
 * Erro global: só aparece se o próprio layout raiz falhar, por isso define
 * html/body próprios e usa estilos inline (sem depender do globals.css).
 * Não expõe detalhes internos — só mensagem amigável e o código de
 * referência (digest), quando o Next o fornece.
 */
export default function GlobalError({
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
    <html lang="pt-BR">
      <body
        style={{
          margin: 0,
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: '#faf8f3',
          color: '#1d1b18',
          fontFamily: 'Arial, Helvetica, sans-serif',
          padding: '1rem',
          boxSizing: 'border-box',
        }}
      >
        <title>Algo deu errado · Agnaldo Gomes</title>
        <div
          style={{
            maxWidth: '28rem',
            width: '100%',
            textAlign: 'center',
            backgroundColor: '#ffffff',
            border: '1px solid rgba(197, 160, 89, 0.35)',
            borderRadius: '1.5rem',
            padding: '2rem',
            boxShadow: '0 20px 40px rgba(0, 0, 0, 0.08)',
          }}
        >
          <h1 style={{ fontSize: '1.5rem', margin: '0 0 0.75rem' }}>Algo deu errado</h1>
          <p style={{ color: 'rgba(29, 27, 24, 0.65)', lineHeight: 1.6, margin: 0 }}>
            Não foi possível carregar o site agora. Tente novamente em instantes.
          </p>
          {digest ? (
            <p style={{ color: 'rgba(29, 27, 24, 0.45)', fontSize: '0.75rem', marginTop: '0.75rem' }}>
              Código de referência: {digest}
            </p>
          ) : null}
          <button
            type="button"
            onClick={() => retry()}
            style={{
              marginTop: '1.75rem',
              backgroundColor: '#C5A059',
              color: '#1d1b18',
              border: 'none',
              borderRadius: '0.75rem',
              padding: '0.75rem 1.5rem',
              fontWeight: 600,
              fontSize: '1rem',
              cursor: 'pointer',
            }}
          >
            Tentar de novo
          </button>
        </div>
      </body>
    </html>
  );
}
