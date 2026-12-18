/**
 * CRON diário: feedback pós-atendimento.
 * Busca agendamentos CONCLUÍDOS (só COMPLETED — fase 6: CONFIRMED é quem
 * só confirmou presença, não foi atendido) de ontem e anteontem
 * e envia mensagem pedindo avaliação do procedimento.
 * Dedup POR AGENDAMENTO (feedback:<agendamento_id>): 2º atendimento do
 * mesmo dia também recebe o seu, e o mesmo agendamento não recebe de novo
 * no dia seguinte (janela ontem/anteontem se sobrepõe).
 *
 * TRAVA DE SEGURANÇA:
 * - Se chamado sem ?execute=true, opera em modo PREVIEW (apenas lista, NUNCA dispara).
 * - Quando execute=true, respeita as travas de ativação (feedback),
 *   horário programado, proteção anti-duplicação e intervalo mínimo de 1 minuto entre envios.
 *
 * NOTA: maxDuration = 300s para suportar múltiplos disparos com intervalo de 1 min cada.
 */
import { NextResponse } from 'next/server';
import { autorizadoCron, hojeBRT, somarDias } from '@/lib/cron-auth';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { msgFeedback, normalizarTelefone, waMeLink } from '@/lib/mensagens';
import { enviarTexto, evolutionConfigurada } from '@/lib/evolution';
import {
  getMarketingConfig, getDisparosHoje, registrarDisparoHoje,
  aguardarJanelaSeguraAntesDoDisparo, horaAtualBRT, tentarObterLockDisparo, liberarLockDisparo,
} from '@/lib/marketing-control';
import {
  getConfigFase6, dentroJanelaEnvio, carregarOptOuts, clienteOptOut,
  carregarHistoricoMarketing, desdeHistorico, reservarDisparo,
  concluirDisparo, comRodapeOptOut,
} from '@/lib/cron-mensagens';

// Estende o timeout da função serverless para até 300 segundos (plano Pro do Vercel)
export const maxDuration = 300;

