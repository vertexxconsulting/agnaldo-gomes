'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import Image from 'next/image';
import { useParams } from 'next/navigation';
import { ArrowLeft, Check, ChevronDown, Clock, Lock, MonitorPlay, PlayCircle, ShoppingCart } from 'lucide-react';
import { limparMarkdown, montarLinkHotmart } from '@/lib/academy-curso-publico';

/**
 * Página pública do curso online (vitrine) — também é a página que o
 * aluno matriculado abre: visitante vê capa/descrição/grade/preço e o
 * botão de compra; matriculado vê progresso e "Acessar curso".
 * Curso sem hotmart_link fica "Em breve" (decisão do Anderson,
 * 2026-12-20): sem WhatsApp e sem checkout interno.
 */

interface AulaGrade {
  id: string;
  title: string;
  duration_minutes: number | null;
}

interface ModuloGrade {
  id: string;
  title: string;
  aulas: AulaGrade[];
}

interface CursoPublico {
  id: string;
  slug: string | null;
  title: string;
  description: string | null;
  thumbnail_url: string | null;
  price: number | null;
  current_price: number | null;
  original_price: number | null;
  hotmart_link: string | null;
  duration_hours: number | null;
  level: string | null;
}

const formatPrice = (val?: number | null) =>
  typeof val === 'number'
    ? new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(val)
    : null;

