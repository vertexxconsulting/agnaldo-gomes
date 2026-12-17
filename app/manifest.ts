import { MetadataRoute } from 'next';
import { headers } from 'next/headers';
import { buildManifestForUrl } from '@/lib/pwa-manifest';

export const dynamic = 'force-dynamic';

/**
 * Manifest dinâmico — detecta a URL/seção do referer para instalar exatamente a página
 * e o contexto corretos (Home, Admin, Academy, Loja ou Agendamento).
 * Nunca força /agendamento quando solicitado a partir de outras páginas.
 */
export default async function manifest(): Promise<MetadataRoute.Manifest> {
  let targetPath = '/';
  let targetHost: string | null = null;
  try {
    const headersList = await headers();
    targetHost = headersList.get('host');
    const referer = headersList.get('referer');
    if (referer) {
      const url = new URL(referer);
      targetPath = url.pathname + (url.search || '');
      targetHost = url.host || targetHost;
    }
  } catch {}

  return buildManifestForUrl(targetPath, targetHost) as MetadataRoute.Manifest;
}
