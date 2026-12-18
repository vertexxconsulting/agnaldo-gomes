import { NextResponse } from 'next/server';
import { verificarStatusWhatsApp } from '@/lib/evolution';
import { requireAuth } from '@/lib/api-auth';

export async function GET() {
  const auth = await requireAuth(['studio_admin', 'studio_secretaria', 'academy_admin', 'loja_admin']);
  if (auth.error) return auth.error;
  const wa = await verificarStatusWhatsApp();

  const status = {
    mercadoPago: !!process.env.MERCADO_PAGO_ACCESS_TOKEN,
    stripe: !!process.env.STRIPE_SECRET_KEY,
    evolutionApi: wa.online,
    whatsappConnected: wa.conectado,
    whatsappState: wa.state, // 'open' | 'connecting' | 'close' | 'not_found' | 'offline'
  };

  return NextResponse.json(status);
}
