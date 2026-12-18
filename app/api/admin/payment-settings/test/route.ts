import { NextResponse } from 'next/server';
import { requireAdminAuth } from '@/lib/api-auth';
import { rateLimit } from '@/lib/rate-limit';
import { testPaymentCredentialServer } from '@/lib/payment-settings-server';
import type { PaymentProvider } from '@/lib/payment-settings';

/**
 * Testa a credencial JÁ SALVA (env primeiro, senão tabela) no servidor.
 * Body: { provider: 'mercado_pago' | 'stripe' }
 * Nenhum segredo é recebido do cliente nem devolvido na resposta —
 * substitui o fluxo de colar token no navegador para testar.
 */
export async function POST(req: Request) {
  const auth = await requireAdminAuth();
  if (auth.error) return auth.error;

  const rl = rateLimit(auth.user?.id ?? 'admin', {
    maxRequests: 10,
    windowMs: 60_000,
    keyPrefix: 'payment-settings-test',
  });
  if (!rl.allowed) {
    return NextResponse.json(
      { ok: false, error: 'Muitas requisições. Tente novamente em um minuto.' },
      { status: 429 },
    );
  }

  let body: { provider?: unknown };
  try {
    body = (await req.json()) as { provider?: unknown };
  } catch {
    return NextResponse.json({ ok: false, error: 'Body inválido' }, { status: 400 });
  }

  const provider = body.provider as PaymentProvider;
  if (provider !== 'mercado_pago' && provider !== 'stripe') {
    return NextResponse.json({ ok: false, error: 'Provider inválido' }, { status: 400 });
  }

  try {
    const result = await testPaymentCredentialServer(provider);
    return NextResponse.json(result, {
      status: result.ok ? 200 : 400,
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    console.error(
      '[payment-settings/test] Falha no teste:',
      err instanceof Error ? err.message : err,
    );
    return NextResponse.json(
      { ok: false, error: 'Falha ao testar a credencial salva.' },
      { status: 500 },
    );
  }
}
