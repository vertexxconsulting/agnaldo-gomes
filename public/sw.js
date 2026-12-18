/**
 * Service Worker mínimo e seguro do Studio Agnaldo Gomes.
 *
 * Regra de ouro: NENHUMA página e NENHUMA resposta de API são cacheadas.
 * O app tem área autenticada (admin, aluno, secretaria) — guardar HTML/RSC
 * no cache serviria dado de um usuário/sessão para outro no mesmo aparelho
 * e mostraria agenda/caixa velhos como se fossem atuais.
 *
 * O que ele faz, e só isso:
 *  1. Assets versionados do Next (`/_next/static/*`, nome com hash =
 *     imutável) e os ícones do PWA: cache-first.
 *  2. Navegação sem rede: cai na página /offline (precacheada no install).
 *     Se nem ela estiver no cache (ex.: subdomínio onde /offline não
 *     responde), devolve um HTML offline mínimo embutido aqui.
 *  3. Todo o resto (páginas, /api/*, manifest, imagens externas, RSC):
 *     rede direto, sem tocar no cache.
 *
 * Atualização: quem registra é components/PWAInstallPrompt.tsx, que envia
 * postMessage('skipWaiting') quando há SW novo — por isso o listener abaixo
 * aceita essa string (e o formato { type: 'SKIP_WAITING' }).
 * Ao mudar este arquivo, suba a VERSION para limpar caches antigos.
 */

const VERSION = 'ag-v1';
const STATIC_CACHE = `ag-static-${VERSION}`;
const OFFLINE_URL = '/offline';
const PRECACHE = [OFFLINE_URL, '/icon-192x192.png', '/icon-512x512.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(STATIC_CACHE);
      // Um a um, sem derrubar a instalação se algum falhar (ex.: /offline
      // reescrito pelo proxy em subdomínio): o fallback embutido cobre.
      await Promise.allSettled(PRECACHE.map((url) => cache.add(url)));
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const nomes = await caches.keys();
      await Promise.all(
        nomes.filter((nome) => nome !== STATIC_CACHE).map((nome) => caches.delete(nome)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'skipWaiting' || event.data?.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

function htmlOfflineEmbutido() {
  return new Response(
    '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<title>Sem conexão | Studio Agnaldo Gomes</title></head>' +
      '<body style="font-family:system-ui,sans-serif;background:#faf8f3;color:#1d1b18;' +
      'display:flex;align-items:center;justify-content:center;min-height:100dvh;margin:0;padding:1.5rem;text-align:center">' +
      '<div><h1 style="font-size:1.4rem">Você está offline</h1>' +
      '<p style="color:#6b7280">Verifique sua conexão e tente novamente.</p>' +
      '<button onclick="location.reload()" style="background:#D4AF37;color:#fff;border:none;' +
      'border-radius:14px;padding:.85rem 1.75rem;font-weight:600;cursor:pointer">Tentar novamente</button>' +
      '</div></body></html>',
    { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
  );
}

async function navegacaoComFallbackOffline(request) {
  try {
    // Rede primeiro, sempre: página nunca vem do cache.
    return await fetch(request);
  } catch {
    const cache = await caches.open(STATIC_CACHE);
    const offline = await cache.match(OFFLINE_URL);
    return offline || htmlOfflineEmbutido();
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(STATIC_CACHE);
  const emCache = await cache.match(request);
  if (emCache) return emCache;
  const resposta = await fetch(request);
  // Só guarda sucesso da mesma origem (asset com hash é imutável).
  if (resposta.ok && resposta.type === 'basic') {
    cache.put(request, resposta.clone());
  }
  return resposta;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // externo: rede direto

  // API e manifest dinâmico: nunca cachear.
  if (url.pathname.startsWith('/api/') || url.pathname === '/manifest.webmanifest') return;

  if (request.mode === 'navigate') {
    event.respondWith(navegacaoComFallbackOffline(request));
    return;
  }

  const assetVersionado = url.pathname.startsWith('/_next/static/');
  const iconePwa = url.pathname === '/icon-192x192.png' || url.pathname === '/icon-512x512.png';
  if (assetVersionado || iconePwa) {
    event.respondWith(cacheFirst(request));
  }
  // Qualquer outra coisa (RSC, imagens, fontes de terceiros): rede direto.
});
