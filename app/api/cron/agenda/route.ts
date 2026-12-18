/**
 * CRON diário: confirmações de agendamento (véspera) e lembretes (mesmo dia).
 * - Amanhã: mensagem de confirmação (véspera)
 * - Hoje: lembrete de mesmo dia
 *
 * TRAVA DE SEGURANÇA:
 * - Se chamado sem ?execute=true, opera em modo PREVIEW (apenas lista, NUNCA dispara).
 * - Quando execute=true, respeita as travas de ativação (agenda_confirmacao / agenda_lembrete),
 *   horário programado, proteção anti-duplicação e intervalo mínimo de 1 minuto entre envios.
 *
 * NOTA: maxDuration = 300s para suportar múltiplos disparos com intervalo de 1 min cada.
 */
import { NextResponse } from 'next/server';
import { autorizadoCron, headersPropagacaoCron, hojeBRT, somarDias } from '@/lib/cron-auth';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import {
  msgConfirmacaoVespera, msgLembreteMesmoDia,
  normalizarTelefone, waMeLink,
} from '@/lib/mensagens';
import { enviarTexto, evolutionConfigurada } from '@/lib/evolution';
import {
  getMarketingConfig, getDisparosHoje, registrarDisparoHoje,
  aguardarJanelaSeguraAntesDoDisparo, horaAtualBRT, tentarObterLockDisparo, liberarLockDisparo,
} from '@/lib/marketing-control';
import {
  getConfigFase6, dentroJanelaEnvio, carregarHistoricoMarketing,
  desdeHistorico, reservarDisparo, concluirDisparo,
} from '@/lib/cron-mensagens';
import { buildCancelamentoClienteUrl } from '@/lib/cancel-token';

// Estende o timeout da função serverless para até 300 segundos (plano Pro do Vercel)
export const maxDuration = 300;

type Agendamento = {
  id: string;
  date: string;
  start_time: string;
  cliente?: { id?: string; name?: string; phone?: string } | null;
  servico?: { name?: string } | null;
  profissional?: { name?: string } | null;
};

