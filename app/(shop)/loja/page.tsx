'use client';

import { useState, useEffect, useRef, useMemo } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { ShoppingBag, ArrowRight, Star, Truck, ShieldCheck, Search, Sparkles, Flame, ExternalLink, Gift } from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import { useCartStore } from '@/store/cartStore';

import { supabase } from '@/lib/supabase';
import { type ShopProduct } from '@/lib/shop-mock';
import { mapDbProductToShopProduct, hasRealRating } from '@/lib/shop-utils';
import { FIDELIDADE_PADRAO, type FidelidadeConfig } from '@/lib/fidelidade';
import { ShopProductImage } from '@/components/shop/ShopProductImage';

const heroSlides = [
  { type: 'video', src: '/opt/hero-loop.mp4' },
  { type: 'image', src: '/opt/loja1.png' },
  { type: 'image', src: '/opt/loja2.jpeg' },
  { type: 'image', src: '/opt/loja3.jpeg' },
  { type: 'image', src: '/opt/loja4.jpeg' },
  { type: 'image', src: '/opt/loja5.jpeg' },
  { type: 'image', src: '/opt/loja6.jpeg' },
  { type: 'image', src: '/opt/loja7.jpeg' },
  { type: 'image', src: '/opt/loja8.jpeg' },
  { type: 'image', src: '/opt/loja9.jpeg' },
  { type: 'image', src: '/opt/loja10.jpeg' },
  { type: 'image', src: '/opt/loja11.jpeg' },
  { type: 'image', src: '/opt/loja12.jpeg' },
];

function toProduct(p: any): ShopProduct {
  return mapDbProductToShopProduct(p);
}

