/**
 * Loader mínimo para os testes unitários (node:test + strip-types).
 *
 * Por que existe: as regras puras em `lib/` são TypeScript e alguns módulos
 * (ex.: lib/cron-mensagens.ts) importam com alias `@/` e sem extensão, além
 * de puxarem `@supabase/*` e `next/headers` transitivamente. Sem bundler e
 * sem dependência nova (nada de tsx/ts-node), o Node não resolve isso.
 *
 * O que ele faz — e só isso:
 *  1. Resolve `@/...` a partir da raiz do repo e imports relativos sem
 *     extensão tentando `.ts/.tsx/.mts/.js/.mjs` e `index.*`.
 *  2. Substitui `@supabase/ssr`, `@supabase/supabase-js` e `next/headers`
 *     por stubs que lançam erro se forem chamados: teste unitário de regra
 *     pura nunca pode falar com banco/rede. Se algum dia uma função testada
 *     precisar de verdade dessas libs, o teste quebra alto e claro em vez
 *     de bater em serviço real.
 *
 * Uso: registrado via `module.register()` no teste que precisa dele
 * (tests/unit/cron-mensagens.test.mjs), antes do import dinâmico do módulo.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const RAIZ_REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function stubUrl(codigo) {
  return `data:text/javascript,${encodeURIComponent(codigo)}`;
}

const STUBS = {
  '@supabase/ssr': stubUrl(`
    const proibido = (nome) => () => {
      throw new Error('[teste unitário] ' + nome + ' do @supabase/ssr não pode ser chamado em regra pura');
    };
    export const createBrowserClient = proibido('createBrowserClient');
    export const createServerClient = proibido('createServerClient');
  `),
  '@supabase/supabase-js': stubUrl(`
    export const createClient = () => {
      throw new Error('[teste unitário] createClient do @supabase/supabase-js não pode ser chamado em regra pura');
    };
  `),
  'next/headers': stubUrl(`
    const proibido = (nome) => () => {
      throw new Error('[teste unitário] ' + nome + ' do next/headers não existe fora do Next');
    };
    export const cookies = proibido('cookies');
    export const headers = proibido('headers');
    export const draftMode = proibido('draftMode');
  `),
};

const EXTENSOES = ['.ts', '.tsx', '.mts', '.js', '.mjs', '/index.ts', '/index.tsx', '/index.js'];

function resolverArquivo(baseSemExtensao) {
  for (const ext of EXTENSOES) {
    const candidato = baseSemExtensao + ext;
    if (existsSync(candidato)) return pathToFileURL(candidato).href;
  }
  return null;
}

export async function resolve(specifier, context, nextResolve) {
  if (Object.hasOwn(STUBS, specifier)) {
    return { url: STUBS[specifier], shortCircuit: true };
  }

  if (specifier.startsWith('@/')) {
    const url = resolverArquivo(path.join(RAIZ_REPO, specifier.slice(2)));
    if (url) return { url, shortCircuit: true };
  }

  const relativoSemExtensao =
    (specifier.startsWith('./') || specifier.startsWith('../')) &&
    !/\.[a-z]+$/i.test(specifier) &&
    context.parentURL?.startsWith('file:');
  if (relativoSemExtensao) {
    const dirPai = path.dirname(fileURLToPath(context.parentURL));
    const url = resolverArquivo(path.resolve(dirPai, specifier));
    if (url) return { url, shortCircuit: true };
  }

  return nextResolve(specifier, context);
}
