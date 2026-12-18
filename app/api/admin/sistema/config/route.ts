import { NextResponse } from 'next/server';
import { requireAuth } from '@/lib/api-auth';

export async function GET() {
  const auth = await requireAuth(['studio_admin']);
  if (auth.error) return auth.error;
  return NextResponse.json({
    instance: process.env.EVOLUTION_INSTANCE || 'agnaldo',
    apiUrl: process.env.EVOLUTION_API_URL ? 'Configurada' : '',
  });
}

export async function POST(request: Request) {
  const auth = await requireAuth(['studio_admin']);
  if (auth.error) return auth.error;
  try {
    const { instance } = await request.json();
    return NextResponse.json({ ok: true, instance: instance || 'agnaldo' });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

