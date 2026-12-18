import { NextResponse } from 'next/server';
import { getSupabaseServerClient, getSupabaseServiceClient } from '@/lib/supabase/server';
import { getWhatsAppCancelUrl } from '@/lib/whatsapp';
import {
  cancelTokenConfigurado,
  instanteAgendamento,
  verifyCancelToken,
} from '@/lib/cancel-token';
import { getClientIp, getRateLimitHeaders, rateLimitAll } from '@/lib/rate-limit';

/**
 * Cancelamento de agendamento pelo cliente (auditoria fase 3).
 *
 * Dois caminhos autorizados — UUID sozinho NÃO cancela mais:
 * 1. Cliente LOGADO (sessão Supabase) dono do agendamento: o e-mail da
 *    sessão precisa bater com salon_customers.email do agendamento
 *    (ou customer_id = id do usuário). Não precisa de token nem da env.
 * 2. Link público com token assinado (lib/cancel-token.ts): exige
 *    CANCEL_TOKEN_SECRET; sem a env responde 503 genérico (fail-closed).
 *    Links antigos sem token pararam de funcionar (decisão documentada
 *    em lib/cancel-token.ts) — cliente com link antigo fala com a recepção.
 *
 * Regras: só agendamento FUTURO em status cancelável (PENDING/CONFIRMED/
 * PENDING_CONFIRMATION); concluído/cancelado/passado não cancela.
 * Resposta sem PII: a whatsappUrl (que carrega nome do cliente) só volta
 * no caminho logado, para o próprio dono; no caminho por token a resposta
 * é só { success: true }.
 */

const STATUS_CANCELAVEIS = ['PENDING', 'CONFIRMED', 'PENDING_CONFIRMATION'];
const ERRO_GENERICO =
  'Não foi possível cancelar este agendamento. Verifique o link ou fale com a recepção do Studio.';
const ERRO_INDISPONIVEL =
  'Cancelamento online indisponível no momento. Fale com a recepção do Studio.';

