import { NextResponse } from 'next/server';
import { requireModulePermission, requireStudioGestao } from '@/lib/api-auth';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { rateLimitAll, getRateLimitHeaders } from '@/lib/rate-limit';
import { hashStockPin, validarNovoPin, verificarStockPin } from '@/lib/stock-pin';

/**
 * PIN de estoque no servidor (auditoria fase 4).
 *
 * POST { profissionalId, pin } — valida o PIN individual do profissional
 *   para entrada/baixa/venda de estoque. Autenticado com estoque=read;
 *   profissional/auxiliar liberados (é a retirada deles, quem digita é o
 *   profissional selecionado na tela). O PIN nunca sai do servidor: a
 *   resposta é só { ok }. Rate limit por usuário+profissional e por
 *   usuário (em memória, por instância — ver lib/rate-limit.ts).
 *   PIN legado em texto puro que confere é regravado hasheado (migração
 *   preguiçosa, lib/stock-pin.ts). PIN padrão antigo (1234 etc.) não
 *   valida: retorna code PIN_PADRAO_BLOQUEADO para a gestão redefinir.
 *
 * PUT { profissionalId, pin } — define/troca (pin null/'' limpa) o PIN.
 *   Só gestão (ADMIN/studio_admin). Grava hash na coluna e no _meta.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type ProfRow = {
  id: string;
  stock_pin?: string | null;
  weekly_schedule?: Record<string, any> | null;
};

async function buscarProfissional(id: string): Promise<ProfRow | null> {
  const supabase = await getSupabaseServiceClient();
  const { data, error } = await supabase
    .from('salon_professionals')
    .select('id, stock_pin, weekly_schedule')
    .eq('id', id)
    .maybeSingle();
  if (error && (error.message?.includes('stock_pin') || error.code === '42703')) {
    // Banco sem a coluna: o _meta é a fonte.
    const retry = await supabase
      .from('salon_professionals')
      .select('id, weekly_schedule')
      .eq('id', id)
      .maybeSingle();
    if (retry.error) throw retry.error;
    return (retry.data as ProfRow) ?? null;
  }
  if (error) throw error;
  return (data as ProfRow) ?? null;
}

/** Grava o hash (ou null) na coluna e no _meta, preservando o resto da jornada. */
async function gravarPin(prof: ProfRow, hash: string | null): Promise<void> {
  const supabase = await getSupabaseServiceClient();
  const sched = { ...((prof.weekly_schedule as Record<string, any>) || {}) };
  const meta = { ...((sched._meta as Record<string, any>) || {}) };
  if (hash) meta.stock_pin = hash;
  else delete meta.stock_pin;
  sched._meta = meta;

  const patch: Record<string, any> = { weekly_schedule: sched, stock_pin: hash };
  let { error } = await supabase.from('salon_professionals').update(patch).eq('id', prof.id);
  if (error && (error.message?.includes('stock_pin') || error.code === '42703')) {
    delete patch.stock_pin;
    ({ error } = await supabase.from('salon_professionals').update(patch).eq('id', prof.id));
  }
  if (error) throw error;
}

export async function POST(req: Request) {
  const auth = await requireModulePermission('estoque', 'read', {
    profissional: 'read',
    auxiliar: 'read',
  });
  if (auth.error) return auth.error;

  try {
    const body = await req.json().catch(() => ({}));
    const profissionalId = typeof body?.profissionalId === 'string' ? body.profissionalId.trim() : '';
    const pin = typeof body?.pin === 'string' ? body.pin.trim() : '';
    if (!UUID_RE.test(profissionalId) || !pin || pin.length > 32) {
      return NextResponse.json({ ok: false, error: 'Profissional e PIN são obrigatórios.' }, { status: 400 });
    }

    const limite = rateLimitAll([
      { identifier: `${auth.user!.id}:${profissionalId}`, config: { maxRequests: 30, windowMs: 10 * 60_000, keyPrefix: 'estoque-pin-prof' } },
      { identifier: auth.user!.id, config: { maxRequests: 90, windowMs: 10 * 60_000, keyPrefix: 'estoque-pin-user' } },
    ]);
    if (!limite.allowed) {
      return NextResponse.json(
        { ok: false, error: 'Muitas tentativas de PIN. Aguarde alguns minutos e tente de novo.' },
        { status: 429, headers: getRateLimitHeaders(limite) }
      );
    }

    const prof = await buscarProfissional(profissionalId);
    const armazenado = prof?.stock_pin || prof?.weekly_schedule?._meta?.stock_pin || null;
    if (!prof || !armazenado) {
      // Custo de hash mesmo sem PIN definido, para o tempo não entregar o estado.
      hashStockPin(pin);
      return NextResponse.json(
        { ok: false, code: 'PIN_NAO_DEFINIDO', error: 'PIN de estoque não definido para este profissional. Peça à gestão para definir em Profissionais.' },
        { status: 422 }
      );
    }

    const resultado = verificarStockPin(pin, armazenado);
    if (resultado.pinPadraoBloqueado) {
      return NextResponse.json(
        { ok: false, code: 'PIN_PADRAO_BLOQUEADO', error: 'Este profissional ainda está com o PIN padrão antigo, que não vale mais. Peça à gestão para definir um PIN individual em Profissionais.' },
        { status: 422 }
      );
    }
    if (!resultado.ok) {
      return NextResponse.json({ ok: false, error: 'Senha incorreta para o profissional selecionado.' }, { status: 401 });
    }

    if (resultado.precisaRehash) {
      // Migração preguiçosa: texto puro que conferiu vira hash nos dois lugares.
      try {
        await gravarPin(prof, hashStockPin(pin));
      } catch (err) {
        console.warn('[api/admin/estoque/pin] Falha ao migrar PIN para hash:', err instanceof Error ? err.message : err);
      }
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error('[api/admin/estoque/pin] Erro ao validar PIN:', err instanceof Error ? err.message : err);
    return NextResponse.json({ ok: false, error: 'Erro interno ao validar o PIN.' }, { status: 500 });
  }
}

export async function PUT(req: Request) {
  const auth = await requireStudioGestao();
  if (auth.error) return auth.error;

  try {
    const body = await req.json().catch(() => ({}));
    const profissionalId = typeof body?.profissionalId === 'string' ? body.profissionalId.trim() : '';
    const pinBruto = body?.pin;
    if (!UUID_RE.test(profissionalId)) {
      return NextResponse.json({ ok: false, error: 'Profissional inválido.' }, { status: 400 });
    }

    const limpar = pinBruto === null || pinBruto === undefined || (typeof pinBruto === 'string' && pinBruto.trim() === '');
    let hash: string | null = null;
    if (!limpar) {
      if (typeof pinBruto !== 'string') {
        return NextResponse.json({ ok: false, error: 'PIN inválido.' }, { status: 400 });
      }
      const erroPin = validarNovoPin(pinBruto);
      if (erroPin) return NextResponse.json({ ok: false, error: erroPin }, { status: 400 });
      hash = hashStockPin(pinBruto);
    }

    const prof = await buscarProfissional(profissionalId);
    if (!prof) {
      return NextResponse.json({ ok: false, error: 'Profissional não encontrado.' }, { status: 404 });
    }

    await gravarPin(prof, hash);
    return NextResponse.json({ ok: true, stock_pin_definido: Boolean(hash) });
  } catch (err) {
    console.error('[api/admin/estoque/pin] Erro ao definir PIN:', err instanceof Error ? err.message : err);
    return NextResponse.json({ ok: false, error: 'Erro interno ao definir o PIN.' }, { status: 500 });
  }
}
