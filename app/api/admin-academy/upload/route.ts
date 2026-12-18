import { NextResponse } from 'next/server';
import crypto from 'crypto';
import { requireAcademyAuth } from '@/lib/api-auth';
import { supabaseAdmin } from '@/lib/supabase-admin';

/**
 * Upload de imagens da Academy (capas de cursos/cursos VIP/certificados).
 * Único chamador: components/ImageUpload.tsx, que otimiza no cliente e
 * envia WebP (folder: covers | cursos/<id> | cursos/<id>/certificates |
 * cursos-vip/<id>; bucket sempre 'academy-assets'). Não há envio
 * legítimo de vídeo/PDF por esta rota.
 *
 * Segurança (auditoria fase 3), espelhando app/api/admin/upload:
 * - Teto de 5 MB.
 * - Allowlist de extensões de imagem seguras (sem SVG/HTML); o
 *   contentType gravado deriva da extensão validada, nunca do cliente.
 * - Assinatura (magic bytes) conferida contra a extensão, para arquivo
 *   renomeado não passar como imagem.
 * - Bucket fixo em allowlist e pasta sanitizada por segmento.
 * - Erro genérico ao cliente (detalhe só no log do servidor).
 */

const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5MB

const BUCKETS_PERMITIDOS = new Set(['academy-assets']);

const TIPOS_PERMITIDOS: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
};

/** Pasta: até 3 segmentos [a-z0-9-_], sem traversal; fallback 'covers'. */
function sanitizarFolder(raw: unknown): string {
  const segmentos = String(raw || 'covers')
    .split('/')
    .map((s) => s.replace(/[^a-zA-Z0-9_-]/g, ''))
    .filter(Boolean)
    .slice(0, 3)
    .map((s) => s.slice(0, 80));
  return segmentos.length > 0 ? segmentos.join('/') : 'covers';
}

/** Confere a assinatura do arquivo contra a extensão declarada. */
function assinaturaConfere(ext: string, buffer: Buffer): boolean {
  if (buffer.length < 12) return false;
  switch (ext) {
    case 'jpg':
    case 'jpeg':
      return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    case 'png':
      return (
        buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
      );
    case 'gif':
      return buffer.toString('ascii', 0, 4) === 'GIF8';
    case 'webp':
      return (
        buffer.toString('ascii', 0, 4) === 'RIFF' &&
        buffer.toString('ascii', 8, 12) === 'WEBP'
      );
    case 'avif':
      return buffer.toString('ascii', 4, 8) === 'ftyp' && buffer.toString('ascii', 8, 12).startsWith('avif');
    default:
      return false;
  }
}

export async function POST(request: Request) {
  try {
    const auth = await requireAcademyAuth();
    if (auth.error) return auth.error;

    const formData = await request.formData();
    const file = formData.get('file') as File | null;
    const bucket = String(formData.get('bucket') || 'academy-assets');
    const folder = sanitizarFolder(formData.get('folder'));

    if (!file) {
      return NextResponse.json({ error: 'Nenhum arquivo enviado.' }, { status: 400 });
    }

    if (!BUCKETS_PERMITIDOS.has(bucket)) {
      return NextResponse.json({ error: 'Destino de upload inválido.' }, { status: 400 });
    }

    if (file.size > MAX_FILE_SIZE) {
      return NextResponse.json(
        { error: 'Imagem muito grande. O tamanho máximo permitido é 5MB.' },
        { status: 400 }
      );
    }

    const ext = file.name.includes('.')
      ? file.name.split('.').pop()?.toLowerCase() || ''
      : '';
    const contentType = TIPOS_PERMITIDOS[ext];
    if (!contentType) {
      return NextResponse.json(
        { error: 'Envie apenas arquivos de imagem (PNG, JPG, WEBP, GIF, AVIF).' },
        { status: 400 }
      );
    }
    // Se o cliente declarou um tipo, ele precisa bater com a extensão.
    if (file.type && file.type !== contentType) {
      return NextResponse.json(
        { error: 'O tipo do arquivo não confere com a extensão.' },
        { status: 400 }
      );
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    if (!assinaturaConfere(ext, buffer)) {
      return NextResponse.json(
        { error: 'O conteúdo do arquivo não é uma imagem válida.' },
        { status: 400 }
      );
    }

    const uniqueId = crypto.randomBytes(8).toString('hex');
    const fileName = `${folder}/${Date.now()}-${uniqueId}.${ext}`;

    const { data, error } = await supabaseAdmin.storage.from(bucket).upload(fileName, buffer, {
      contentType,
      upsert: false,
    });

    if (error) {
      console.error(
        '[api/admin-academy/upload] Erro no Supabase Storage:',
        error.message
      );
      return NextResponse.json({ error: 'Erro ao fazer upload da imagem.' }, { status: 500 });
    }

    const {
      data: { publicUrl },
    } = supabaseAdmin.storage.from(bucket).getPublicUrl(fileName);

    return NextResponse.json({ url: publicUrl, path: data.path });
  } catch (error) {
    console.error(
      '[api/admin-academy/upload] Erro inesperado:',
      error instanceof Error ? error.message : 'erro desconhecido'
    );
    return NextResponse.json({ error: 'Erro interno no servidor.' }, { status: 500 });
  }
}