export async function POST(req: Request) {
  // Rate limit por IP (e por IP+agendamento) antes de qualquer consulta.
  const ip = getClientIp(req);
  const body = await req.json().catch(() => ({}));
  const id = typeof body.id === 'string' ? body.id.trim() : '';
  const limite = rateLimitAll([
    { identifier: ip, config: { maxRequests: 10, windowMs: 15 * 60 * 1000, keyPrefix: 'cancelar-ip' } },
    {
      identifier: `${ip}:${id || 'sem-id'}`,
      config: { maxRequests: 5, windowMs: 15 * 60 * 1000, keyPrefix: 'cancelar-ip-id' },
    },
  ]);
  if (!limite.allowed) {
    return NextResponse.json(
      { error: 'Muitas tentativas. Aguarde alguns minutos e tente de novo.' },
      { status: 429, headers: getRateLimitHeaders(limite) }
    );
  }

  if (!id) {
    return NextResponse.json({ error: ERRO_GENERICO }, { status: 400 });
  }
  const motivo =
    typeof body.motivo === 'string' ? body.motivo.trim().slice(0, 500) : '';
  const reagendamentoRecusado = body.reagendamentoRecusado === true;
  const token = typeof body.token === 'string' ? body.token : '';

  try {
    // Caminho 1: sessão válida. getUser valida o cookie no servidor.
    let usuarioLogado: { id: string; email?: string | null } | null = null;
    try {
      const supabaseSessao = await getSupabaseServerClient();
      const { data } = await supabaseSessao.auth.getUser();
      if (data.user) usuarioLogado = { id: data.user.id, email: data.user.email };
    } catch {
      usuarioLogado = null;
    }

    // Caminho 2: token. Sem sessão e sem token válido, nem consulta o banco
    // (não revela se o agendamento existe).
    let autorizadoPorToken = false;
    if (!usuarioLogado) {
      if (!cancelTokenConfigurado()) {
        return NextResponse.json({ error: ERRO_INDISPONIVEL }, { status: 503 });
      }
      const verificacao = verifyCancelToken(token, id);
      if (!verificacao.ok) {
        return NextResponse.json({ error: ERRO_GENERICO }, { status: 403 });
      }
      autorizadoPorToken = true;
    }

    const supabase = await getSupabaseServiceClient();
    const { data: agendamento, error: fetchError } = await supabase
      .from('salon_appointments')
      .select(`
        id, customer_id, date, start_time, status,
        cliente:salon_customers(id, name, phone, email),
        servico:salon_services(id, name, price),
        profissional:salon_professionals(id, name)
      `)
      .eq('id', id)
      .maybeSingle();

    if (fetchError || !agendamento) {
      return NextResponse.json({ error: ERRO_GENERICO }, { status: 403 });
    }

    // Logado mas não é o dono: ainda pode cancelar se trouxer token válido
    // (ex.: abriu o link do WhatsApp logado em outra conta).
    let autorizadoPorSessao = false;
    if (usuarioLogado) {
      const cliente = agendamento.cliente as { email?: string | null } | null;
      const emailSessao = usuarioLogado.email?.trim().toLowerCase();
      const emailCliente = cliente?.email?.trim().toLowerCase();
      autorizadoPorSessao =
        agendamento.customer_id === usuarioLogado.id ||
        (!!emailSessao && !!emailCliente && emailSessao === emailCliente);
      if (!autorizadoPorSessao) {
        if (!cancelTokenConfigurado()) {
          return NextResponse.json({ error: ERRO_INDISPONIVEL }, { status: 503 });
        }
        const verificacao = verifyCancelToken(token, id);
        if (!verificacao.ok) {
          return NextResponse.json({ error: ERRO_GENERICO }, { status: 403 });
        }
        autorizadoPorToken = true;
      }
    }

    // Só futuro e em status cancelável.
    const atendimentoEm = instanteAgendamento(agendamento.date, agendamento.start_time ?? '');
    if (
      !STATUS_CANCELAVEIS.includes(agendamento.status) ||
      !atendimentoEm ||
      atendimentoEm.getTime() <= Date.now()
    ) {
      return NextResponse.json(
        {
          error:
            'Este agendamento não pode mais ser cancelado online (já passou, foi concluído ou já estava cancelado). Fale com a recepção do Studio.',
        },
        { status: 409 }
      );
    }

    // Update com guarda de status (corrida: outra via cancelou/concluiu no meio).
    const { data: atualizados, error: updateError } = await supabase
      .from('salon_appointments')
      .update({
        status: 'CANCELLED',
        motivo_cancelamento: motivo || null,
        cancelado_em: new Date().toISOString(),
        reagendamento_proposto: reagendamentoRecusado,
      })
      .eq('id', id)
      .in('status', STATUS_CANCELAVEIS)
      .select('id');

    if (updateError) throw updateError;
    if (!atualizados || atualizados.length === 0) {
      return NextResponse.json(
        { error: 'Este agendamento não pode mais ser cancelado online. Fale com a recepção do Studio.' },
        { status: 409 }
      );
    }

    // whatsappUrl carrega nome do cliente: só para o dono logado.
    if (autorizadoPorSessao && !autorizadoPorToken) {
      const cliente = agendamento.cliente as { name?: string; phone?: string } | null;
      const servico = agendamento.servico as { name?: string; price?: number } | null;
      const profissional = agendamento.profissional as { name?: string } | null;
      const whatsappUrl = getWhatsAppCancelUrl(
        {
          id: agendamento.id,
          cliente: cliente?.name ?? '',
          telefone: cliente?.phone ?? '',
          servico: servico?.name ?? '',
          profissional: profissional?.name ?? '',
          data: new Date(`${agendamento.date}T12:00:00`).toLocaleDateString('pt-BR'),
          hora: (agendamento.start_time ?? '').slice(0, 5),
          valor: Number(servico?.price ?? 0),
        },
        motivo
      );
      return NextResponse.json({ success: true, whatsappUrl });
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Erro na API de cancelamento:', error);
    return NextResponse.json({ error: ERRO_INDISPONIVEL }, { status: 500 });
  }
}