export default function LojaHome() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [currentSlide, setCurrentSlide] = useState(0);
  const [products, setProducts] = useState<ShopProduct[]>([]);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  // Slides do hero cuja mídia falhou: vídeo vira imagem, imagem é pulada.
  const [failedSlides, setFailedSlides] = useState<Set<number>>(new Set());
  const [fidelidade, setFidelidade] = useState<FidelidadeConfig | null>(null);

  const addItem = useCartStore(state => state.addItem);

  useEffect(() => {
    async function fetchProducts() {
      try {
        const { data, error } = await supabase.from('products').select('*, salon_inventory(id, name, stock_qty, image_url)').eq('active', true);
        if (error) {
          console.error('Supabase error:', error.message);
          setFetchError(error.message);
          setProducts([]);
        } else if (data) {
          const list = data.map(toProduct).filter((p: ShopProduct) => p.type === 'AFFILIATE_ML' || (p.stock_quantity ?? 0) > 0);
          setProducts(list);
        } else {
          setProducts([]);
        }
      } catch {
        setProducts([]);
      }
      setLoading(false);
    }
    fetchProducts();
  }, []);

  useEffect(() => {
    fetch('/api/admin/loja/settings')
      .then(res => res.json())
      .then(data => {
        if (data && !data.error) {
          setFidelidade({
            ativa: data.fidelidade_ativa ?? FIDELIDADE_PADRAO.ativa,
            pontosPorReal: Number(data.fidelidade_pontos_por_real) > 0 ? Number(data.fidelidade_pontos_por_real) : FIDELIDADE_PADRAO.pontosPorReal,
            resgatePontos: Number(data.fidelidade_resgate_pontos) > 0 ? Number(data.fidelidade_resgate_pontos) : FIDELIDADE_PADRAO.resgatePontos,
            resgateValor: Number(data.fidelidade_resgate_valor) > 0 ? Number(data.fidelidade_resgate_valor) : FIDELIDADE_PADRAO.resgateValor,
          });
        }
      })
      .catch(() => setFidelidade(null));
  }, []);

  useEffect(() => {
    if (heroSlides[currentSlide].type === 'video' && videoRef.current) {
      videoRef.current.playbackRate = 0.8;
    }
  }, [currentSlide]);

  useEffect(() => {
    const interval = setInterval(() => {
      setCurrentSlide((prev) => {
        // Pula imagens que falharam; o vídeo tem fallback próprio e fica.
        for (let passo = 1; passo <= heroSlides.length; passo++) {
          const next = (prev + passo) % heroSlides.length;
          if (heroSlides[next].type === 'video' || !failedSlides.has(next)) return next;
        }
        return prev;
      });
    }, 5000);
    return () => clearInterval(interval);
  }, [failedSlides]);

  const marcarSlideQuebrado = (idx: number) =>
    setFailedSlides((prev) => (prev.has(idx) ? prev : new Set(prev).add(idx)));

  const categories = useMemo(() => {
    return [...new Set(products.filter(p => p.active && (p.type === 'AFFILIATE_ML' || (p.stock_quantity ?? 0) > 0)).map(p => p.category))];
  }, [products]);

  const filtered = useMemo(() => {
    return products.filter(p => {
      if (!p.active) return false;
      if (p.type !== 'AFFILIATE_ML' && (p.stock_quantity ?? 0) <= 0) return false;
      if (selectedCategory && p.category !== selectedCategory) return false;
      if (search.trim()) {
        const q = search.toLowerCase();
        return p.name.toLowerCase().includes(q) || (p.description || '').toLowerCase().includes(q) || p.category.toLowerCase().includes(q);
      }
      return true;
    });
  }, [products, selectedCategory, search]);

  const featured = useMemo(() => products.filter(p => p.featured && (p.type === 'AFFILIATE_ML' || (p.stock_quantity ?? 0) > 0)).slice(0, 4), [products]);
  const maisVendidos = useMemo(
    () => [...products.filter(p => p.type === 'LOCAL_STOCK' && (p.stock_quantity ?? 0) > 0)].sort((a, b) => b.reviews - a.reviews).slice(0, 8),
    [products]
  );

  const handleAddToCart = (p: ShopProduct) => {
    if (p.type === 'AFFILIATE_ML') {
      if (p.ml_link) {
        window.open(p.ml_link, '_blank', 'noopener,noreferrer');
      } else {
        window.location.href = `/loja/p/${p.id}`;
      }
      return;
    }

    if (p.type === 'LOCAL_STOCK' && (p.stock_quantity ?? 0) <= 0) {
      alert('Produto temporariamente sem estoque disponível.');
      return;
    }
    addItem({ id: p.id, product_id: p.id, type: 'LOCAL_STOCK', name: p.name, price: p.price ?? 0, image_url: p.image_url, quantity: 1 });
    setToast(`${p.name.length > 38 ? p.name.slice(0, 38) + '…' : p.name} adicionado ao carrinho!`);
    setTimeout(() => setToast(null), 2500);
  };

  return (
    <div className="flex flex-col w-full pb-20">

      {/* Toast de adição ao carrinho */}
      <AnimatePresence>
        {toast && (
          <motion.div
            initial={{ opacity: 0, y: -20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -20 }}
            className="fixed top-20 left-1/2 -translate-x-1/2 z-50 bg-slate-900 text-white text-xs font-bold uppercase tracking-wider px-5 py-3 rounded-sm shadow-xl flex items-center gap-2"
          >
            <ShoppingBag size={14} className="text-amber-500" /> {toast}
          </motion.div>
        )}
      </AnimatePresence>

      {/* Banner Principal com Transição.
          A mídia é banner claro com texto embutido (ex.: "Parfum de Maison"):
          ela fica numa faixa própria, sem corte e sem nada por cima, e o
          título/busca vão para a faixa escura logo abaixo. Sobrepor os dois
          prejudicava a leitura dos dois textos. */}
      <section className="relative w-full flex flex-col overflow-hidden border-b border-slate-200 bg-slate-950">
        <div className="relative w-full aspect-[16/7] max-h-[240px] md:max-h-[280px] bg-[#f4f4f4]">
          <AnimatePresence mode="wait">
            <motion.div
              key={currentSlide}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 1 }}
              className="absolute inset-0 w-full h-full"
            >
              {heroSlides[currentSlide].type === 'video' && !failedSlides.has(currentSlide) ? (
                <video
                  ref={videoRef}
                  src={heroSlides[currentSlide].src}
                  poster="/opt/loja1.png"
                  preload="metadata"
                  autoPlay
                  loop
                  muted
                  playsInline
                  onError={() => marcarSlideQuebrado(currentSlide)}
                  className="w-full h-full object-contain"
                />
              ) : (
                // Fallback do vídeo quebrado (e slides de imagem): nunca hero vazio.
                <Image
                  src={heroSlides[currentSlide].type === 'video' ? '/opt/loja1.png' : heroSlides[currentSlide].src}
                  alt="Agnaldo Gomes Store"
                  fill
                  sizes="100vw"
                  className="object-contain"
                  priority={currentSlide === 0}
                  onError={() => {
                    if (heroSlides[currentSlide].type !== 'video') marcarSlideQuebrado(currentSlide);
                  }}
                />
              )}
            </motion.div>
          </AnimatePresence>
        </div>

        {/* Título e Barra de Busca: faixa escura abaixo da mídia, sem sobreposição */}
        <div className="relative container mx-auto px-4 md:px-6 py-5 md:py-6 flex flex-col items-center justify-center gap-4 text-center">
          <div>
            <p className="text-[10px] md:text-[11px] font-bold text-amber-400 uppercase tracking-[0.3em] mb-2">
              A Loja Oficial do Agnaldo Gomes
            </p>
            <h1 className="text-lg md:text-2xl font-bold text-white uppercase tracking-wider leading-tight">
              Produtos selecionados pelo <span className="text-amber-400">profissional</span> que você admira
            </h1>
          </div>
          <div className="w-full max-w-xl flex gap-2">
            <div className="flex-1 relative">
              <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Buscar produtos, tratamentos, ferramentas..."
                className="w-full bg-white/95 text-slate-900 placeholder-slate-500 text-sm pl-9 pr-4 py-3 rounded-sm border-2 border-transparent focus:border-amber-400 focus:outline-none transition-colors shadow-lg"
              />
            </div>
            <Link
              href="/loja/carrinho"
              className="bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs uppercase tracking-widest px-5 rounded-sm shadow-lg transition-colors flex items-center gap-2"
            >
              <ShoppingBag size={15} />
              <span className="hidden sm:inline">Carrinho</span>
            </Link>
          </div>
        </div>
      </section>

      {/* Barra de Categorias: só categorias com produto em estoque/afiliado */}
      {categories.length > 0 && (
      <section className="sticky top-16 md:top-[72px] z-20 bg-white border-b border-slate-200 shadow-sm">
        <div className="container mx-auto px-4 md:px-6 py-2.5 flex gap-2 overflow-x-auto custom-scrollbar">
          <button
            onClick={() => setSelectedCategory(null)}
            className={`shrink-0 px-4 py-1.5 rounded-sm text-[11px] font-bold uppercase tracking-wider border transition-colors ${
              selectedCategory === null
                ? 'bg-slate-900 text-white border-slate-900'
                : 'bg-white text-slate-600 border-slate-200 hover:border-amber-400 hover:text-slate-900'
            }`}
          >
            Todos
          </button>
          {categories.map(cat => (
            <button
              key={cat}
              onClick={() => setSelectedCategory(cat === selectedCategory ? null : cat)}
              className={`shrink-0 px-4 py-1.5 rounded-sm text-[11px] font-bold uppercase tracking-wider border transition-colors ${
                selectedCategory === cat
                  ? 'bg-slate-900 text-white border-slate-900'
                  : 'bg-white text-slate-600 border-slate-200 hover:border-amber-400 hover:text-slate-900'
              }`}
            >
              {cat}
            </button>
          ))}
        </div>
      </section>
      )}

      {/* Fidelidade: só aparece com o programa ligado */}
      {fidelidade?.ativa && (
        <section className="bg-slate-900 text-white">
          <div className="container mx-auto px-4 md:px-6 py-3 flex items-center justify-center gap-2 text-center">
            <Gift size={15} className="text-amber-400 shrink-0" />
            <p className="text-[11px] md:text-xs font-medium tracking-wide">
              Programa de Fidelidade: ganhe <strong className="text-amber-400">{fidelidade.pontosPorReal} {fidelidade.pontosPorReal === 1 ? 'ponto' : 'pontos'} por R$ 1</strong> em atendimentos
              {' '}— <strong className="text-amber-400">{fidelidade.resgatePontos} pontos = R$ {fidelidade.resgateValor.toFixed(2).replace('.', ',')}</strong> de desconto no resgate.
            </p>
          </div>
        </section>
      )}

      {/* Seção Destaques */}
      {featured.length > 0 && !selectedCategory && !search && (
        <section className="pt-8">
          <div className="container mx-auto px-4 md:px-6">
            <div className="flex items-center justify-between mb-5">
              <h2 className="text-base md:text-lg font-bold text-slate-900 uppercase tracking-widest flex items-center gap-2">
                <Sparkles size={16} className="text-amber-500" /> Destaques AG
              </h2>
              <Link href="/loja/categoria/mais-vendidos" className="text-[10px] text-amber-600 font-bold uppercase tracking-widest hover:text-amber-700 transition-colors flex items-center gap-1">
                Ver Todos <ArrowRight size={12} />
              </Link>
            </div>
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 md:gap-4">
              {featured.map(p => (
                <ProductCard key={p.id} produto={p} onAdd={handleAddToCart} />
              ))}
            </div>
          </div>
        </section>
      )}

      {/* Grid de Produtos */}
      <section id="produtos" className="pt-8">
        <div className="container mx-auto px-4 md:px-6">

          <div className="flex justify-between items-center mb-5 pb-2 border-b border-slate-200">
            <h2 className="text-base md:text-lg font-bold text-slate-900 uppercase tracking-widest flex items-center gap-2">
              <Flame size={16} className="text-amber-500" />
              {selectedCategory ?? (search ? `Resultados para "${search}"` : 'Mais Vendidos')}
              {filtered.length > 0 && (
                <span className="text-[10px] font-medium text-slate-400 normal-case tracking-normal ml-2">({filtered.length})</span>
              )}
            </h2>
          </div>

          {loading ? (
            <div className="py-20 flex justify-center items-center text-slate-500">
              Carregando produtos oficiais...
            </div>
          ) : filtered.length === 0 ? (
            <div className="py-20 flex flex-col justify-center items-center text-center">
              <Search size={40} className="text-slate-300 mb-4" />
              <p className="font-bold text-slate-700 mb-1">
                {products.length === 0 ? 'A loja está sendo preparada' : 'Nenhum produto encontrado'}
              </p>
              <p className="text-xs text-slate-400 mb-5">
                {products.length === 0
                  ? 'Novos produtos chegam em breve. Fale com a equipe pelo WhatsApp para saber das novidades.'
                  : 'Tente outro termo ou categoria.'}
              </p>
              {products.length > 0 && (
                <button
                  onClick={() => { setSearch(''); setSelectedCategory(null); }}
                  className="bg-slate-900 text-white px-5 py-2 text-xs font-bold uppercase tracking-wider hover:bg-slate-800 transition-colors rounded-sm"
                >
                  Limpar filtros
                </button>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3 md:gap-4">
              {filtered.map(produto => (
                <ProductCard key={produto.id} produto={produto} onAdd={handleAddToCart} />
              ))}
            </div>
          )}

        </div>
      </section>

      {/* Faixa de confiança */}
      <section className="mt-10 border-t border-slate-200 bg-slate-50">
        <div className="container mx-auto px-4 md:px-6 py-6 grid grid-cols-2 md:grid-cols-4 gap-5">
          {[
            { icon: Truck, title: 'Entrega Garantida', desc: 'Motoboy local no mesmo dia ou Correios para todo Brasil' },
            { icon: ShieldCheck, title: 'Compra Segura', desc: 'Pagamento processado em ambiente criptografado' },
            { icon: Star, title: 'Qualidade AG', desc: 'Produtos aprovados e usados pela equipe no dia a dia' },
            { icon: ShoppingBag, title: 'Retire no Salon', desc: 'Retire seu pedido no salon sem custo de frete' },
          ].map(({ icon: Icon, title, desc }) => (
            <div key={title} className="flex flex-col items-center text-center gap-2">
              <Icon size={22} className="text-amber-600" />
              <p className="text-[11px] font-bold text-slate-800 uppercase tracking-wider">{title}</p>
              <p className="text-[10px] text-slate-500 leading-relaxed max-w-[220px]">{desc}</p>
            </div>
          ))}
        </div>
      </section>

    </div>
  );
}

