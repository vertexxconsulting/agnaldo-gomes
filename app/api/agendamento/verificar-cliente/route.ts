import { NextResponse } from 'next/server';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { buscarClientePorTelefone } from '@/lib/crm-sync';
import { isOriginPermitida } from '@/lib/public-origin';
import { rateLimitAll, getClientIp, getRateLimitHeaders } from '@/lib/rate-limit';

/**
 * Verificação pública de cliente por telefone (fase 3 — PII).
 *
 * Resposta de sucesso contém SOMENTE:
 *   { found: boolean, primeiroNomeMascarado?: string }
 * Máscara escolhida: primeiro nome + inicial do último sobrenome
 * (ex.: "Maria C."). Nunca retorna id, nome completo, telefone,
 * e-mail, CPF ou endereço — antes retornava tudo, permitindo a
 * qualquer pessoa enumerar telefones e coletar PII dos clientes.
 *
 * Proteções: Origin por igualdade de host (sem Origin = 403) e
 * rate limit 10/min por IP + 5/min por IP+telefone (429 com headers).
 * Erro interno = mensagem genérica, sem detalhe do Supabase.
 */
function mascararNome(nome: string | null | undefined): string | undefined {
  const partes = String(nome || '').trim().split(/\s+/).filter(Boolean);
  if (partes.length === 0) return undefined;
  const primeiro = partes[0].charAt(0).toUpperCase() + partes[0].slice(1).toLowerCase();
  if (partes.length === 1) return primeiro;
  const inicialSobrenome = partes[partes.length - 1].charAt(0).toUpperCase();
  return `${primeiro} ${inicialSobrenome}.`;
}

/** Normaliza (remove DDI 55) e valida formato BR: DDD + 8/9 dígitos. */
function normalizarEValidarTelefone(telefone: unknown): string | null {
  if (typeof telefone !== 'string') return null;
  let clean = telefone.replace(/\D/g, '');
  if (clean.startsWith('55') && (clean.length === 12 || clean.length === 13)) {
    clean = clean.slice(2);
  }
  if (clean.length !== 10 && clean.length !== 11) return null;
  if (!/^[1-9][0-9]/.test(clean)) return null; // DDD válido
  if (clean.length === 11 && clean[2] !== '9') return null; // celular com 9º dígito
  return clean;
}

export async function POST(req: Request) {
  if (!isOriginPermitida(req)) {
    return NextResponse.json({ found: false, error: 'Origem não permitida' }, { status: 403 });
  }

  try {
    const body = await req.json().catch(() => null);
    const telefone = normalizarEValidarTelefone(body?.telefone);
    if (!telefone) {
      return NextResponse.json({ found: false, error: 'Telefone inválido' }, { status: 400 });
    }

    const ip = getClientIp(req);
    const limite = rateLimitAll([
      { identifier: ip, config: { maxRequests: 10, windowMs: 60_000, keyPrefix: 'verificar-cliente:ip' } },
      { identifier: `${ip}:${telefone}`, config: { maxRequests: 5, windowMs: 60_000, keyPrefix: 'verificar-cliente:ip-tel' } },
    ]);
    if (!limite.allowed) {
      return NextResponse.json(
        { found: false, error: 'Muitas tentativas. Aguarde um minuto e tente de novo.' },
        { status: 429, headers: getRateLimitHeaders(limite) }
      );
    }

    const supabase = await getSupabaseServiceClient();
    if (!supabase) {
      console.warn('[verificar-cliente] Supabase service client indisponível.');
      return NextResponse.json({ found: false, error: 'Serviço indisponível no momento.' }, { status: 500 });
    }

    const cliente = await buscarClientePorTelefone(supabase, telefone);
    if (!cliente) {
      return NextResponse.json({ found: false });
    }

    const primeiroNomeMascarado = mascararNome(cliente.name);
    return NextResponse.json({
      found: true,
      ...(primeiroNomeMascarado ? { primeiroNomeMascarado } : {}),
    });
  } catch (err) {
    console.error('[verificar-cliente] Erro ao verificar telefone:', err);
    return NextResponse.json({ found: false, error: 'Erro interno. Tente novamente.' }, { status: 500 });
  }
}
