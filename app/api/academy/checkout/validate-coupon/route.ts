import { NextResponse } from 'next/server';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { rateLimit, getRateLimitHeaders } from '@/lib/rate-limit';
import { getCoursePrice, validateCoupon } from '@/lib/academy-payments-server';

/**
 * Prévia de cupom do checkout Academy.
 * Preço original e final são calculados no servidor a partir do preço
 * real do curso no banco (antes `coursePrice` era 0 e o preço final
 * saía zerado). Não consome o cupom — consumo só após pagamento.
 * Rate limit por IP contra enumeração de códigos.
 */
export async function POST(req: Request) {
  const ip =
    req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    req.headers.get('x-real-ip') ||
    'unknown';

  const rlResult = rateLimit(ip, { maxRequests: 10, windowMs: 60_000, keyPrefix: 'validate-coupon' });
  const headers = getRateLimitHeaders(rlResult);
  if (!rlResult.allowed) {
    return NextResponse.json(
      { valid: false, error: 'Muitas tentativas. Aguarde um minuto.' },
      { status: 429, headers }
    );
  }

  try {
    const { code, courseId, cursoId } = (await req.json().catch(() => ({}))) as {
      code?: string;
      courseId?: string;
      cursoId?: string;
    };
    const idCurso = String(courseId ?? cursoId ?? '').trim();
    if (!code || typeof code !== 'string' || !idCurso) {
      return NextResponse.json(
        { valid: false, error: 'Cupom ou curso não informado.' },
        { status: 400, headers }
      );
    }

    const supabase = await getSupabaseServiceClient();

    const coursePrice = await getCoursePrice(supabase, idCurso);
    if (!coursePrice || coursePrice.price <= 0) {
      return NextResponse.json(
        { valid: false, error: 'Curso não encontrado ou sem preço configurado.' },
        { status: 404, headers }
      );
    }

    const validation = await validateCoupon(supabase, code, idCurso, coursePrice.price);
    if (!validation.ok) {
      return NextResponse.json(
        { valid: false, error: validation.error || 'Cupom inválido.' },
        { status: 400, headers }
      );
    }

    return NextResponse.json(
      {
        valid: true,
        couponId: validation.coupon?.id,
        finalPrice: validation.finalPrice,
        discount: validation.discount,
        discountLabel: validation.discountLabel,
        originalPrice: validation.originalPrice,
      },
      { headers }
    );
  } catch (err) {
    console.error('[api/academy/checkout/validate-coupon]', err);
    return NextResponse.json(
      { valid: false, error: 'Erro interno ao validar cupom.' },
      { status: 500, headers }
    );
  }
}
