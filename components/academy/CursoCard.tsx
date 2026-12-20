'use client';

import { Check, ShoppingCart, Lock, PlayCircle, Clock, MonitorPlay, MapPin, Eye } from 'lucide-react';
import { montarLinkHotmart } from '@/lib/academy-curso-publico';
import Link from 'next/link';
import Image from 'next/image';

export type CursoCardProps = {
  id: string;
  title: string;
  description: string;
  thumbnail_url: string | null;
  price?: number | string;
  original_price?: number | string;
  current_price?: number | string;
  stripe_payment_link?: string;
  hotmart_link?: string;
  isVip?: boolean;
  /** Selo de modalidade na vitrine ("Online" / "Presencial"). Opcional: telas do aluno não passam. */
  modalidade?: 'online' | 'presencial';
  /** Página pública do curso (online): capa/título clicáveis e botão "Ver curso". */
  hrefDetalhe?: string;
  schedules?: any;
  status?: string;
  is_published?: boolean;
};

interface CardProps {
  curso: CursoCardProps;
  isEnrolled?: boolean;
  isPurchasable?: boolean;
  onVipSelect?: (curso: CursoCardProps) => void;
}

const formatPrice = (val?: number | string) => {
  if (typeof val === 'number') {
    return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(val);
  }
  if (typeof val === 'string' && val) return val;
  return '—';
};

