import { NextResponse } from 'next/server';
import { responderDuvidaComTutorial, BASE_CONHECIMENTO_TUTORIAL } from '@/lib/knowledge-base';
import { DEFAULT_IA_CONFIG } from '@/lib/ia-config';
import { rateLimitAll, getClientIp, getRateLimitHeaders } from '@/lib/rate-limit';
import { getSupabaseServerClient } from '@/lib/supabase/server';

/**
 * Chat IA — chamadores: components/FloatingAssistant.tsx (público/equipe
 * logada no painel) e app/admin/ia-assistente/page.tsx (playground da
 * equipe). Ambos enviam { mensagem, config }.
 *
 * Segurança (auditoria fase 3):
 * - `config` do cliente é IGNORADA por completo: tom de voz e diretrizes
 *   vêm só do servidor (DEFAULT_IA_CONFIG + regras fixas abaixo). Antes,
 *   config.tomDeVoz entrava direto no system prompt (prompt injection
 *   por qualquer visitante).
 * - Rate limit por IP (público) e mais generoso por usuário autenticado.
 * - Limite de tamanho da mensagem e do histórico opcional.
 * - Teto de tokens na chamada ao provedor e erro genérico ao cliente.
 */

const MAX_MENSAGEM_CHARS = 2_000;
const MAX_HISTORICO_MENSAGENS = 10;
const MAX_HISTORICO_MSG_CHARS = 1_000;
const MAX_HISTORICO_TOTAL_CHARS = 6_000;
const MAX_TOKENS_RESPOSTA = 700;

// Público: 10/min e 60/h por IP. Autenticado: 30/min e 300/h por usuário.
const LIMITE_PUBLICO = [
  { maxRequests: 10, windowMs: 60_000 },
  { maxRequests: 60, windowMs: 60 * 60_000 },
];
const LIMITE_AUTENTICADO = [
  { maxRequests: 30, windowMs: 60_000 },
  { maxRequests: 300, windowMs: 60 * 60_000 },
];

interface MensagemHistorico {
  role: 'user' | 'assistant';
  content: string;
}

/** Sessão opcional: sem login (ou com falha de leitura) trata como público. */
async function getUsuarioAutenticadoId(): Promise<string | null> {
  try {
    const supabase = await getSupabaseServerClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    return user?.id ?? null;
  } catch {
    return null;
  }
}

/**
 * Histórico opcional (nenhum chamador atual envia): aceita só
 * user/assistant, com teto de mensagens e de caracteres. Entrada fora
 * do formato é descartada, nunca entra como system.
 */
function sanitizarHistorico(raw: unknown): MensagemHistorico[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return null;
  if (raw.length > MAX_HISTORICO_MENSAGENS) return null;

  const historico: MensagemHistorico[] = [];
  let totalChars = 0;
  for (const item of raw) {
    const role = (item as { role?: unknown })?.role;
    const content = (item as { content?: unknown })?.content;
    if (role !== 'user' && role !== 'assistant') return null;
    if (typeof content !== 'string' || !content.trim()) return null;
    if (content.length > MAX_HISTORICO_MSG_CHARS) return null;
    totalChars += content.length;
    if (totalChars > MAX_HISTORICO_TOTAL_CHARS) return null;
    historico.push({ role, content });
  }
  return historico;
}

