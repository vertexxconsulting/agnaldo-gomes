import { NextRequest } from 'next/server';
import { POST as handleStripeWebhook } from '@/app/api/webhooks/stripe/route';

/**
 * Rota LEGADA do webhook do Stripe — aposentada/unificada.
 *
 * Antes ela esperava metadata (`cursoId`, `emailAluno`, `cupom_code`)
 * que nenhum checkout gerava e era a única que consumia cupom; o
 * fluxo real (metadata `sistema=academy-ag`, `curso_id`, `cupom_code`/
 * `cupom_used`) sempre caiu no webhook principal sem consumir cupom.
 *
 * Agora ela apenas DELEGA para o handler principal
 * (`/api/webhooks/stripe`), que valida assinatura, exige
 * `payment_status=paid`, consome o cupom e trata reembolso. Assim,
 * se o painel do Stripe ainda apontar para esta URL, quem já paga
 * continua sendo matriculado — e se os dois endpoints estiverem
 * registrados, a idempotência por evento evita processamento duplo.
 *
 * Ação recomendada em produção: remover este endpoint do painel do
 * Stripe e manter só `/api/webhooks/stripe` (mesmo STRIPE_WEBHOOK_SECRET
 * se for o mesmo endpoint; endpoints distintos têm secrets distintos).
 */
export async function POST(req: NextRequest) {
  return handleStripeWebhook(req);
}
