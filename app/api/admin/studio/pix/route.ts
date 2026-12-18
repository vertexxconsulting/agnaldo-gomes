import { NextResponse } from 'next/server';
import { requireModulePermission } from '@/lib/api-auth';
import { rateLimit } from '@/lib/rate-limit';
import {
  consultarPagamentoMPServer,
  criarPixMercadoPagoServer,
  getMPConfigServer,
} from '@/lib/pagamentos-studio-server';

/**
 * PIX do Studio (Mercado Pago) — equipe do studio, token só no servidor.
 *
 * GET  /api/admin/studio/pix                 -> { ativo, configured }
 * GET  /api/admin/studio/pix?paymentId=<id>  -> { status }
 * POST /api/admin/studio/pix { valor, descricao }
 *      -> { qrcode_base64, copia_e_cola, transaction_id, real }
 *
 * É a rota que a tela de noivas usa via `lib/pagamentos-studio.ts`;
 * a chamada à api.mercadopago.com com Bearer acontece aqui dentro.
 */

const MAX_VALOR_PIX = 50_000;

export async function GET(req: Request) {
  const auth = await requireModulePermission('pagamentos', 'read');
  if (auth.error) return auth.error;

  const paymentId = new URL(req.url).searchParams.get('paymentId');
  if (paymentId) {
    const result = await consultarPagamentoMPServer(paymentId);
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  }

  const cfg = await getMPConfigServer();
  return NextResponse.json(
    { ativo: cfg.ativo, configured: Boolean(cfg.accessToken) },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}

export async function POST(req: Request) {
  const auth = await requireModulePermission('pagamentos', 'write');
  if (auth.error) return auth.error;

  const rl = rateLimit(auth.user?.id ?? 'studio', {
    maxRequests: 20,
    windowMs: 60_000,
    keyPrefix: 'studio-pix-post',
  });
  if (!rl.allowed) {
    return NextResponse.json(
      { error: 'Muitas requisições. Tente novamente em um minuto.' },
      { status: 429 },
    );
  }

  let body: { valor?: unknown; descricao?: unknown };
  try {
    body = (await req.json()) as { valor?: unknown; descricao?: unknown };
  } catch {
    return NextResponse.json({ error: 'Body inválido' }, { status: 400 });
  }

  const valor = Number(body.valor);
  if (!Number.isFinite(valor) || valor <= 0 || valor > MAX_VALOR_PIX) {
    return NextResponse.json({ error: 'Valor inválido' }, { status: 400 });
  }
  const descricao = String(body.descricao ?? 'Pagamento Studio').slice(0, 124);

  try {
    const pix = await criarPixMercadoPagoServer(valor, descricao);
    return NextResponse.json(pix, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Falha ao gerar PIX';
    const status = message.includes('não configurado') ? 503 : 502;
    return NextResponse.json({ error: message }, { status });
  }
}