export async function POST(req: Request) {
  try {
    // Rate limit antes de processar o corpo (freia abuso/custo de IA).
    const userId = await getUsuarioAutenticadoId();
    const limites = userId ? LIMITE_AUTENTICADO : LIMITE_PUBLICO;
    const identificador = userId ? `user:${userId}` : `ip:${getClientIp(req)}`;
    const rl = rateLimitAll(
      limites.map((config) => ({
        identifier: identificador,
        config: { ...config, keyPrefix: `chat:${config.windowMs}` },
      }))
    );
    const rlHeaders = getRateLimitHeaders(rl);
    if (!rl.allowed) {
      return NextResponse.json(
        { error: 'Muitas mensagens em pouco tempo. Aguarde um instante e tente novamente.' },
        { status: 429, headers: rlHeaders }
      );
    }

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: 'Requisição inválida.' }, { status: 400, headers: rlHeaders });
    }

    // `config` do cliente é deliberadamente ignorada (ver cabeçalho).
    const { mensagem, historico: historicoRaw } = (body ?? {}) as {
      mensagem?: unknown;
      historico?: unknown;
    };

    if (!mensagem || typeof mensagem !== 'string' || !mensagem.trim()) {
      return NextResponse.json(
        { error: 'Mensagem é obrigatória' },
        { status: 400, headers: rlHeaders }
      );
    }
    if (mensagem.length > MAX_MENSAGEM_CHARS) {
      return NextResponse.json(
        { error: `Mensagem muito longa. O limite é de ${MAX_MENSAGEM_CHARS} caracteres.` },
        { status: 400, headers: rlHeaders }
      );
    }

    const historico = sanitizarHistorico(historicoRaw);
    if (historico === null) {
      return NextResponse.json(
        { error: 'Histórico de conversa inválido ou muito longo.' },
        { status: 400, headers: rlHeaders }
      );
    }

    const apiKey = process.env.OPENAI_API_KEY;

    // Se a chave não estiver configurada no ambiente, responde com base no Manual e Tutorial do Sistema
    if (!apiKey) {
      const respostaTutorial = responderDuvidaComTutorial(mensagem);
      return NextResponse.json(
        {
          resposta: respostaTutorial,
          source: 'tutorial_knowledge_base',
          missingApiKey: true,
        },
        { headers: rlHeaders }
      );
    }

    // Resumo dos tópicos da base de conhecimento para enriquecer o contexto da OpenAI
    const manualContexto = BASE_CONHECIMENTO_TUTORIAL.map((t) => {
      const passos = t.passoAPasso.map((p) => `${p.passo}. ${p.titulo}: ${p.detalhes}`).join('\n');
      return `--- ${t.titulo} ---\n${t.descricao}\n${passos}`;
    }).join('\n\n');

    // System prompt montado só com configuração do servidor.
    const systemPrompt = `
Você é a inteligência artificial executiva e consultora de processos do Studio de Beleza & Academy Agnaldo Gomes.
Tom de voz: ${DEFAULT_IA_CONFIG.tomDeVoz}

DIRETRIZES MESTRE DO STUDIO:
1. VALORES SEMPRE "A PARTIR DE": Todos os preços informados devem usar a expressão "a partir de" (ex: Corte Masculino com Agnaldo Gomes a partir de R$ 60,00; Mechas a partir de R$ 480,00).
2. POLÍTICA DE NOIVAS: Serviços para noivas exigem pagamento obrigatório de 50% de sinal via PIX para reserva e bloqueio de data exclusiva na agenda do mestre Agnaldo Gomes.
3. SEGREGAÇÃO DE PERFIS: A Secretária faz o Fechamento Prévio da comanda e liberação no balcão sem ter acesso às comissões da equipe nem ao Demonstrativo da Gestora. A Gestora do Salão e o Admin auditam e confirmam o financeiro definitivo em /admin/pagamentos.
4. INSUMOS EM TEMPO REAL: Os profissionais lançam insumos consumidos na cadeira (descoloração, tonalização, etc.) informando a dosagem em g/ml através do seletor inteligente com busca por digitação. Se errarem, podem editar (✏️) e o sistema debita ou estorna o estoque automaticamente.
5. UPSELL: Profissionais ganham comissão vendendo produtos home care na cadeira através do "Vender Produto (Upsell)".
6. ACADEMY: Cursos presenciais, VIP e online com certificados digitais autenticados com QR Code (/verificar-certificado).
7. MERCADO LIVRE: Equipamentos de alta tecnologia são afiliados com link oficial do Mercado Livre (botão "Ver Oferta"). Cosméticos de prateleira são do estoque local com carrinho próprio.

BASE DE CONHECIMENTO OFICIAL E TUTORIAL DO SISTEMA:
${manualContexto}

Responda à dúvida do usuário de forma clara, didática, bem estruturada em tópicos e com passos práticos, sempre alinhado com as regras acima.
    `.trim();

    // Chamada para a API da OpenAI (teto de tokens de saída)
    try {
      const openaiRes = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: 'gpt-4o-mini',
          messages: [
            { role: 'system', content: systemPrompt },
            ...historico,
            { role: 'user', content: mensagem },
          ],
          temperature: 0.7,
          max_tokens: MAX_TOKENS_RESPOSTA,
        }),
      });

      if (!openaiRes.ok) {
        console.warn('[api/chat] Erro retornado pelo provedor de IA, aplicando fallback do tutorial');
        const respostaTutorial = responderDuvidaComTutorial(mensagem);
        return NextResponse.json(
          {
            resposta: respostaTutorial,
            source: 'tutorial_fallback',
          },
          { headers: rlHeaders }
        );
      }

      const data = await openaiRes.json();
      const respostaIA =
        data.choices?.[0]?.message?.content || responderDuvidaComTutorial(mensagem);

      return NextResponse.json(
        { resposta: respostaIA, source: 'openai' },
        { headers: rlHeaders }
      );
    } catch {
      console.warn('[api/chat] Falha de conexão com o provedor de IA, aplicando fallback do tutorial');
      const respostaTutorial = responderDuvidaComTutorial(mensagem);
      return NextResponse.json(
        {
          resposta: respostaTutorial,
          source: 'tutorial_fallback',
        },
        { headers: rlHeaders }
      );
    }
  } catch (error) {
    console.error(
      '[api/chat] Erro inesperado:',
      error instanceof Error ? error.message : 'erro desconhecido'
    );
    return NextResponse.json({ error: 'Erro interno do servidor' }, { status: 500 });
  }
}