export async function GET(req: Request) {
  if (!(await autorizadoCron(req))) {
    return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
  }

  const url = new URL(req.url);
  const isVercelCron = Boolean(req.headers.get('x-vercel-cron'));
  const isExecute = url.searchParams.get('execute') === 'true' || isVercelCron;
  const force = url.searchParams.get('force') === 'true';

  const hoje = hojeBRT();
  const ontem = somarDias(hoje, -1);
  const anteontem = somarDias(hoje, -2);
  const horaAtual = horaAtualBRT();

  try {
    const supabase = await getSupabaseServiceClient();
    const config = await getMarketingConfig();
    const disparosHoje = await getDisparosHoje(hoje);
    // Legado pré-migration: feedback enviado ontem está no log de ontem;
    // sem checar, o agendamento de anteontem receberia de novo hoje.
    const disparosOntem = await getDisparosHoje(ontem);
    const cfgFase6 = await getConfigFase6();
    const optOuts = await carregarOptOuts();
    const historico = await carregarHistoricoMarketing(desdeHistorico(hoje, cfgFase6));

    const selectAg = `
      id, date, start_time,
      cliente:salon_customers(id, name, phone),
      servico:salon_services(id, name, category),
      profissional:salon_professionals(name)
    `;

    const { data: concluidos, error } = await supabase
      .from('salon_appointments')
      .select(selectAg)
      .in('date', [ontem, anteontem])
      .eq('status', 'COMPLETED')
      .order('date', { ascending: false });

    if (error) throw error;

    type AgendamentoJoin = {
      id: string;
      date: string;
      start_time: string;
      cliente?: { id?: string; name?: string; phone?: string } | { id?: string; name?: string; phone?: string }[] | null;
      servico?: { id?: string; name?: string; category?: string } | { id?: string; name?: string; category?: string }[] | null;
      profissional?: { name?: string } | { name?: string }[] | null;
    };

    const getCliente = (a: AgendamentoJoin) => {
      if (!a.cliente) return null;
      return Array.isArray(a.cliente) ? a.cliente[0] : a.cliente;
    };
    const getServico = (a: AgendamentoJoin) => {
      if (!a.servico) return null;
      return Array.isArray(a.servico) ? a.servico[0] : a.servico;
    };

    // FILTRO DE TIPOS DE SERVIÇO:
    // Se o filtro estiver configurado para 'selecionados', respeita os serviços e categorias permitidos
    const servicosPermitidos = config.feedback.servicos_permitidos ?? [];
    const categoriasPermitidas = config.feedback.categorias_permitidas ?? [];
    const filtrarPorServico = config.feedback.tipo_filtro === 'selecionados';

    const agendamentoElegivel = (a: AgendamentoJoin): boolean => {
      if (!filtrarPorServico) return true;
      const s = getServico(a);
      if (!s) return false;

      // Se nenhum serviço nem categoria estiver marcada no modo selecionados, não gera feedback
      if (servicosPermitidos.length === 0 && categoriasPermitidas.length === 0) {
        return false;
      }

      if (s.id && servicosPermitidos.includes(s.id)) return true;
      if (s.category && categoriasPermitidas.includes(s.category)) return true;

      return false;
    };

    // SEM dedup por cliente (fase 6): cada agendamento concluído gera o
    // seu feedback — o 2º atendimento do dia não fica escondido. A
    // anti-duplicação é por agendamento, na chave/reserva abaixo.
    const listaUnica = ((concluidos ?? []) as unknown as AgendamentoJoin[])
      .filter(agendamentoElegivel);

    const itens = await Promise.all(listaUnica.map(async (a) => {
      const cliente = getCliente(a);
      const servico = getServico(a);
      const nomeProcedimento = servico?.name ?? 'seu atendimento';
      const telefone = normalizarTelefone(cliente?.phone ?? '');
      const msg = comRodapeOptOut(await msgFeedback({
        nome: cliente?.name ?? '',
        servico: nomeProcedimento,
      }));
      const chaveUnica = `feedback:${a.id}`;
      const chaveLegada = `feedback:${cliente?.id || a.id}`;
      const jaEnviado =
        historico.chaves.has(chaveUnica) ||
        disparosHoje.has(chaveUnica) ||
        // Transição pré-migration: chave legada por cliente nos logs de
        // hoje/ontem indica envio recente (pode segurar um 2º agendamento
        // só até a migration fase6 ser aplicada — duplicar é pior).
        (!historico.tabelaDisponivel &&
          (disparosHoje.has(chaveLegada) || disparosOntem.has(chaveLegada)));
      const bloqueadoMotivo =
        optOuts.fonte === 'indisponivel' ? 'opt_out_indisponivel'
        : clienteOptOut(optOuts, cliente?.id, telefone) ? 'opt_out'
        : null;

      return {
        id: a.id,
        cliente_id: cliente?.id ?? null,
        tipo: 'feedback',
        chaveUnica,
        chave_legada: chaveLegada,
        nome: cliente?.name ?? null,
        telefone,
        servico: nomeProcedimento,
        data: a.date,
        mensagem: msg,
        wa_link: telefone ? waMeLink(telefone, msg) : '',
        ja_enviado_hoje: jaEnviado,
        enviada_via_api: jaEnviado,
        opt_out: bloqueadoMotivo === 'opt_out',
        bloqueado_motivo: bloqueadoMotivo,
      };
    }));

    // SE FOR PREVIEW / LEITURA, RETORNA IMEDIATAMENTE SEM DISPARAR
    if (!isExecute) {
      return NextResponse.json({
        ok: true,
        modo: 'preview',
        referencia: { hoje, ontem, anteontem },
        total: itens.length,
        evolution_conectada: evolutionConfigurada(),
        config_feedback: config.feedback,
        enviados_automaticos: 0,
        itens,
      });
    }

    // JANELA DE ENVIO (fase 6): nada de madrugada. force manual fura.
    if (!force && !dentroJanelaEnvio(horaAtual, cfgFase6)) {
      return NextResponse.json({
        ok: true, modo: 'fora_da_janela', referencia: { hoje, ontem, anteontem },
        hora_atual_brt: horaAtual,
        janela: { inicio: cfgFase6.janelaInicio, fim: cfgFase6.janelaFim },
        total: itens.length, enviados_automaticos: 0, itens,
      });
    }

    // MODO EXECUÇÃO REAL COM DISPARO:
    if (!evolutionConfigurada()) {
      return NextResponse.json({ ok: false, error: 'Evolution API não configurada' }, { status: 400 });
    }

    // Tentar obter Lock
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

        // TRAVA 1: Verificar se feedback está ativo
        if (!force && !config.feedback.ativo) continue;

        // TRAVA 2: Verificar horário programado
        if (!force && horaAtual < config.feedback.horario) continue;

        // TRAVA 3: opt-out (fase 6)
        if (item.bloqueado_motivo) continue;

        // TRAVA 4: Anti-Duplicação por agendamento (reserva atômica)
        if (item.ja_enviado_hoje) continue;
        const reserva = await reservarDisparo({
          chaveUnica: item.chaveUnica, tipo: 'feedback',
          clienteId: item.cliente_id, telefone: item.telefone,
        });
        if (reserva === 'duplicado') continue;

        // TRAVA 5: Garante intervalo mínimo de pelo menos 1 minuto (60s) desde o último envio
        await aguardarJanelaSeguraAntesDoDisparo(config.intervalo_segundos);

        const r = await enviarTexto(item.telefone, item.mensagem);
        await concluirDisparo(item.chaveUnica, r.ok);
        if (r.ok) {
          enviadosAutomaticos++;
          item.enviada_via_api = true;
          item.ja_enviado_hoje = true;
          disparosHoje.add(item.chaveUnica);
          await registrarDisparoHoje([item.chaveUnica, item.chave_legada], hoje);
        } else {
          falhas.push({ nome: item.nome, error: r.error ?? '' });
        }
      }
    } finally {
      liberarLockDisparo();
    }

    return NextResponse.json({
      ok: true,
      modo: 'execute',
      referencia: { hoje, ontem, anteontem },
      total: itens.length,
      evolution_conectada: evolutionConfigurada(),
      enviados_automaticos: enviadosAutomaticos,
      falhas,
      itens,
    });
  } catch (error: any) {
    console.error('[cron/feedback]', error.message);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