export async function GET(req: Request) {
  if (!(await autorizadoCron(req))) {
    return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
  }

  const url = new URL(req.url);
  const isVercelCron = Boolean(req.headers.get('x-vercel-cron'));
  const isExecute = url.searchParams.get('execute') === 'true' || isVercelCron;
  const force = url.searchParams.get('force') === 'true';
  const tipoFiltro = url.searchParams.get('tipo'); // ex: 'lembrete_hoje' ou 'confirmacao_vespera'

  const hoje = hojeBRT();
  const amanha = somarDias(hoje, 1);
  const horaAtual = horaAtualBRT();

  try {
    const supabase = await getSupabaseServiceClient();
    const config = await getMarketingConfig();
    const disparosHoje = await getDisparosHoje(hoje);
    const cfgFase6 = await getConfigFase6();
    const historico = await carregarHistoricoMarketing(desdeHistorico(hoje, cfgFase6));
    // Confirmação/lembrete são transacionais: opt-out de marketing NÃO
    // bloqueia (cliente tem horário marcado). Janela e anti-duplicação sim.

    // Agendamentos ativos de amanhã e hoje
    const selectAg = `
      id, date, start_time,
      cliente:salon_customers(id, name, phone),
      servico:salon_services(name),
      profissional:salon_professionals(name)
    `;

    type AgendamentoJoin = Agendamento & {
      cliente?: { id?: string; name?: string; phone?: string } | null;
    };

    const [vesperaRes, hojeRes] = await Promise.all([
      supabase.from('salon_appointments').select(selectAg).eq('date', amanha).in('status', ['PENDING', 'CONFIRMED']).order('start_time', { ascending: true }),
      supabase.from('salon_appointments').select(selectAg).eq('date', hoje).in('status', ['PENDING', 'CONFIRMED']).order('start_time', { ascending: true }),
    ]);

    if (vesperaRes.error) throw vesperaRes.error;
    if (hojeRes.error) throw hojeRes.error;

    type ItemMsg = {
      id: string;
      cliente_id?: string | null;
      tipo: 'confirmacao_vespera' | 'lembrete_hoje';
      chaveUnica: string;
      chave_legada: string;
      bloqueado_motivo: string | null;
      nome: string | null;
      telefone: string;
      telefone_original?: string | null;
      hora?: string;
      data?: string;
      servico?: string | null;
      profissional?: string | null;
      mensagem: string;
      wa_link: string;
      ja_enviado_hoje: boolean;
      enviada_via_api: boolean;
    };

    const itens: ItemMsg[] = [];

    // Véspera: um item POR AGENDAMENTO (fase 6 — 2º horário do dia não
    // fica escondido atrás do dedup por cliente).
    if (!tipoFiltro || tipoFiltro === 'confirmacao_vespera') {
      const listaVespera = [...((vesperaRes.data ?? []) as unknown as AgendamentoJoin[])].sort((a, b) =>
        (a.start_time ?? '').localeCompare(b.start_time ?? '')
      );

      for (const a of listaVespera) {
        const telefoneOriginal = a.cliente?.phone ?? '';
        const telefone = normalizarTelefone(telefoneOriginal);
        const chaveUnica = `confirmacao:${a.id}`;
        const chaveLegada = `confirmacao:${a.cliente?.id || a.id}`;
        let msg = await msgConfirmacaoVespera({
          nome: a.cliente?.name ?? '',
          data: a.date,
          hora: (a.start_time ?? '').slice(0, 5),
          servico: a.servico?.name ?? 'seu atendimento',
          profissional: a.profissional?.name ?? 'nossa equipe',
        });
        // Link de cancelamento assinado (fase 3), ligado na fase 6.
        // Sem CANCEL_TOKEN_SECRET retorna null e o link é omitido.
        const linkCancelamento = buildCancelamentoClienteUrl(a.id, a.date, a.start_time ?? '');
        if (linkCancelamento) msg += `\n\nPrecisa cancelar? ${linkCancelamento}`;

        itens.push({
          id: a.id,
          cliente_id: a.cliente?.id || null,
          tipo: 'confirmacao_vespera',
          chaveUnica,
          chave_legada: chaveLegada,
          bloqueado_motivo: null,
          nome: a.cliente?.name ?? null,
          telefone,
          telefone_original: telefoneOriginal || null,
          hora: (a.start_time ?? '').slice(0, 5),
          data: a.date,
          servico: a.servico?.name ?? 'Atendimento',
          profissional: a.profissional?.name ?? 'Equipe',
          mensagem: msg,
          wa_link: telefone ? waMeLink(telefone, msg) : '',
          ja_enviado_hoje: historico.chaves.has(chaveUnica) || disparosHoje.has(chaveLegada),
          enviada_via_api: historico.chaves.has(chaveUnica) || disparosHoje.has(chaveLegada),
        });
      }
    }

    // Mesmo dia: um lembrete por agendamento, nunca depois do horário.
    if (!tipoFiltro || tipoFiltro === 'lembrete_hoje') {
      const listaHoje = [...((hojeRes.data ?? []) as unknown as AgendamentoJoin[])].sort((a, b) =>
        (a.start_time ?? '').localeCompare(b.start_time ?? '')
      );

      for (const a of listaHoje) {
        const telefoneOriginal = a.cliente?.phone ?? '';
        const telefone = normalizarTelefone(telefoneOriginal);
        const chaveUnica = `lembrete:${a.id}`;
        const chaveLegada = `lembrete:${a.cliente?.id || a.id}`;
        const horaAgendamento = (a.start_time ?? '').slice(0, 5);
        let msg = await msgLembreteMesmoDia({
          nome: a.cliente?.name ?? '',
          hora: horaAgendamento,
          servico: a.servico?.name ?? 'seu atendimento',
        });
        const linkCancelamento = buildCancelamentoClienteUrl(a.id, a.date, a.start_time ?? '');
        if (linkCancelamento) msg += `\n\nPrecisa cancelar? ${linkCancelamento}`;

        itens.push({
          id: a.id,
          cliente_id: a.cliente?.id || null,
          tipo: 'lembrete_hoje',
          chaveUnica,
          chave_legada: chaveLegada,
          // Lembrete depois do horário do atendimento não vai (nem com force).
          bloqueado_motivo: horaAgendamento && horaAtual >= horaAgendamento ? 'horario_passado' : null,
          nome: a.cliente?.name ?? null,
          telefone,
          telefone_original: telefoneOriginal || null,
          hora: (a.start_time ?? '').slice(0, 5),
          data: a.date,
          servico: a.servico?.name ?? 'Atendimento',
          profissional: a.profissional?.name ?? 'Equipe',
          mensagem: msg,
          wa_link: telefone ? waMeLink(telefone, msg) : '',
          ja_enviado_hoje: historico.chaves.has(chaveUnica) || disparosHoje.has(chaveLegada),
          enviada_via_api: historico.chaves.has(chaveUnica) || disparosHoje.has(chaveLegada),
        });
      }
    }

    // SE FOR APENAS VISUALIZAÇÃO / PREVIEW, RETORNA IMEDIATAMENTE SEM DISPARAR
    if (!isExecute) {
      return NextResponse.json({
        ok: true,
        modo: 'preview',
        referencia: { hoje, amanha },
        total: itens.length,
        evolution_conectada: evolutionConfigurada(),
        config_agenda_confirmacao: config.agenda_confirmacao,
        config_agenda_lembrete: config.agenda_lembrete,
        enviados_automaticos: 0,
        itens,
      });
    }

    // JANELA DE ENVIO (fase 6): nada de madrugada. force manual fura a
    // janela, mas não o bloqueio de lembrete após o horário (por item).
    if (!force && !dentroJanelaEnvio(horaAtual, cfgFase6)) {
      return NextResponse.json({
        ok: true, modo: 'fora_da_janela', referencia: { hoje, amanha },
        hora_atual_brt: horaAtual,
        janela: { inicio: cfgFase6.janelaInicio, fim: cfgFase6.janelaFim },
        total: itens.length, enviados_automaticos: 0, itens,
      });
    }

    // MODO EXECUÇÃO REAL COM DISPARO:
    if (!evolutionConfigurada()) {
      return NextResponse.json({ ok: false, error: 'Evolution API não configurada' }, { status: 400 });
    }

    // Tentar obter Lock para não concorrer com outro disparo
    if (!tentarObterLockDisparo()) {
      return NextResponse.json({
        ok: false,
        error: 'Já existe um ciclo de disparo em andamento no momento. Aguarde o término.',
      }, { status: 429 });
    }

    const falhas: { nome: string | null; error: string }[] = [];
    let enviadosAutomaticos = 0;

    try {
      for (const item of itens) {
        if (!item.telefone) continue;

        // TRAVA 1: Verificar se a sessão específica está ativa nas configurações
        if (!force) {
          if (item.tipo === 'confirmacao_vespera' && !config.agenda_confirmacao.ativo) continue;
          if (item.tipo === 'lembrete_hoje' && !config.agenda_lembrete.ativo) continue;

          // TRAVA 2: Verificar horário programado da sessão
          if (item.tipo === 'confirmacao_vespera' && horaAtual < config.agenda_confirmacao.horario) continue;
          if (item.tipo === 'lembrete_hoje' && horaAtual < config.agenda_lembrete.horario) continue;
        }

        // TRAVA 3: lembrete após o horário do atendimento não vai
        if (item.bloqueado_motivo) continue;

        // TRAVA 4: Anti-Duplicação por agendamento (reserva atômica)
        if (item.ja_enviado_hoje) continue;
        const reserva = await reservarDisparo({
          chaveUnica: item.chaveUnica,
          tipo: item.tipo === 'confirmacao_vespera' ? 'confirmacao' : 'lembrete',
          clienteId: item.cliente_id, telefone: item.telefone,
        });
        if (reserva === 'duplicado') continue;

        // TRAVA 5: Garante intervalo mínimo de pelo menos 1 minuto (60s) desde o último envio
        await aguardarJanelaSeguraAntesDoDisparo(config.intervalo_segundos);

        // Enviar mensagem
        const r = await enviarTexto(item.telefone, item.mensagem);
        await concluirDisparo(item.chaveUnica, r.ok);
        if (r.ok) {
          enviadosAutomaticos++;
          item.enviada_via_api = true;
          item.ja_enviado_hoje = true;
          disparosHoje.add(item.chave_legada);
          await registrarDisparoHoje([item.chaveUnica, item.chave_legada], hoje);
        } else {
          falhas.push({ nome: item.nome, error: r.error ?? '' });
        }
      }
    } finally {
      liberarLockDisparo();
    }

    // Se feedback pós-atendimento estiver ativo, processa junto ao cron diário (apenas se não estiver filtrando tipo específico)
    if (!tipoFiltro && config.feedback.ativo && (force || horaAtual >= config.feedback.horario)) {
      try {
        const baseUrl = url.origin;
        await fetch(`${baseUrl}/api/cron/feedback?execute=true${force ? '&force=true' : ''}`, { headers: headersPropagacaoCron(req) });
      } catch (err: any) {
        console.error('[cron/agenda] Erro ao invocar feedback:', err.message);
      }
    }

    return NextResponse.json({
      ok: true,
      modo: 'execute',
      referencia: { hoje, amanha },
      total: itens.length,
      evolution_conectada: evolutionConfigurada(),
      enviados_automaticos: enviadosAutomaticos,
      falhas,
      itens,
    });
  } catch (error: any) {
    console.error('[cron/agenda]', error.message);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function POST(req: Request) {
  return GET(req);
}
