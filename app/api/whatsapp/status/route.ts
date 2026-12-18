import { NextResponse } from 'next/server';
import { requireAdminAuth } from '@/lib/api-auth';

const API_URL = process.env.EVOLUTION_API_URL;
const API_KEY = process.env.EVOLUTION_API_KEY;

export async function GET(request: Request) {
  try {
    // Somente sessão admin: o QR Code conecta o WhatsApp do salão.
    const auth = await requireAdminAuth();
    if (auth.error) return auth.error;

    if (!API_URL || !API_KEY) {
      return NextResponse.json({ configured: false, state: 'disconnected', error: 'Evolution API não configurada no .env' }, { status: 200 });
    }

    const { searchParams } = new URL(request.url);
    const instanceName = searchParams.get('instanceName');

    if (!instanceName) {
      return NextResponse.json({ error: 'Nome da instância é obrigatório' }, { status: 400 });
    }

    // Tentar pegar o status da conexão
    const statusResponse = await fetch(`${API_URL}/instance/connectionState/${instanceName}`, {
      method: 'GET',
      headers: {
        'apikey': API_KEY,
      },
    });

    if (!statusResponse.ok) {
      if (statusResponse.status === 404) {
        return NextResponse.json({ state: 'not_found' });
      }
      const data = await statusResponse.json();
      return NextResponse.json({ error: data.response?.message || 'Erro ao buscar status' }, { status: statusResponse.status });
    }

    const statusData = await statusResponse.json();
    const state = statusData.instance?.state || 'unknown';

    let qrcodeBase64 = null;

    // Se estiver conectando ou fechado aguardando ler QR code, busca o QR code
    if (state === 'connecting' || state === 'close') {
      try {
        const qrResponse = await fetch(`${API_URL}/instance/connect/${instanceName}`, {
          method: 'GET',
          headers: {
            'apikey': API_KEY,
          },
        });
        
        if (qrResponse.ok) {
          const qrData = await qrResponse.json();
          let b64 = qrData.base64 || qrData.qrcode?.base64 || null;
          if (b64 && !b64.startsWith('data:image')) {
            b64 = `data:image/png;base64,${b64}`;
          }
          qrcodeBase64 = b64;
        }
      } catch (e) {
        console.error('Erro ao buscar QR code:', e);
      }
    }

    return NextResponse.json({
      state,
      qrcodeBase64
    });

  } catch (error) {
    console.error('Erro no GET /api/whatsapp/status:', error);
    return NextResponse.json({ error: 'Erro interno do servidor' }, { status: 500 });
  }
}