export function CursoCard({ curso, isEnrolled = false, isPurchasable = false, onVipSelect }: CardProps) {
  // O curso só é considerado publicado/pronto se o status for explicitamente PUBLISHED ou is_published for true (e não DRAFT)
  const isPublished = curso.status
    ? curso.status === 'PUBLISHED'
    : (curso.is_published ?? (curso.status !== 'DRAFT'));

  const displayPrice = curso.current_price ?? curso.price;
  const numPrice = typeof displayPrice === 'number'
    ? displayPrice
    : (typeof displayPrice === 'string' ? parseFloat(displayPrice.replace(/[^\d.,]/g, '').replace(',', '.')) : 0);

  // Se o curso NÃO foi publicado / não está pronto:
  // NUNCA está liberado (não pode acessar nem ver liberado), NUNCA mostra preço e NUNCA mostra botão de compra.
  // Fica estritamente como "Em breve" com cadeado.
  const hasAccess = isPublished && isEnrolled;
  const canBuy =
    isPublished &&
    !isEnrolled &&
    isPurchasable &&
    (numPrice > 0 || Boolean(curso.hotmart_link) || Boolean(curso.stripe_payment_link));
  // Vitrine pública: card online leva à página do curso (a compra é lá);
  // presencial abre o modal de agendamento. Sem essas props (telas do
  // aluno), o comportamento antigo permanece.
  const temDetalhe = Boolean(curso.hrefDetalhe) && !hasAccess;
  // Decisão do Anderson (2026-12-20): curso online sem link de compra
  // (Hotmart/Stripe) fica "Em breve" — sem botão de WhatsApp e sem
  // checkout interno. A página do curso continua acessível pelo card.
  const emBreveOnline = temDetalhe && !montarLinkHotmart(curso.hotmart_link, curso.id) && !curso.stripe_payment_link;
  const clicavelPresencial = curso.modalidade === 'presencial' && Boolean(onVipSelect) && !hasAccess;
  const shouldShowPrice = canBuy && numPrice > 0 && !(Boolean(curso.hrefDetalhe) && !montarLinkHotmart(curso.hotmart_link, curso.id) && !curso.stripe_payment_link);

  const hasDiscount =
    shouldShowPrice &&
    curso.original_price &&
    typeof curso.original_price === 'number' &&
    typeof displayPrice === 'number' &&
    curso.original_price > displayPrice;

  const handleBuyClick = () => {
    if (curso.isVip && onVipSelect) {
      onVipSelect(curso);
      return;
    }

    const linkHotmart = montarLinkHotmart(curso.hotmart_link, curso.id);
    if (linkHotmart) {
      window.location.href = linkHotmart;
      return;
    }

    if (curso.stripe_payment_link) {
      window.location.href = curso.stripe_payment_link;
    } else if (curso.hrefDetalhe) {
      // Sem link de compra cadastrado: página do curso oferece contato
      // no WhatsApp — nunca o checkout interno (tela de erro).
      window.location.href = curso.hrefDetalhe;
    } else {
      window.location.href = `/academy/checkout/${curso.id}`;
    }
  };

  return (
    <div className="group relative flex flex-col rounded-2xl bg-[var(--color-card)] text-foreground shadow-md border border-[var(--border-subtle)] transition-all duration-300 hover:-translate-y-1 hover:shadow-2xl hover:border-gold/50 overflow-hidden">
      {/* Thumbnail */}
      <div
        className={`aspect-video relative overflow-hidden rounded-t-2xl bg-foreground/5 ${temDetalhe || clicavelPresencial ? 'cursor-pointer' : ''}`}
        onClick={clicavelPresencial ? () => onVipSelect?.(curso) : undefined}
      >
        {temDetalhe && (
          <Link href={curso.hrefDetalhe!} aria-label={`Ver curso ${curso.title}`} className="absolute inset-0 z-10" />
        )}
        {curso.modalidade && (
          <span className="absolute top-3 left-3 z-20 inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-black/70 text-white text-[11px] font-bold backdrop-blur-sm">
            {curso.modalidade === 'online' ? <MonitorPlay size={12} className="text-gold" /> : <MapPin size={12} className="text-gold" />}
            {curso.modalidade === 'online' ? 'Online' : 'Presencial'}
          </span>
        )}
        {curso.thumbnail_url ? (
          <Image
            src={curso.thumbnail_url}
            alt={curso.title}
            fill
            sizes="(max-width: 768px) 100vw, (max-width: 1200px) 50vw"
            className="object-cover transition-transform duration-500 group-hover:scale-105"
            placeholder="blur"
            blurDataURL="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 1 1'%3E%3C/svg%3E"
          />
        ) : (
          <div className="w-full h-full flex items-center justify-center text-sm text-foreground/40">
            Sem capa
          </div>
        )}
        {!hasAccess && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/40 opacity-0 transition-opacity duration-300 group-hover:opacity-100 backdrop-blur-[2px]">
            <span className="px-3 py-1.5 rounded-full bg-gold text-black text-xs font-bold shadow-lg flex items-center gap-1">
              {temDetalhe ? <><Eye size={12} /> Ver curso</> : canBuy ? <><Lock size={12} /> Matricular-se</> : 'Em Breve'}
            </span>
          </div>
        )}
      </div>

      {/* Content */}
      <div className="p-4 sm:p-5 flex flex-col flex-1">
        <h2
          className="text-base sm:text-lg font-bold text-foreground group-hover:text-gold transition-colors line-clamp-1 mb-1.5"
          title={curso.title}
        >
          {temDetalhe ? (
            <Link href={curso.hrefDetalhe!}>{curso.title}</Link>
          ) : clicavelPresencial ? (
            <button type="button" className="text-left" onClick={() => onVipSelect?.(curso)}>{curso.title}</button>
          ) : (
            curso.title
          )}
        </h2>
        
        <p className="text-xs sm:text-sm text-foreground/70 line-clamp-2 mb-3 flex-1 leading-relaxed">
          {curso.description || 'Aprenda técnicas exclusivas com o mestre Agnaldo Gomes.'}
        </p>

        {/* Preço (só exibe se publicado e com valor maior que 0) */}
        {shouldShowPrice && (
          <div className="flex items-baseline gap-2 mb-3">
            {hasDiscount && (
              <span className="text-xs text-foreground/40 line-through">
                {formatPrice(curso.original_price)}
              </span>
            )}
            <span className="text-base sm:text-lg font-extrabold font-serif text-gold">
              {formatPrice(displayPrice)}
            </span>
          </div>
        )}

        {/* Status badge com alto contraste e legibilidade */}
        <div className="flex items-center gap-2 mb-4 text-xs">
          {hasAccess ? (
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-500/10 text-emerald-800 dark:text-black italic font-semibold border border-emerald-500/25">
              <Check className="w-3.5 h-3.5 shrink-0" />
              <span>Acesso liberado</span>
            </span>
          ) : canBuy && !emBreveOnline ? (
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-gold/15 text-gold font-bold border border-gold/30">
              <Lock className="w-3.5 h-3.5 shrink-0" />
              <span>Disponível para matrícula</span>
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-foreground/5 text-foreground/60 font-medium border border-[var(--border-subtle)]">
              <Clock className="w-3.5 h-3.5 shrink-0" />
              <span>Em breve</span>
            </span>
          )}
        </div>
      </div>

      {/* Action button — bottom-aligned */}
      <div className="p-4 sm:p-5 pt-0">
        {hasAccess ? (
          <Link
            href={`/aluno/cursos/${curso.id}`}
            className="flex w-full py-2.5 rounded-xl bg-gold hover:bg-gold-dim text-black font-bold text-sm shadow-md items-center justify-center gap-2 transition-all duration-300"
          >
            <PlayCircle size={16} />
            <span>Acessar curso</span>
          </Link>
        ) : emBreveOnline ? (
          <button
            type="button"
            disabled
            className="flex w-full py-2.5 rounded-xl bg-foreground/5 text-foreground/40 font-semibold text-xs border border-[var(--border-subtle)] items-center justify-center gap-1.5 cursor-not-allowed"
          >
            <Clock size={14} />
            <span>Em breve</span>
          </button>
        ) : temDetalhe ? (
          <Link
            href={curso.hrefDetalhe!}
            className="flex w-full py-2.5 rounded-xl bg-gold hover:bg-gold-dim text-black font-bold text-sm shadow-md items-center justify-center gap-2 transition-all duration-300"
          >
            <Eye size={16} />
            <span>Ver curso</span>
          </Link>
        ) : canBuy ? (
          <button
            type="button"
            onClick={handleBuyClick}
            className="flex w-full py-2.5 rounded-xl bg-gold hover:bg-gold-dim text-black font-bold text-sm shadow-md items-center justify-center gap-2 transition-all duration-300"
          >
            <ShoppingCart size={16} />
            <span>Matricular-se agora</span>
          </button>
        ) : (
          <button
            type="button"
            disabled
            className="flex w-full py-2.5 rounded-xl bg-foreground/5 text-foreground/40 font-semibold text-xs border border-[var(--border-subtle)] items-center justify-center gap-1.5 cursor-not-allowed"
          >
            <Lock size={14} />
            <span>Em breve</span>
          </button>
        )}
      </div>
    </div>
  );
}
