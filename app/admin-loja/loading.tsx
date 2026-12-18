import { LoadingDots } from '@/components/LoadingDots';

/**
 * Carregamento da área: skeleton simples no visual do app (dourado + neutros),
 * exibido enquanto o Next busca/renderiza a rota.
 */
export default function Loading() {
  return (
    <div className="mx-auto w-full max-w-5xl px-4 py-10" aria-busy="true">
      <span className="sr-only">Carregando...</span>
      <div className="animate-pulse space-y-4" aria-hidden="true">
        <div className="h-8 w-56 rounded-lg bg-foreground/10" />
        <div className="h-4 w-80 max-w-full rounded bg-foreground/10" />
        <div className="grid gap-4 pt-4 sm:grid-cols-2 lg:grid-cols-3">
          <div className="h-36 rounded-2xl border border-gold/10 bg-foreground/5" />
          <div className="h-36 rounded-2xl border border-gold/10 bg-foreground/5" />
          <div className="h-36 rounded-2xl border border-gold/10 bg-foreground/5" />
        </div>
        <div className="h-48 rounded-2xl border border-gold/10 bg-foreground/5" />
      </div>
      <div className="mt-8 flex flex-col items-center gap-3">
        <LoadingDots color="bg-gold" />
        <span className="animate-pulse text-sm text-foreground/50">Carregando...</span>
      </div>
    </div>
  );
}