export default function CursoOnlinePage() {
  const params = useParams();
  const slug = String(params.slug || '');

  const [curso, setCurso] = useState<CursoPublico | null>(null);
  const [modulos, setModulos] = useState<ModuloGrade[]>([]);
  const [matriculado, setMatriculado] = useState(false);
  const [aulasConcluidas, setAulasConcluidas] = useState<Set<string>>(new Set());
  const [expandidos, setExpandidos] = useState<Set<string>>(new Set());
  const [estado, setEstado] = useState<'carregando' | 'ok' | 'nao-encontrado' | 'erro'>('carregando');

  useEffect(() => {
    let cancelado = false;
    (async () => {
      try {
        const res = await fetch(`/api/public/curso-online/${encodeURIComponent(slug)}`);
        if (res.status === 404) {
          if (!cancelado) setEstado('nao-encontrado');
          return;
        }
        if (!res.ok) throw new Error('falha');
        const data = await res.json();
        if (cancelado) return;
        setCurso(data.curso);
        setModulos(data.modulos || []);
        setExpandidos(new Set((data.modulos || []).slice(0, 1).map((m: ModuloGrade) => m.id)));
        setEstado('ok');

        // Matrícula/progresso só se houver sessão (visitante não precisa).
        try {
          const { supabase } = await import('@/lib/supabase/client');
          const { data: userData } = await supabase.auth.getUser();
          if (!userData?.user || cancelado) return;
          const { data: enrollment } = await supabase
            .from('course_enrollments')
            .select('course_id, status')
            .eq('user_id', userData.user.id)
            .eq('course_id', data.curso.id)
            .maybeSingle();
          const statusOk = !enrollment?.status || ['ACTIVE', 'active', 'ENROLLED', 'enrolled'].includes(enrollment.status);
          if (enrollment && statusOk && !cancelado) {
            setMatriculado(true);
            const { data: progress } = await supabase
              .from('lesson_progress')
              .select('lesson_id')
              .eq('user_id', userData.user.id)
              .eq('completed', true);
            if (!cancelado) {
              setAulasConcluidas(new Set((progress || []).map((p: { lesson_id: string }) => p.lesson_id)));
            }
          }
        } catch {
          /* sem sessão: segue como visitante */
        }
      } catch {
        if (!cancelado) setEstado('erro');
      }
    })();
    return () => {
      cancelado = true;
    };
  }, [slug]);

  if (estado === 'carregando') {
    return (
      <div className="min-h-[60vh] flex items-center justify-center" aria-busy="true">
        <div className="w-12 h-12 border-4 border-gold border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  if (estado !== 'ok' || !curso) {
    return (
      <div className="container mx-auto px-6 py-24 text-center">
        <h1 className="text-2xl font-serif font-bold text-gold mb-3">
          {estado === 'nao-encontrado' ? 'Curso não encontrado' : 'Algo deu errado'}
        </h1>
        <p className="text-sm text-foreground/70 mb-8">
          {estado === 'nao-encontrado'
            ? 'Este curso não está disponível no momento.'
            : 'Não conseguimos carregar o curso agora. Tente novamente em alguns instantes.'}
        </p>
        <Link href="/academy" className="inline-flex items-center gap-2 bg-gold text-black px-6 py-3 rounded-xl font-bold text-sm hover:bg-gold-dim transition-colors">
          <ArrowLeft size={16} /> Ver todos os cursos
        </Link>
      </div>
    );
  }

  const linkHotmart = montarLinkHotmart(curso.hotmart_link, curso.id);
  const precoAtual = curso.current_price ?? curso.price;
  const precoTexto = formatPrice(precoAtual);
  const precoOriginalTexto =
    curso.original_price && precoAtual && curso.original_price > precoAtual
      ? formatPrice(curso.original_price)
      : null;
  const totalAulas = modulos.reduce((acc, m) => acc + m.aulas.length, 0);
  const concluidasNoCurso = modulos.reduce(
    (acc, m) => acc + m.aulas.filter((a) => aulasConcluidas.has(a.id)).length,
    0
  );
  const progresso = totalAulas > 0 ? Math.round((concluidasNoCurso / totalAulas) * 100) : 0;
  const descricao = limparMarkdown(curso.description);

  const toggleModulo = (id: string) =>
    setExpandidos((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const cta = matriculado ? (
    <Link
      href={`/aluno/cursos/${curso.id}`}
      className="flex w-full py-3.5 rounded-xl bg-gold hover:bg-gold-dim text-black font-bold text-sm shadow-md items-center justify-center gap-2 transition-all"
    >
      <PlayCircle size={18} /> Acessar curso
    </Link>
  ) : linkHotmart ? (
    <a
      href={linkHotmart}
      className="flex w-full py-3.5 rounded-xl bg-gold hover:bg-gold-dim text-black font-bold text-sm shadow-md items-center justify-center gap-2 transition-all"
    >
      <ShoppingCart size={18} /> Comprar na Hotmart
    </a>
  ) : (
    <button
      type="button"
      disabled
      className="flex w-full py-3.5 rounded-xl bg-foreground/5 text-foreground/40 font-semibold text-sm border border-[var(--border-subtle)] items-center justify-center gap-2 cursor-not-allowed"
    >
      <Clock size={16} /> Em breve
    </button>
  );

  return (
    <div className="container mx-auto px-6 py-10 pb-20 max-w-6xl">
      <Link href="/academy" className="inline-flex items-center gap-2 text-sm text-foreground/70 hover:text-gold transition-colors mb-6">
        <ArrowLeft size={16} /> Todos os cursos
      </Link>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-10">
        <div className="lg:col-span-2">
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-gold/15 text-gold text-xs font-bold border border-gold/30 mb-4">
            <MonitorPlay size={13} /> Curso Online
          </span>
          <h1 className="text-3xl sm:text-4xl font-serif font-bold mb-4">{curso.title}</h1>
          {descricao && (
            <div className="space-y-3 text-foreground/80 leading-relaxed mb-8">
              {descricao.split(/\n{2,}/).map((paragrafo, i) => (
                <p key={i}>{paragrafo}</p>
              ))}
            </div>
          )}

          {modulos.length > 0 && (
            <>
              <h2 className="text-xl font-bold flex items-center gap-2 mb-4">
                <span className="w-1 h-6 bg-gold rounded-full" />
                Conteúdo do curso
                <span className="text-xs font-normal text-foreground/50">
                  {modulos.length} {modulos.length === 1 ? 'módulo' : 'módulos'} · {totalAulas} {totalAulas === 1 ? 'aula' : 'aulas'}
                </span>
              </h2>
              <div className="space-y-3">
                {modulos.map((modulo) => (
                  <div key={modulo.id} className="border border-[var(--border-subtle)] rounded-2xl overflow-hidden bg-[var(--color-card)]">
                    <button
                      type="button"
                      onClick={() => toggleModulo(modulo.id)}
                      className="w-full px-5 py-4 flex items-center justify-between gap-4 text-left hover:bg-foreground/[0.03] transition-colors"
                      aria-expanded={expandidos.has(modulo.id)}
                    >
                      <span className="font-bold">{modulo.title}</span>
                      <span className="flex items-center gap-2 text-xs text-foreground/50 shrink-0">
                        {modulo.aulas.length} {modulo.aulas.length === 1 ? 'aula' : 'aulas'}
                        <ChevronDown size={16} className={`transition-transform ${expandidos.has(modulo.id) ? 'rotate-180' : ''}`} />
                      </span>
                    </button>
                    {expandidos.has(modulo.id) && (
                      <ul className="px-5 pb-4 space-y-1">
                        {modulo.aulas.map((aula) => {
                          const concluida = matriculado && aulasConcluidas.has(aula.id);
                          const conteudo = (
                            <>
                              <span className="flex items-center gap-3 min-w-0">
                                {concluida ? (
                                  <Check size={15} className="text-emerald-600 shrink-0" />
                                ) : matriculado ? (
                                  <PlayCircle size={15} className="text-gold shrink-0" />
                                ) : (
                                  <Lock size={14} className="text-foreground/40 shrink-0" />
                                )}
                                <span className="truncate">{aula.title}</span>
                              </span>
                              {aula.duration_minutes ? (
                                <span className="text-xs text-foreground/50 shrink-0">{aula.duration_minutes} min</span>
                              ) : null}
                            </>
                          );
                          return (
                            <li key={aula.id}>
                              {matriculado ? (
                                <Link
                                  href={`/aluno/cursos/${curso.id}/aulas/${aula.id}`}
                                  className="flex items-center justify-between gap-4 p-2.5 rounded-lg text-sm hover:bg-gold/10 transition-colors"
                                >
                                  {conteudo}
                                </Link>
                              ) : (
                                <div className="flex items-center justify-between gap-4 p-2.5 rounded-lg text-sm text-foreground/70">
                                  {conteudo}
                                </div>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                ))}
              </div>
            </>
          )}
        </div>

        <aside className="lg:col-span-1">
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--color-card)] shadow-md overflow-hidden lg:sticky lg:top-24">
            {curso.thumbnail_url && (
              <div className="aspect-video relative bg-foreground/5">
                <Image src={curso.thumbnail_url} alt={curso.title} fill sizes="(max-width: 1024px) 100vw, 33vw" className="object-cover" />
              </div>
            )}
            <div className="p-5">
              {matriculado ? (
                <div className="mb-4">
                  <div className="flex items-center justify-between text-xs text-foreground/60 mb-1.5">
                    <span>Seu progresso</span>
                    <span className="font-bold text-gold">{progresso}%</span>
                  </div>
                  <div className="h-2 bg-foreground/10 rounded-full overflow-hidden">
                    <div className="h-full bg-gold transition-all" style={{ width: `${progresso}%` }} />
                  </div>
                </div>
              ) : linkHotmart && precoTexto ? (
                <div className="flex items-baseline gap-2 mb-4">
                  {precoOriginalTexto && <span className="text-sm text-foreground/40 line-through">{precoOriginalTexto}</span>}
                  <span className="text-2xl font-extrabold font-serif text-gold">{precoTexto}</span>
                </div>
              ) : null}
              {cta}
              <p className="text-xs text-foreground/60 text-center mt-3">
                {matriculado
                  ? 'Você já tem acesso a este curso.'
                  : linkHotmart
                    ? 'Pagamento seguro pela Hotmart. O acesso é liberado após a confirmação.'
                    : 'Este curso estará disponível em breve.'}
              </p>
              {(curso.duration_hours || curso.level) && (
                <ul className="text-xs text-foreground/70 space-y-1.5 mt-4 pt-4 border-t border-[var(--border-subtle)]">
                  {curso.duration_hours ? <li>Carga horária: {curso.duration_hours}h</li> : null}
                  {curso.level ? <li>Nível: {curso.level}</li> : null}
                  <li>Assista no seu ritmo, de onde estiver</li>
                </ul>
              )}
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
