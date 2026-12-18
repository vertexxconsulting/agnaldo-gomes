/**
 * DISPATCHER UNIFICADO DE CRON (WhatsApp Marketing Studio Agnaldo Gomes)
 *
 * Executado automaticamente pelo Vercel Cron a cada 30 minutos.
 * - Verifica o horário atual de Brasília (BRT, UTC-3).
 * - Avalia cada sessão (Aniversários, Confirmações, Lembretes, Feedback, Reativação).
 * - Se a sessão estiver ATIVA e o horário atual for igual ou posterior ao horário configurado,
 *   dispara as mensagens pendentes garantindo:
 *   1. Anti-Duplicação: Nenhuma mensagem é enviada 2x no mesmo dia.
 *   2. Intervalo Mínimo de 1 minuto (60s) entre cada disparo sucessivo.
 *   3. Deduplicação via banco (Supabase) — segura em ambiente serverless.
 *
 * NOTA: maxDuration = 300s para suportar múltiplos disparos com intervalo de 1 min cada.
 */
import { NextResponse } from 'next/server';

import { autorizadoCron, headersPropagacaoCron, hojeBRT } from '@/lib/cron-auth';
import { getMarketingConfig, horaAtualBRT } from '@/lib/marketing-control';
import { getConfigFase6, dentroJanelaEnvio } from '@/lib/cron-mensagens';

// Estende o timeout da função serverless para até 300 segundos (plano Pro do Vercel)
export const maxDuration = 300;

export async function GET(req: Request) {
  if (!(await autorizadoCron(req))) {
    return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
  }

  const url = new URL(req.url);
  const force = url.searchParams.get('force') === 'true';
  const baseUrl = url.origin;
  const headersInternos = headersPropagacaoCron(req);

  const hoje = hojeBRT();
  const horaAtual = horaAtualBRT();
  const config = await getMarketingConfig();

  const relatorio: Record<string, any> = {
    horario_atual_brt: horaAtual,
    data_hoje: hoje,
    intervalo_segundos: config.intervalo_segundos,
    sessões: {},
  };

  // JANELA DE ENVIO (fase 6): fora de 08h-20h BRT o dispatcher nem chama
  // as sessões (cada rota também confere a própria janela). force manual fura.
  const cfgFase6 = await getConfigFase6();
  if (!force && !dentroJanelaEnvio(horaAtual, cfgFase6)) {
    relatorio.modo = 'fora_da_janela';
    relatorio.janela = { inicio: cfgFase6.janelaInicio, fim: cfgFase6.janelaFim };
    return NextResponse.json({ ok: true, relatorio });
  }

  try {
    // 1. ANIVERSÁRIOS
    if (config.aniversarios.ativo && (force || horaAtual >= config.aniversarios.horario)) {
      try {
        const res = await fetch(`${baseUrl}/api/cron/aniversarios?execute=true${force ? '&force=true' : ''}`, { headers: headersInternos });
        relatorio.sessões.aniversarios = await res.json();
      } catch (err: any) {
        relatorio.sessões.aniversarios = { error: err.message };
      }
    } else {
      relatorio.sessões.aniversarios = {
        ativo: config.aniversarios.ativo,
        horario_programado: config.aniversarios.horario,
        status: !config.aniversarios.ativo ? 'Desativado' : 'Aguardando horário',
      };
    }

    // 2. AGENDA (Confirmações de Véspera e Lembretes de Hoje)
    const agendaAtiva = config.agenda_confirmacao.ativo || config.agenda_lembrete.ativo;
    if (agendaAtiva) {
      try {
        const res = await fetch(`${baseUrl}/api/cron/agenda?execute=true${force ? '&force=true' : ''}`, { headers: headersInternos });
        relatorio.sessões.agenda = await res.json();
      } catch (err: any) {
        relatorio.sessões.agenda = { error: err.message };
      }
    } else {
      relatorio.sessões.agenda = {
        status: 'Desativado nas configurações',
      };
    }

    // 3. FEEDBACK PÓS-ATENDIMENTO
    if (config.feedback.ativo && (force || horaAtual >= config.feedback.horario)) {
      try {
        const res = await fetch(`${baseUrl}/api/cron/feedback?execute=true${force ? '&force=true' : ''}`, { headers: headersInternos });
        relatorio.sessões.feedback = await res.json();
      } catch (err: any) {
        relatorio.sessões.feedback = { error: err.message };
      }
    } else {
      relatorio.sessões.feedback = {
        ativo: config.feedback.ativo,
        horario_programado: config.feedback.horario,
        status: !config.feedback.ativo ? 'Desativado' : 'Aguardando horário',
      };
    }

    // 4. REATIVAÇÃO
    if (config.reativacao.ativo && (force || horaAtual >= config.reativacao.horario)) {
      try {
        const res = await fetch(`${baseUrl}/api/cron/reativacao?execute=true${force ? '&force=true' : ''}`, { headers: headersInternos });
        relatorio.sessões.reativacao = await res.json();
      } catch (err: any) {
        relatorio.sessões.reativacao = { error: err.message };
      }
    } else {
      relatorio.sessões.reativacao = {
        ativo: config.reativacao.ativo,
        horario_programado: config.reativacao.horario,
        status: !config.reativacao.ativo ? 'Desativado' : 'Aguardando horário',
      };
    }

    // 5. REGRAS PERSONALIZADAS (sempre processa — cada regra tem sua própria trava)
    try {
      const res = await fetch(`${baseUrl}/api/cron/marketing-rules?execute=true${force ? '&force=true' : ''}`, { headers: headersInternos });
      relatorio.sessões.regras_personalizadas = await res.json();
    } catch (err: any) {
      relatorio.sessões.regras_personalizadas = { error: err.message };
    }

    return NextResponse.json({ ok: true, relatorio });
  } catch (error: any) {
    return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  }
}

