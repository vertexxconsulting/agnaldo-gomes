import { NextRequest, NextResponse } from 'next/server';
import { createHash } from 'crypto';
import { requireAcademyAuth } from '@/lib/api-auth';

export async function POST(req: NextRequest) {
  const admin = await requireAcademyAuth();
  if (admin.error) return admin.error;

  try {
    const { title } = await req.json();

    const libraryId = process.env.BUNNY_STREAM_LIBRARY_ID;
    const apiKey = process.env.BUNNY_API_KEY;

    if (!libraryId || !apiKey) {
      return NextResponse.json({ error: 'Integração Bunny não configurada nas variáveis de ambiente' }, { status: 400 });
    }

    const options = {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        AccessKey: apiKey
      },
      body: JSON.stringify({ title: title || 'Novo Vídeo Academy' })
    };

    const response = await fetch(`https://video.bunnycdn.com/library/${libraryId}/videos`, options);

    if (!response.ok) {
      const errText = await response.text();
      console.error('Bunny API Error:', errText);
      return NextResponse.json({ error: 'Erro ao criar vídeo no Bunny: ' + errText }, { status: response.status });
    }

    const data = await response.json();

    // NUNCA devolver a BUNNY_API_KEY ao navegador. Para o upload direto
    // browser -> Bunny, devolvemos a assinatura TUS de curta duração
    // (SHA256(libraryId + apiKey + expiration + videoId)), válida só para
    // este vídeo. O front deve enviar via TUS para
    // https://video.bunnycdn.com/tusupload com os headers
    // AuthorizationSignature, AuthorizationExpire, VideoId e LibraryId.
    const authorizationExpire = Math.floor(Date.now() / 1000) + 3600; // 1h
    const authorizationSignature = createHash('sha256')
      .update(`${libraryId}${apiKey}${authorizationExpire}${data.guid}`)
      .digest('hex');

    return NextResponse.json({
      guid: data.guid,
      libraryId,
      tus: {
        endpoint: 'https://video.bunnycdn.com/tusupload',
        authorizationSignature,
        authorizationExpire,
      },
    });

  } catch (error: any) {
    console.error('Erro na API Bunny Create Video:', error);
    return NextResponse.json({ error: 'Erro interno' }, { status: 500 });
  }
}
