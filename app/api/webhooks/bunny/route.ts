import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { timingSafeEqualStr } from '@/lib/academy-payments-server';

/**
 * Webhook do Bunny Stream (status/duração de vídeo das aulas).
 *
 * Segurança (auditoria fase 2): o Bunny Stream não assina webhooks
 * (não há HMAC no mecanismo atual), então a defesa é em camadas:
 * 1. Segredo opcional `BUNNY_WEBHOOK_SECRET`: se configurado, exige
 *    header `x-bunny-webhook-secret` ou `?secret=` na URL cadastrada
 *    no painel do Bunny (comparação em tempo constante).
 * 2. Reconsulta na API do Bunny quando `BUNNY_API_KEY` +
 *    `BUNNY_STREAM_LIBRARY_ID` estão configurados: status e duração
 *    usados são os da API, não os do payload; vídeo inexistente na
 *    biblioteca é ignorado.
 * 3. Payload validado e efeito restrito: GUID em formato seguro (sem
 *    curingas de LIKE), status conhecido, duração limitada, e a única
 *    escrita possível é preencher `lessons.duration_minutes` quando
 *    está vazio, em aula que já referencia esse GUID.
 */

// Status do Bunny Stream
// 0: Queued, 1: Processing, 2: Encoding, 3: Finished, 4: Resolution Finished, 5: Failed
const STATUS_DESCRICAO: Record<number, string> = {
  0: 'Na Fila',
  1: 'Processando',
  2: 'Codificando',
  3: 'Concluído (Pronto)',
  4: 'Resoluções Geradas',
  5: 'Falha na Codificação',
  6: 'Upload Iniciado',
  7: 'Falha no Upload',
  8: 'Upload Concluído',
};

const GUID_RE = /^[A-Za-z0-9-]{8,64}$/;
const MAX_DURATION_SEC = 24 * 60 * 60;

export async function GET() {
  return NextResponse.json({ status: 'online' });
}

export async function POST(req: NextRequest) {
  // 1. Segredo opcional (fail-closed quando configurado).
  const webhookSecret = process.env.BUNNY_WEBHOOK_SECRET;
  if (webhookSecret) {
    const provided =
      req.headers.get('x-bunny-webhook-secret') || req.nextUrl.searchParams.get('secret');
    if (!timingSafeEqualStr(provided, webhookSecret)) {
      console.warn('[bunny-webhook] Segredo inválido; recusando.');
      return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
    }
  }

  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Body inválido' }, { status: 400 });
  }

  const videoGuid = String(body?.VideoGuid || body?.videoGuid || body?.guid || '');
  if (!GUID_RE.test(videoGuid)) {
    return NextResponse.json({ error: 'VideoGuid ausente ou inválido' }, { status: 400 });
  }

  const libraryIdPayload = body?.VideoLibraryId ?? body?.videoLibraryId;
  const libraryIdEnv = process.env.BUNNY_STREAM_LIBRARY_ID;
  if (
    libraryIdEnv &&
    libraryIdPayload !== undefined &&
    libraryIdPayload !== null &&
    String(libraryIdPayload) !== String(libraryIdEnv)
  ) {
    console.warn(`[bunny-webhook] VideoLibraryId divergente (${libraryIdPayload}); ignorando.`);
    return NextResponse.json({ received: true, ignored: true, reason: 'library_mismatch' });
  }

  let status = Number(body?.Status ?? body?.status);
  let durationSec = Number(body?.Duration ?? body?.duration ?? 0);
  if (!Number.isInteger(status) || !(status in STATUS_DESCRICAO)) {
    return NextResponse.json({ error: 'Status inválido' }, { status: 400 });
  }
  if (!Number.isFinite(durationSec) || durationSec < 0 || durationSec > MAX_DURATION_SEC) {
    return NextResponse.json({ error: 'Duração inválida' }, { status: 400 });
  }

  // 2. Reconsulta na API do Bunny (fonte da verdade) quando configurada.
  const bunnyApiKey = process.env.BUNNY_API_KEY;
  if (bunnyApiKey && libraryIdEnv) {
    try {
      const res = await fetch(
        `https://video.bunnycdn.com/library/${encodeURIComponent(libraryIdEnv)}/videos/${encodeURIComponent(videoGuid)}`,
        { headers: { AccessKey: bunnyApiKey, accept: 'application/json' } }
      );
      if (res.status === 404) {
        console.warn(`[bunny-webhook] Vídeo ${videoGuid} não existe na biblioteca; ignorando.`);
        return NextResponse.json({ received: true, ignored: true, reason: 'video_not_found' });
      }
      if (!res.ok) {
        console.error(`[bunny-webhook] API do Bunny respondeu HTTP ${res.status} na reconsulta.`);
        return NextResponse.json({ error: 'Falha ao reconsultar vídeo' }, { status: 502 });
      }
      const video = await res.json();
      if (Number.isInteger(Number(video?.status))) status = Number(video.status);
      const apiDuration = Number(video?.length ?? 0);
      if (Number.isFinite(apiDuration) && apiDuration >= 0 && apiDuration <= MAX_DURATION_SEC) {
        durationSec = apiDuration;
      }
    } catch (err) {
      console.error('[bunny-webhook] Falha ao reconsultar vídeo no Bunny:', err);
      return NextResponse.json({ error: 'Falha ao reconsultar vídeo' }, { status: 502 });
    }
  }

  console.log(
    `[bunny-webhook] Vídeo ${videoGuid} | Status: ${status} (${STATUS_DESCRICAO[status]}) | Duração: ${durationSec}s`
  );

  // 3. Efeito restrito: só preencher duração vazia de aula conhecida.
  if ((status === 3 || status === 4) && durationSec > 0) {
    const duracaoMinutos = Math.max(1, Math.round(durationSec / 60));
    const supabase = await getSupabaseServiceClient();

    const { data: aulas, error: searchError } = await supabase
      .from('lessons')
      .select('id, title, duration_minutes, video_url')
      .ilike('video_url', `%${videoGuid}%`);
    if (searchError) {
      console.error('[bunny-webhook] Erro ao buscar aulas:', searchError);
      return NextResponse.json({ error: 'Erro interno' }, { status: 500 });
    }

    for (const aula of aulas || []) {
      if (!aula.duration_minutes || aula.duration_minutes === 0) {
        const { error: updateError } = await supabase
          .from('lessons')
          .update({ duration_minutes: duracaoMinutos })
          .eq('id', aula.id)
          .or('duration_minutes.is.null,duration_minutes.eq.0');
        if (updateError) {
          console.error('[bunny-webhook] Erro ao atualizar duração:', updateError);
          return NextResponse.json({ error: 'Erro interno' }, { status: 500 });
        }
        console.log(
          `[bunny-webhook] Duração da aula "${aula.title}" atualizada para ${duracaoMinutos} min.`
        );
      }
    }
  }

  return NextResponse.json({
    success: true,
    received: {
      videoGuid,
      status: STATUS_DESCRICAO[status],
      durationSeconds: durationSec,
    },
  });
}