/* ────────────────────── Card de produto reutilizável ────────────────────── */

function ProductCard({ produto, onAdd }: { produto: ShopProduct; onAdd: (p: ShopProduct) => void }) {
  const isAffiliate = produto.type === 'AFFILIATE_ML';
  const outOfStock = produto.type === 'LOCAL_STOCK' && (produto.stock_quantity ?? 0) === 0;

  const handleButtonClick = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (isAffiliate) {
      if (produto.ml_link) {
        window.open(produto.ml_link, '_blank', 'noopener,noreferrer');
      } else {
        window.location.href = `/loja/p/${produto.id}`;
      }
      return;
    }
    onAdd(produto);
  };

  return (
    <Link href={`/loja/p/${produto.id}`} className="group flex flex-col bg-white border border-slate-200 rounded-sm hover:shadow-lg hover:border-amber-400 transition-all duration-300 relative h-full overflow-hidden">

      {/* Badges */}
      <div className="absolute top-2 left-2 z-10 flex flex-col gap-1">
        {produto.discount_pct && produto.original_price && (
          <span className="bg-emerald-600 text-white text-[8px] md:text-[9px] font-bold uppercase tracking-widest px-2 py-1 rounded-sm shadow">
            {produto.discount_pct}% OFF
          </span>
        )}
        {produto.tagline && (
          <span className="bg-slate-900 text-white text-[8px] md:text-[9px] font-bold uppercase tracking-widest px-2 py-1 rounded-sm shadow">
            {produto.tagline}
          </span>
        )}
        {isAffiliate && (
          <span className="bg-blue-100 text-blue-800 text-[8px] md:text-[9px] font-bold uppercase tracking-widest px-2 py-1 rounded-sm border border-blue-200">
            Mercado Livre
          </span>
        )}
        {outOfStock && (
          <span className="bg-red-100 text-red-700 text-[8px] md:text-[9px] font-bold uppercase tracking-widest px-2 py-1 rounded-sm border border-red-200">
            Esgotado
          </span>
        )}
      </div>

      {/* Imagem */}
      <div className="relative w-full pt-[100%] bg-white">
        <ShopProductImage
          src={produto.image_url}
          alt={produto.name}
          fallbackSize={48}
          className="w-full h-full object-contain p-4 group-hover:scale-105 transition-transform duration-300"
        />
      </div>

      {/* Info */}
      <div className="p-3 flex flex-col flex-1 bg-slate-50/50">
        <h3 className="text-[12px] text-slate-700 leading-tight mb-1 line-clamp-2 group-hover:text-amber-600 transition-colors flex-1 mt-2">
          {produto.name}
        </h3>

        {hasRealRating(produto) && (
          <div className="flex items-center gap-1 mb-2">
            <Star size={10} className="text-amber-400" fill="currentColor" />
            <span className="text-[10px] font-bold text-slate-800">{produto.rating!.toFixed(1)}</span>
            <span className="text-[9px] text-slate-400">({produto.reviews})</span>
          </div>
        )}

        <div className="mt-auto">
          {produto.original_price && produto.price !== null && produto.original_price > produto.price && (
            <div className="text-[11px] text-slate-400 line-through">
              De R$ {Number(produto.original_price).toFixed(2).replace('.', ',')}
            </div>
          )}
          <div className="text-lg font-bold text-slate-900 mb-3">
            {produto.price !== null ? `R$ ${Number(produto.price).toFixed(2).replace('.', ',')}` : 'Ver oferta'}
          </div>

          <button
            onClick={handleButtonClick}
            disabled={outOfStock}
            className={`w-full text-[11px] font-bold uppercase tracking-wider py-2 flex items-center justify-center gap-1.5 rounded-sm shadow-sm transition-all cursor-pointer ${
              isAffiliate
                ? 'bg-blue-600 text-white hover:bg-blue-700 border border-blue-600'
                : 'bg-slate-100 text-slate-900 border border-slate-200 group-hover:bg-amber-500 group-hover:border-amber-500 group-hover:text-white'
            } ${outOfStock ? 'opacity-50 cursor-not-allowed group-hover:bg-slate-100 group-hover:text-slate-900' : ''}`}
            title={isAffiliate ? 'Abrir oferta no Mercado Livre' : 'Comprar produto'}
          >
            {isAffiliate ? (
              <>
                <ExternalLink size={13} />
                <span>Ver Oferta</span>
              </>
            ) : outOfStock ? (
              'Indisponível'
            ) : (
              <>
                <ShoppingBag size={13} />
                <span>Comprar</span>
              </>
            )}
          </button>
        </div>
      </div>
    </Link>
  );
}
