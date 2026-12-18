import type { NextConfig } from "next";

/**
 * CSP em modo Report-Only (fase 7): a política abaixo descreve o que o app
 * realmente usa hoje, mas ainda NÃO bloqueia nada — só gera relatório de
 * violação no console do navegador. Motivos para não ligar enforcing já:
 *  1. O Next injeta scripts inline de hidratação; sem nonce (exige mexer no
 *     proxy.ts) seria preciso 'unsafe-inline' em script-src, o que anula a
 *     maior parte da proteção contra XSS.
 *  2. Há iframes com URL cadastrada no banco (video_url da aula/Vimeo/Bunny/
 *     YouTube) e imagens com host vindo do banco — host fora da lista
 *     quebraria aula/produto em produção sem aviso prévio.
 * Caminho para enforcing: (a) coletar violações por ~2 semanas (criar rota
 * /api/csp-report e apontar report-uri/report-to para ela); (b) gerar nonce
 * por requisição no proxy.ts e trocar 'unsafe-inline' por 'nonce-...';
 * (c) auditar os hosts reais de imagem/vídeo no banco; (d) renomear o header
 * para Content-Security-Policy. WhatsApp/Evolution e demais APIs de servidor
 * não entram: CSP só governa o navegador.
 */
const contentSecurityPolicyReportOnly = [
  "default-src 'self'",
  // Next (hidratação inline) + Stripe.js; sem 'unsafe-eval' (dev pode acusar).
  "script-src 'self' 'unsafe-inline' https://js.stripe.com",
  // Tailwind/framer-motion usam style inline; fontes do Google via CSS, se houver.
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  // Hosts de imagem encontrados no código (unsplash, mlstatic, storage do
  // Supabase, pravatar/placeholder de avatar e capa). Host novo vindo do
  // banco aparece como violação no relatório antes de virar bloqueio.
  "img-src 'self' data: blob: https://images.unsplash.com https://*.mlstatic.com https://*.supabase.co https://i.pravatar.cc https://via.placeholder.com",
  // Supabase (REST/Auth/Realtime), Stripe, ViaCEP (fetch no cliente).
  "connect-src 'self' https://*.supabase.co wss://*.supabase.co https://api.stripe.com https://viacep.com.br",
  // Players embutidos (Vimeo, YouTube, Bunny) + mapa do rodapé + Stripe.
  "frame-src https://player.vimeo.com https://www.youtube.com https://www.youtube-nocookie.com https://iframe.mediadelivery.net https://video.bunnycdn.com https://www.google.com https://js.stripe.com https://hooks.stripe.com",
  "media-src 'self' blob: https://*.bunnycdn.com https://*.mediadelivery.net",
  // Service worker do PWA.
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  // Checkout por redirecionamento (Stripe/Hotmart/Mercado Pago).
  "form-action 'self' https://buy.stripe.com https://pay.hotmart.com https://*.mercadopago.com.br https://*.mercadopago.com",
  "frame-ancestors 'none'",
].join('; ');

const nextConfig: NextConfig = {
  images: {
    // Otimização MANTIDA DESLIGADA de propósito (fase 7): vários next/image
    // recebem src dinâmico do banco (foto do profissional, capa de curso,
    // imagem de produto importada do ML). Com a otimização ligada, host fora
    // de remotePatterns lança erro em runtime e derruba a renderização da
    // página — e não dá para auditar daqui todos os hosts já gravados no
    // banco. Os remotePatterns abaixo cobrem todos os hosts encontrados no
    // código; para religar: auditar os hosts distintos no banco, completar a
    // lista se faltar algum, remover esta linha (sharp já está nas deps) e
    // conferir loja/academy/admin em produção.
    unoptimized: true,
    remotePatterns: [
      { protocol: 'https', hostname: 'images.unsplash.com' },
      { protocol: 'https', hostname: 'http2.mlstatic.com' },
      { protocol: 'https', hostname: '**.mlstatic.com' },
      // Storage do Supabase (getPublicUrl: capas, fotos de profissionais).
      { protocol: 'https', hostname: '*.supabase.co' },
      // Hoje só aparecem em <img> (avatar/capa reserva); prontos p/ next/image.
      { protocol: 'https', hostname: 'i.pravatar.cc' },
      { protocol: 'https', hostname: 'via.placeholder.com' },
    ],
  },

  // Comprimir respostas com gzip/brotli
  compress: true,

  // Otimizações de bundle
  experimental: {
    optimizePackageImports: [
      'lucide-react',
      'framer-motion',
      'recharts',
      '@supabase/supabase-js',
    ],
    agentUpgrade: "security",
  },

  async headers() {
    return [
      // ── Segurança em todas as rotas ────────────────────────────────
      {
        source: '/:path*',
        headers: [
          { key: 'X-Frame-Options',          value: 'DENY' },
          { key: 'X-Content-Type-Options',    value: 'nosniff' },
          { key: 'Referrer-Policy',           value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy',        value: 'camera=(), microphone=(), geolocation=()' },
          { key: 'X-DNS-Prefetch-Control',    value: 'on' },
          // HSTS: força HTTPS por 1 ano (só vale sobre HTTPS; sem preload
          // para não travar subdomínios fora do nosso controle).
          { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
          // CSP ainda em observação — ver comentário no topo do arquivo.
          { key: 'Content-Security-Policy-Report-Only', value: contentSecurityPolicyReportOnly },
        ],
      },

      // ── APIs — sem cache (dados dinâmicos) ────────────────────────
      {
        source: '/api/:path*',
        headers: [
          { key: 'Cache-Control', value: 'no-store, max-age=0, must-revalidate' },
          { key: 'X-Frame-Options',        value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
        ],
      },


      // ── Imagens públicas — cache de 1 semana ──────────────────────
      {
        source: '/:path*.{png,jpg,jpeg,webp,gif,svg,ico,avif}',
        headers: [
          { key: 'Cache-Control', value: 'public, max-age=604800, stale-while-revalidate=86400' },
        ],
      },

      // ── Fontes — cache longo (imutáveis) ─────────────────────────
      {
        source: '/:path*.{woff,woff2,ttf,otf,eot}',
        headers: [
          { key: 'Cache-Control', value: 'public, max-age=31536000, immutable' },
        ],
      },

      // ── SW e manifest — revalidar frequentemente ──────────────────
      {
        source: '/sw.js',
        headers: [
          { key: 'Cache-Control', value: 'no-cache, no-store, must-revalidate' },
          { key: 'Service-Worker-Allowed', value: '/' },
        ],
      },
      {
        source: '/manifest.webmanifest',
        headers: [
          { key: 'Cache-Control', value: 'public, max-age=0, must-revalidate' },
        ],
      },
    ];
  },
};

export default nextConfig;