import { NextResponse } from 'next/server';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { ehProfissionalAuxiliar } from '@/lib/profissional-auxiliar';
import { ordenarProfissionais } from '@/lib/profissionais-ordem';
import { rateLimitAll, getClientIp, getRateLimitHeaders } from '@/lib/rate-limit';

/**
 * Vitrine pública do agendamento (profissionais + serviços + vínculos).
 *
 * Por que existe: a página pública lia getProfissionais/getServicos de
 * lib/mock-data, que caem em MOCK_* quando a busca real volta vazia.
 * Para visitante anônimo, /api/profissionais responde 401 (fase 4) e o
 * fallback client-side via Supabase volta [] (RLS) — resultado: o
 * cliente via profissionais fictícios ("Equipe Studio", "Camila Silva
 * (Unhas)") e nenhum profissional real além do mock.
 *
 * Aqui é service role no servidor devolvendo SOMENTE vitrine:
 * - profissionais ATIVOS com cadeira própria (auxiliar fora — decisão
 *   do Anderson em 19/12/2026): id, nome, foto, categoria e
 *   especialidades. Sem e-mail, sem weekly_schedule/_meta, sem PIN,
 *   sem comissão. A jornada não sai: o passo de data é oculto
 *   (secretaria define) e horário real é validado no POST.
 * - serviços ativos e visíveis no app, campos que a página usa.
 * - vínculos profissional×serviço só dos profissionais exibidos e dos
 *   serviços exibidos.
 *
 * Sem checagem de Origin: é GET de dado público de vitrine e fetch
 * same-origin nem sempre manda Origin em GET — a checagem quebraria o
 * acesso direto. Rate limit leve por IP e cache curto na borda.
 */
export async function GET(req: Request) {
  const limite = rateLimitAll([
    { identifier: getClientIp(req), config: { maxRequests: 60, windowMs: 60_000, keyPrefix: 'agendamento-vitrine:ip' } },
  ]);
  if (!limite.allowed) {
    return NextResponse.json(
      { error: 'Muitas tentativas seguidas. Aguarde um minuto e tente de novo.' },
      { status: 429, headers: getRateLimitHeaders(limite) },
    );
  }

  try {
    const supabase = await getSupabaseServiceClient();

    const [profRes, srvRes] = await Promise.all([
      supabase
        .from('salon_professionals')
        .select('id, name, photo_url, categoria, specialties, role_title, active, weekly_schedule')
        .eq('active', true)
        .order('name'),
      supabase
        .from('salon_services')
        .select('id, name, category, duration_minutes, price, price_max, is_variable_price, active, visible_in_app, is_addon')
        .eq('active', true)
        .eq('visible_in_app', true)
        .order('category')
        .order('name'),
    ]);
    if (profRes.error || srvRes.error) {
      console.error('[agendamento/vitrine] Falha ao buscar vitrine:',
        profRes.error?.message || srvRes.error?.message);
      return NextResponse.json(
        { error: 'Não foi possível carregar os profissionais agora. Tente novamente.' },
        { status: 500 },
      );
    }

    const profissionais = ordenarProfissionais(
      (profRes.data ?? [])
        .filter((p: any) => !ehProfissionalAuxiliar(p))
        .map((p: any) => ({
          id: p.id,
          nome: p.name ?? '',
          foto_url: p.photo_url ?? null,
          categoria: p.categoria ?? null,
          especialidades: Array.isArray(p.specialties) ? p.specialties : [],
          ativo: true,
          jornada_semanal: {},
          criado_em: '',
        })),
    );

    const servicos = (srvRes.data ?? []).map((s: any) => ({
      id: s.id,
      nome: s.name ?? '',
      categoria: s.category ?? 'Geral',
      duracao_min: s.duration_minutes ?? 30,
      preco: Number(s.price ?? 0),
      preco_maximo: s.price_max != null ? Number(s.price_max) : null,
      preco_variavel: s.is_variable_price ?? false,
      ativo: true,
      visivel_app: true,
      is_addon: s.is_addon ?? false,
    }));

    let vinculos: { profissional_id: string; servico_id: string }[] = [];
    if (profissionais.length > 0 && servicos.length > 0) {
      const idsProfissionais = new Set(profissionais.map((p) => p.id));
      const idsServicos = new Set(servicos.map((s) => s.id));
      const { data: vinculoData, error: vinculoError } = await supabase
        .from('salon_professional_services')
        .select('professional_id, service_id')
        .in('professional_id', [...idsProfissionais]);
      if (vinculoError) {
        console.error('[agendamento/vitrine] Falha ao buscar vínculos:', vinculoError.message);
        return NextResponse.json(
          { error: 'Não foi possível carregar os serviços agora. Tente novamente.' },
          { status: 500 },
        );
      }
      vinculos = (vinculoData ?? [])
        .filter((v: any) => idsServicos.has(v.service_id))
        .map((v: any) => ({ profissional_id: v.professional_id, servico_id: v.service_id }));
    }

    return NextResponse.json(
      { profissionais, servicos, vinculos },
      { headers: { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300' } },
    );
  } catch (err) {
    console.error('[agendamento/vitrine] Erro interno:', err);
    return NextResponse.json(
      { error: 'Não foi possível carregar os profissionais agora. Tente novamente.' },
      { status: 500 },
    );
  }
}
