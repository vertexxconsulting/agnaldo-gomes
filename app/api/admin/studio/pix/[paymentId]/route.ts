import { NextResponse } from 'next/server';
import { requireStudioAuth } from '@/lib/api-auth';
import { consultarPagamentoMPServer } from '@/lib/pagamentos-studio-server';

/**
 * Consulta status de um PIX/pagamento do MP — equipe do studio.
 * GET /api/admin/studio/pix/<paymentId> -> { status }
 * O token do MP fica no servidor; `unknown` em qualquer falha.
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ paymentId: string }> },
) {
  const auth = await requireStudioAuth();
  if (auth.error) return auth.error;

  const { paymentId } = await params;
  const result = await consultarPagamentoMPServer(paymentId);
  return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
}
