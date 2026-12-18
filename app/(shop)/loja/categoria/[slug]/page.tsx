'use client';

import { useState, useEffect } from 'react';
import Link from 'next/link';
import { ShoppingBag, ArrowLeft, ExternalLink } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { type ShopProduct } from '@/lib/shop-mock';
import { mapDbProductToShopProduct, slugifyShopCategory } from '@/lib/shop-utils';
import { ShopProductImage } from '@/components/shop/ShopProductImage';

// Mapeia o slug da URL para a categoria usada na vitrine/mock
const SLUG_CATEGORY: Record<string, string> = {
  'kits-promocionais': 'Kits Promocionais',
  'tratamento': 'Tratamento Capilar',
  'finalizadores': 'Finalização & Styling',
  'barbearia': 'Barbearia',
  'acessorios': 'Acessórios',
  'recomendacoes': 'Recomendações',
  'mais-vendidos': 'Mais Vendidos',
};

function getCategoryName(slug: string): string {
  if (SLUG_CATEGORY[slug]) return SLUG_CATEGORY[slug];
  return slug.replace(/-/g, ' ');
}

function toProduct(p: any): ShopProduct {
  return mapDbProductToShopProduct(p);
}

export default function CategoriaPage({ params }: { params: Promise<{ slug: string }> }) {
  const [slug, setSlug] = useState('');
  const [products, setProducts] = useState<ShopProduct[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    params.then(resolved => setSlug(resolved.slug));
  }, [params]);

  useEffect(() => {
    if (!slug) return;
    let cancelled = false;

    async function fetchProducts() {
      try {
        const { data, error } = await supabase
          .from('products')
          .select('*, salon_inventory(id, name, stock_qty, image_url)')
          .eq('active', true);
        if (cancelled) return;
        if (error) {
          console.error('Supabase error:', error.message);
          setError(error.message);
          setProducts([]);
        } else if (data) {
          const list = data.map(toProduct).filter((p: ShopProduct) => p.type === 'AFFILIATE_ML' || (p.stock_quantity ?? 0) > 0);
          setProducts(list);
        } else {
          setProducts([]);
        }
      } catch {
        if (!cancelled) setProducts([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    fetchProducts();
    return () => {
      cancelled = true;
    };
  }, [slug]);

  const nomeReal = products.find(p => slugifyShopCategory(p.category) === slug)?.category;
  const categoryName = nomeReal ?? getCategoryName(slug);
  const targetCategory = SLUG_CATEGORY[slug] ?? null;

  const filtered = products.filter(p => {
    if (!p.active) return false;
    if (p.type !== 'AFFILIATE_ML' && (p.stock_quantity ?? 0) <= 0) return false;
    if (slug === 'mais-vendidos') return true;
    // Recomendações = produtos em destaque, não uma categoria inventada.
    if (slug === 'recomendacoes') return Boolean(p.featured);
    // Slug legado (tratamento -> "Tratamento Capilar") ou slug real da
    // categoria do produto; sem match, lista vazia (estado vazio digno).
    return p.category === targetCategory || slugifyShopCategory(p.category) === slug;
  });

  const displayList =
    slug === 'mais-vendidos'
      ? [...filtered]
          .sort((a, b) => b.reviews - a.reviews || Number(Boolean(b.featured)) - Number(Boolean(a.featured)))
          .slice(0, 8)
      : filtered;

  return (
    <div className="flex flex-col w-full min-h-screen bg-[#f8f9fa] pb-20">
      {/* Header da Categoria */}
      <section className="bg-white border-b border-slate-200 py-8">
        <div className="container mx-auto px-4 md:px-6">
          <Link href="/loja" className="inline-flex items-center gap-2 text-sm text-slate-500 hover:text-amber-600 transition-colors mb-4">
            <ArrowLeft size={16} /> Voltar para Loja
          </Link>
          <h1 className="text-2xl md:text-4xl font-bold text-slate-900 uppercase tracking-widest">
            {categoryName}
          </h1>
          <p className="text-slate-500 text-sm mt-2">
            Explore nossa seleção oficial de {categoryName.toLowerCase()}.
          </p>
        </div>
      </section>

      {/* Grid de Produtos */}
      <section className="pt-12">
        <div className="container mx-auto px-4 md:px-6">
          {error && (
            <div className="p-4 bg-amber-50 text-amber-800 rounded-sm mb-6 border border-amber-100 text-sm">
              Exibindo catálogo de demonstração enquanto o banco de dados não está configurado.
            </div>
          )}

          {loading ? (
            <div className="flex items-center justify-center py-24">
              <div className="w-10 h-10 border-2 border-amber-500 border-t-transparent rounded-full animate-spin" />
            </div>
          ) : !displayList || displayList.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-20 text-center">
              <div className="w-16 h-16 bg-slate-100 rounded-full flex items-center justify-center mb-4">
                <ShoppingBag size={24} className="text-slate-300" />
              </div>
              <h3 className="text-lg font-bold text-slate-900 mb-2">Nenhum produto encontrado</h3>
              <p className="text-slate-500 text-sm max-w-md mb-6">
                Estamos preparando novidades para esta categoria. Volte em breve para conferir!
              </p>
              <Link href="/loja" className="text-sm font-semibold text-amber-600 hover:text-amber-700 underline underline-offset-4">
                Ver todos os produtos
              </Link>
            </div>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3 md:gap-4">
              {displayList.map((produto) => {
                const isAffiliate = produto.type === 'AFFILIATE_ML';
                return (
                  <Link key={produto.id} href={`/loja/p/${produto.id}`} className="group flex flex-col bg-white border border-slate-200 rounded-sm hover:shadow-lg hover:border-amber-400 transition-all duration-300 relative h-full overflow-hidden">
                    {/* Badges */}
                    {(isAffiliate || (produto.discount_pct && produto.original_price)) && (
                      <div className="absolute top-2 left-2 z-10 flex flex-col gap-1">
                        {produto.discount_pct && produto.original_price && (
                          <span className="bg-emerald-600 text-white text-[8px] md:text-[9px] font-bold uppercase tracking-widest px-2 py-1 rounded-sm shadow">
                            {produto.discount_pct}% OFF
                          </span>
                        )}
                        {isAffiliate && (
                          <span className="bg-blue-100 text-blue-800 text-[8px] md:text-[9px] font-bold uppercase tracking-widest px-2 py-1 rounded-sm border border-blue-200">
                            Mercado Livre
                          </span>
                        )}
                      </div>
                    )}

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
                      <h3 className="text-[12px] text-slate-700 leading-tight mb-3 line-clamp-2 group-hover:text-amber-600 transition-colors flex-1 mt-2">
                        {produto.name}
                      </h3>

                      <div className="mt-auto">
                        {produto.original_price && produto.price !== null && produto.original_price > produto.price && (
                          <div className="text-[11px] text-slate-400 line-through">
                            De R$ {Number(produto.original_price).toFixed(2).replace('.', ',')}
                          </div>
                        )}
                        <div className="text-lg font-bold text-slate-900 mb-3">
                          {produto.price !== null ? `R$ ${Number(produto.price).toFixed(2).replace('.', ',')}` : 'Ver oferta'}
                        </div>

                        {isAffiliate ? (
                          <button
                            onClick={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              if (produto.ml_link) {
                                window.open(produto.ml_link, '_blank', 'noopener,noreferrer');
                              } else {
                                window.location.href = `/loja/p/${produto.id}`;
                              }
                            }}
                            className="w-full bg-blue-600 text-white hover:bg-blue-700 border border-blue-600 text-[11px] font-bold uppercase tracking-wider py-2 flex items-center justify-center gap-1.5 rounded-sm shadow-sm transition-colors cursor-pointer"
                            title="Abrir oferta no Mercado Livre"
                          >
                            <ExternalLink size={13} /> Ver Oferta
                          </button>
                        ) : (
                          <button className="w-full bg-slate-100 text-slate-900 border border-slate-200 text-[11px] font-bold uppercase tracking-wider py-2 group-hover:bg-amber-500 group-hover:border-amber-500 group-hover:text-white transition-colors flex items-center justify-center gap-2 rounded-sm shadow-sm">
                            <ShoppingBag size={14} /> Detalhes
                          </button>
                        )}
                      </div>
                    </div>
                  </Link>
                );
              })}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
