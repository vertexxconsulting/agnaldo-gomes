/**
 * Webhook de ENTRADA da Evolution API (WhatsApp) — opt-out/opt-in (fase 6).
 *
 * Antes desta fase não existia webhook de entrada: quem respondia PARAR
 * continuava recebendo reativação/marketing para sempre. Este endpoint
 * recebe `messages.upsert`, ignora mensagens próprias (fromMe) e de grupo,
 * e só age quando a mensagem INTEIRA é uma palavra-chave:
 *   PARAR / SAIR / STOP  -> registra opt-out (não recebe mais marketing,
 *                           reativação, feedback nem aniversário;
 *                           confirmação/lembrete de horário marcado são
 *                           transacionais e continuam)
 *   VOLTAR               -> remove o opt-out
 * Qualquer outra mensagem é ignorada (200, sem efeito) — este webhook não
 * é um chatbot e não responde conversa normal.
 *
 * CONFIGURAÇÃO NECESSÁRIA (manual, fora do código):
 * 1. Env na Vercel: EVOLUTION_WEBHOOK_SECRET (valor aleatório forte;
 *    WHATSAPP_WEBHOOK_KEY também é aceita como nome legado).
 * 2. Na Evolution, webhook da instância apontando para
 *    https://<dominio>/api/webhooks/evolution, evento MESSAGES_UPSERT,
 *    com header `apikey: <mesmo valor da env>` (ou x-webhook-secret).
 * Sem a env, o endpoint responde 503 (fail-closed): ninguém marca
 * opt-out de terceiro forjando POST.
 */
import { NextResponse } from 'next/server';
import { createHash, timingSafeEqual } from 'node:crypto';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { normalizarTelefone, variantesMesmoNumero } from '@/lib/mensagens';
import { detectarOptOut, registrarOptOut, removerOptOut } from '@/lib/cron-mensagens';
import { enviarTexto, evolutionConfigurada } from '@/lib/evolution';

function segredoConfere(recebido: string | null, esperado: string): boolean {
  if (!recebido) return false;
  const a = createHash('sha256').update(recebido).digest();
  const b = createHash('sha256').update(esperado).digest();
  return timingSafeEqual(a, b);
}

function autorizado(req: Request): boolean | 'sem_segredo' {
  const secret = process.env.EVOLUTION_WEBHOOK_SECRET || process.env.WHATSAPP_WEBHOOK_KEY;
  if (!secret) return 'sem_segredo';
  const candidatos = [
    req.headers.get('apikey'),
    req.headers.get('x-webhook-secret'),
    (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '') || null,
  ];
  return candidatos.some((c) => segredoConfere(c, secret));
}

interface MensagemEntrada {
  remoteJid: string;
  fromMe: boolean;
  texto: string;
}

/** Extrai mensagens do payload da Evolution (v1/v2, data objeto ou array). */
function extrairMensagens(payload: any): MensagemEntrada[] {
  const evento = String(payload?.event ?? '').toLowerCase().replace(/_/g, '.');
  if (evento && evento !== 'messages.upsert') return [];
  const itens = Array.isArray(payload?.data) ? payload.data : [payload?.data];
  const mensagens: MensagemEntrada[] = [];
  for (const item of itens) {
    if (!item?.key?.remoteJid) continue;
    const msg = item.message ?? {};
    const texto =
      msg.conversation ??
      msg.extendedTextMessage?.text ??
      msg.imageMessage?.caption ??
      '';
    mensagens.push({
      remoteJid: String(item.key.remoteJid),
      fromMe: Boolean(item.key.fromMe),
      texto: String(texto ?? ''),
    });
  }
  return mensagens;
}

/** Acha o cliente pelo telefone (variantes c/ e s/ 9º dígito do mesmo número). */
async function acharClienteId(telefoneNormalizado: string): Promise<string | null> {
  try {
    const supabase = await getSupabaseServiceClient();
    const ultimos8 = telefoneNormalizado.slice(-8);
    const { data } = await supabase
      .from('salon_customers')
      .select('id, phone')
      .ilike('phone', `%${ultimos8}`)
      .limit(20);
    const variantes = new Set(variantesMesmoNumero(telefoneNormalizado));
    for (const c of data ?? []) {
      if (variantes.has(normalizarTelefone(c.phone ?? ''))) return c.id;
    }
  } catch (err) {
    console.error('[webhook/evolution] busca de cliente:', (err as Error).message);
  }
  return null;
}

export async function POST(req: Request) {
  const auth = autorizado(req);
  if (auth === 'sem_segredo') {
    return NextResponse.json({ error: 'Webhook não configurado' }, { status: 503 });
  }
  if (!auth) {
    return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
  }

  let payload: any;
  try {
    payload = await req.json();
  } catch {
    return NextResponse.json({ ok: true, ignorado: 'json_invalido' });
  }

  const resultados: Array<{ acao: string; ok: boolean }> = [];
  for (const m of extrairMensagens(payload)) {
    if (m.fromMe) continue;
    if (m.remoteJid.endsWith('@g.us')) continue; // grupo não descadastra ninguém
    const acao = detectarOptOut(m.texto);
    if (!acao) continue;

    const telefone = normalizarTelefone(m.remoteJid.split('@')[0]);
    if (!telefone) continue;

    if (acao === 'opt_out') {
      const clienteId = await acharClienteId(telefone);
      const r = await registrarOptOut({ telefone, clienteId, origem: 'whatsapp_parar' });
      resultados.push({ acao, ok: r.ok });
      if (r.ok && evolutionConfigurada()) {
        await enviarTexto(
          telefone,
          'Pronto! Você não receberá mais mensagens promocionais do Agnaldo Gomes Studio. ' +
            'Confirmações de horário marcado continuam normalmente. Para voltar a receber, responda *VOLTAR*.',
        ).catch(() => undefined);
      }
    } else {
      const r = await removerOptOut(telefone);
      resultados.push({ acao, ok: r.ok });
      if (r.ok && evolutionConfigurada()) {
        await enviarTexto(
          telefone,
          'Que bom ter você de volta! Você voltará a receber nossas mensagens. Para sair, responda *PARAR*.',
        ).catch(() => undefined);
      }
    }
  }

  return NextResponse.json({ ok: true, resultados });
}
