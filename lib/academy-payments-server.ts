/**
 * Helpers server-side compartilhados do checkout Academy e dos webhooks
 * de pagamento (Asaas/Stripe/Hotmart).
 *
 * Regras que este módulo garante:
 * - Preço sempre vem do banco (`courses.current_price ?? courses.price`,
 *   mesma precedência exibida no catálogo), nunca do cliente e nunca de
 *   fallback inventado.
 * - Cupom é validado no servidor e consumido com CAS (compare-and-swap)
 *   respeitando `max_uses`, somente após o pagamento confirmado.
 * - Matrícula é idempotente; revogação só acontece se não restar outra
 *   compra paga válida do mesmo curso.
 * - Comparação de tokens de webhook em tempo constante.
 *
 * Usar apenas com client service-role (ignora RLS) em rotas de servidor.
 */
import { timingSafeEqual } from 'crypto';

/** Comparação em tempo constante; false se qualquer lado estiver vazio. */
export function timingSafeEqualStr(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

export interface CoursePrice {
  course: Record<string, any>;
  /** Preço de venda em BRL (current_price ?? price). */
  price: number;
}

/**
 * Busca o curso e o preço de venda no banco.
 * Retorna null se o curso não existe; price <= 0 indica curso sem preço
 * configurado (o chamador deve recusar a venda, sem inventar valor).
 */
export async function getCoursePrice(supabase: any, cursoId: string): Promise<CoursePrice | null> {
  const { data: course, error } = await supabase
    .from('courses')
    .select('*')
    .eq('id', cursoId)
    .maybeSingle();
  if (error) throw new Error(`Erro ao buscar curso: ${error.message}`);
  if (!course) return null;

  const current = Number(course.current_price);
  const base = Number(course.price);
  const price = Number.isFinite(current) && current > 0 ? round2(current) : Number.isFinite(base) ? round2(base) : 0;
  return { course, price };
}

export interface CouponValidation {
  ok: boolean;
  error?: string;
  coupon?: Record<string, any>;
  originalPrice: number;
  finalPrice: number;
  discount: number;
  discountLabel?: string;
}

/**
 * Valida um cupom contra o banco (ativo, validade, max_uses, curso) e
 * calcula o preço final a partir do preço real do curso.
 * NÃO consome o cupom — consumo é `consumeCoupon`, após pagamento.
 */
export async function validateCoupon(
  supabase: any,
  codeRaw: string,
  cursoId: string,
  coursePrice: number
): Promise<CouponValidation> {
  const fail = (error: string): CouponValidation => ({
    ok: false,
    error,
    originalPrice: coursePrice,
    finalPrice: coursePrice,
    discount: 0,
  });

  const code = String(codeRaw || '').trim().toUpperCase();
  if (!code) return fail('Cupom não informado.');

  const { data: coupon, error } = await supabase
    .from('coupons')
    .select('*')
    .eq('code', code)
    .eq('active', true)
    .maybeSingle();
  if (error) throw new Error(`Erro ao buscar cupom: ${error.message}`);
  if (!coupon) return fail('Cupom não encontrado ou inválido.');

  const agora = new Date();
  if (coupon.valid_from && agora < new Date(coupon.valid_from)) return fail('Cupom fora da validade.');
  if (coupon.valid_until && agora > new Date(coupon.valid_until)) return fail('Cupom fora da validade.');
  if (coupon.max_uses !== null && coupon.max_uses !== undefined && Number(coupon.used_count ?? 0) >= Number(coupon.max_uses)) {
    return fail('Cupom atingiu o limite de usos.');
  }
  if (coupon.course_id && coupon.course_id !== cursoId) {
    return fail('Este cupom não se aplica a este curso.');
  }

  const discountValue = Number(coupon.discount_value);
  if (!Number.isFinite(discountValue) || discountValue <= 0) return fail('Cupom inválido.');

  let discount: number;
  let discountLabel: string;
  if (coupon.discount_type === 'percent') {
    const pct = Math.min(discountValue, 100);
    discount = round2((coursePrice * pct) / 100);
    discountLabel = `Desconto de ${discountValue}%`;
  } else {
    discount = Math.min(round2(discountValue), coursePrice);
    discountLabel = `Desconto de R$ ${discountValue.toFixed(2)}`;
  }

  return {
    ok: true,
    coupon,
    originalPrice: coursePrice,
    finalPrice: round2(Math.max(0, coursePrice - discount)),
    discount,
    discountLabel,
  };
}

/**
 * Consome 1 uso do cupom respeitando `max_uses`, com CAS sobre
 * `used_count` (a RPC antiga `increment_coupon_used` não existe no
 * schema e `increment_coupon_usage` não respeita o teto).
 * Retorna true se consumiu; false se esgotado/inexistente.
 */
export async function consumeCoupon(supabase: any, codeRaw: string): Promise<boolean> {
  const code = String(codeRaw || '').trim().toUpperCase();
  if (!code) return false;

  for (let attempt = 0; attempt < 5; attempt++) {
    const { data: coupon, error } = await supabase
      .from('coupons')
      .select('id, used_count, max_uses')
      .eq('code', code)
      .maybeSingle();
    if (error) throw new Error(`Erro ao buscar cupom para consumo: ${error.message}`);
    if (!coupon) return false;

    const used = Number(coupon.used_count ?? 0);
    const max = coupon.max_uses === null || coupon.max_uses === undefined ? null : Number(coupon.max_uses);
    if (max !== null && used >= max) return false;

    const { data: updated, error: updateError } = await supabase
      .from('coupons')
      .update({ used_count: used + 1 })
      .eq('id', coupon.id)
      .eq('used_count', used)
      .select('id');
    if (updateError) throw new Error(`Erro ao consumir cupom: ${updateError.message}`);
    if (updated && updated.length > 0) return true;
    // Outro processo mexeu no contador entre a leitura e a escrita: relê.
  }
  return false;
}

/** Matrícula idempotente em course_enrollments. Lança em erro real. */
export async function enrollStudent(supabase: any, userId: string, cursoId: string): Promise<void> {
  const { data: existing, error: selectError } = await supabase
    .from('course_enrollments')
    .select('id')
    .eq('user_id', userId)
    .eq('course_id', cursoId)
    .maybeSingle();
  if (selectError) throw new Error(`Erro ao verificar matrícula: ${selectError.message}`);
  if (existing) return;

  const { error } = await supabase.from('course_enrollments').insert({
    user_id: userId,
    course_id: cursoId,
    enrolled_at: new Date().toISOString(),
  });
  // 23505 = unique_violation: corrida com outro webhook, matrícula já existe.
  if (error && error.code !== '23505') {
    throw new Error(`Erro ao matricular aluno: ${error.message}`);
  }
}

export async function isEnrolled(supabase: any, userId: string, cursoId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('course_enrollments')
    .select('id')
    .eq('user_id', userId)
    .eq('course_id', cursoId)
    .maybeSingle();
  if (error) throw new Error(`Erro ao verificar matrícula: ${error.message}`);
  return Boolean(data);
}

/**
 * Revoga a matrícula somente se não houver outra compra paga válida
 * (payment_records status='paid') do mesmo aluno no mesmo curso.
 * Retorna true se a matrícula foi removida (ou já não existia sem
 * outra compra válida).
 */
export async function revokeEnrollmentIfNoOtherPaid(
  supabase: any,
  userId: string,
  cursoId: string
): Promise<boolean> {
  const { data: otherPaid, error } = await supabase
    .from('payment_records')
    .select('id')
    .eq('user_id', userId)
    .eq('course_id', cursoId)
    .eq('status', 'paid')
    .limit(1);
  if (error) throw new Error(`Erro ao verificar outras compras: ${error.message}`);
  if (otherPaid && otherPaid.length > 0) return false;

  const { error: deleteError } = await supabase
    .from('course_enrollments')
    .delete()
    .eq('user_id', userId)
    .eq('course_id', cursoId);
  if (deleteError) throw new Error(`Erro ao revogar matrícula: ${deleteError.message}`);
  return true;
}

/** Valida CPF (11 dígitos + dígitos verificadores) ou CNPJ (14 dígitos). */
export function isValidCpfCnpj(raw: string | null | undefined): boolean {
  const digits = String(raw || '').replace(/\D/g, '');
  if (/^(\d)\1+$/.test(digits)) return false;
  if (digits.length === 14) return true; // CNPJ: formato apenas (uso raro p/ aluno)
  if (digits.length !== 11) return false;
  const check = (len: number) => {
    let sum = 0;
    for (let i = 0; i < len; i++) sum += Number(digits[i]) * (len + 1 - i);
    const rest = (sum * 10) % 11;
    return (rest === 10 ? 0 : rest) === Number(digits[len]);
  };
  return check(9) && check(10);
}

export function onlyDigits(raw: string | null | undefined): string {
  return String(raw || '').replace(/\D/g, '');
}
