# Agnaldo Gomes — Studio, Academy e Loja

Sistema do Studio Agnaldo Gomes (Telêmaco Borba/PR) em um único app Next.js:
site institucional, agendamento público, gestão do Studio (agenda, CRM,
caixa, comissões), Academy (cursos para alunos) e Loja (produtos), com
pagamentos, WhatsApp e PWA instalável por área.

> **Antes de mexer no código, leia o [CLAUDE.md](./CLAUDE.md)** — é o manual
> do projeto: regras de negócio, papéis/permissões, decisões de arquitetura
> e armadilhas conhecidas. Este README é só o mapa rápido.

## Stack

- **Next.js 16** (App Router) + **React 19** + **TypeScript**
- **Tailwind CSS 4**
- **Supabase** (Postgres + Auth + Storage) — schema em tabelas `salon_*`
- **Vercel** (deploy e crons, ver `vercel.json`)
- Pagamentos: Mercado Pago, Stripe e Asaas · Vídeo: Bunny Stream/Vimeo ·
  WhatsApp: Evolution API · Frete: Melhor Envio

## Áreas e subdomínios

Um deploy só; o `proxy.ts` roteia por subdomínio (em desenvolvimento,
`*.localhost` funciona igual):

| Endereço | Área | Rotas internas |
| --- | --- | --- |
| `agnaldogomes.com` | Site institucional | `app/(public)` |
| `agenda.agnaldogomes.com` | Agendamento público | `/agendamento` |
| `admin.agnaldogomes.com` | Gestão do Studio | `/admin` (+ `/admin-secretaria`) |
| `academy.agnaldogomes.com` | Academy e área do aluno | `/academy`, `/aluno`, `/admin-academy` |
| `loja.agnaldogomes.com` | Loja | `/loja`, `/admin-loja` |

O PWA instala por área: o manifest é dinâmico (`/api/pwa/manifest`,
`lib/pwa-manifest.ts`) e o `start_url` acompanha a área de onde a pessoa
instalou — instalar pelo painel abre no painel, não no login.

## Como rodar

Pré-requisito: **Node 22+** e npm (o lockfile do projeto é o
`package-lock.json`).

```bash
npm ci
# crie um .env.local com as variáveis da seção abaixo (não há arquivo de exemplo)
npm run dev                        # http://localhost:3000
```

Outros comandos:

```bash
npm run build   # build de produção
npm run start   # serve o build
npm run lint    # ESLint
npx tsc --noEmit  # type-check
```

Sem as envs do Supabase o app sobe em modo demonstração (client dummy,
dados mock), mas login e dados reais exigem as envs abaixo.

## Variáveis de ambiente (só os nomes)

Valores reais ficam na Vercel / no seu `.env.local` — nunca no repositório.
`NEXT_PUBLIC_*` vão para o navegador; todo o resto é só servidor.

**Mínimo para rodar de verdade:**

```text
NEXT_PUBLIC_SUPABASE_URL
NEXT_PUBLIC_SUPABASE_ANON_KEY
SUPABASE_SERVICE_ROLE_KEY        # ou SUPABASE_SECRET_KEY
NEXT_PUBLIC_SITE_URL
```

**Públicas opcionais:**

```text
NEXT_PUBLIC_BUNNY_STREAM_LIBRARY_ID
NEXT_PUBLIC_WHATSAPP_PHONE
```

**Servidor, por integração** (configure só as das áreas que for usar):

```text
# Segurança / operação
CANCEL_TOKEN_SECRET              # token assinado de cancelamento público
CRON_SECRET
ORDER_PENDING_EXPIRY_HOURS

# Pagamentos
MP_ACCESS_TOKEN                  # ou MERCADO_PAGO_ACCESS_TOKEN
MERCADOPAGO_WEBHOOK_SECRET
STRIPE_SECRET_KEY
STRIPE_PUBLIC_KEY
STRIPE_WEBHOOK_SECRET
STRIPE_WEBHOOK_SECRET_LEGACY
ASAAS_API_KEY
ASAAS_API_URL
ASAAS_WEBHOOK_TOKEN
ASAAS_NFSE_MUNICIPAL_SERVICE_ID
ASAAS_NFSE_MUNICIPAL_SERVICE_CODE
HOTMART_WEBHOOK_TOKEN

# WhatsApp / mensagens
EVOLUTION_API_URL
EVOLUTION_API_KEY
EVOLUTION_INSTANCE
EVOLUTION_WEBHOOK_SECRET
WHATSAPP_WEBHOOK_KEY
RESEND_API_KEY
RESEND_FROM_EMAIL

# Vídeo / mídia / frete / IA
BUNNY_API_KEY
BUNNY_STREAM_LIBRARY_ID
BUNNY_WEBHOOK_SECRET
VIMEO_CLIENT_ID
VIMEO_CLIENT_SECRET
VIMEO_ACCESS_TOKEN
MELHOR_ENVIO_TOKEN
OPENAI_API_KEY
```

## Testes e CI

**Unitários** (`node:test`, sem dependência nova — importam o TypeScript de
`lib/` direto via strip-types do Node 22+):

```bash
node --experimental-strip-types --test "tests/unit/**/*.test.mjs"
```

Cobrem as regras puras: grade de 15 min e conflitos da agenda, ordem dos
profissionais, token de cancelamento, datas em America/Sao_Paulo e
cooldown/janela/teto/opt-out das mensagens dos crons.

**E2E** (Playwright, fluxos críticos em `tests/critical-flows.spec.ts`):

```bash
npm run test:e2e
```

Os cenários leem credenciais e IDs das envs `E2E_*` de um **ambiente de
teste** (nunca produção: eles criam dados e disparam webhooks). Sem as
envs, cada cenário é pulado. Para testar um ambiente já no ar, defina
`E2E_BASE_URL`; sem ela, o Playwright sobe o `npm run dev` sozinho.

**CI** (`.github/workflows/ci.yml`): em PR e push na `main` roda os
unitários, o lint (relatório não bloqueante enquanto a base não zera), o
type-check e o build com envs dummy — nenhum segredo real é usado.
