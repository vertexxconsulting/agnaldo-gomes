import { NextResponse } from 'next/server';
import { requireLojaAuth } from '@/lib/api-auth';

export async function GET() {
  const auth = await requireLojaAuth();
  if (auth.error) return auth.error;
  return NextResponse.json({
    asaasConfigured: !!process.env.ASAAS_API_KEY,
    meConfigured: !!process.env.MELHOR_ENVIO_TOKEN
  });
}
