/**
 * CRON: reengajamento de clientes inativos há 90+ dias.
 *
 * TRAVA DE SEGURANÇA:
 * - Se chamado sem ?execute=true, opera em modo PREVIEW (apenas lista, NUNCA dispara).
 * - Quando execute=true, respeita as travas de ativação (reativacao),
 *   horário programado, proteção anti-duplicação e intervalo mínimo de 1 minuto entre envios.
 *
 * NOTA: maxDuration = 300s para suportar múltiplos disparos com intervalo de 1 min cada.
 */
import { NextResponse } from 'next/server';
import { autorizadoCron, hojeBRT, somarDias } from '@/lib/cron-auth';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { msgReativacao, normalizarTelefone, waMeLink } from '@/lib/mensagens';
import { enviarTexto, evolutionConfigurada } from '@/lib/evolution';
import {
  getMarketingConfig, getDisparosHoje, registrarDisparoHoje,
  aguardarJanelaSeguraAntesDoDisparo, horaAtualBRT, tentarObterLockDisparo, liberarLockDisparo,
} from '@/lib/marketing-control';
import {
  getConfigFase6, dentroJanelaEnvio, carregarOptOuts, clienteOptOut,
  carregarHistoricoMarketing, desdeHistorico, cooldownAtivo, tetoAtingido,
  reservarDisparo, concluirDisparo, comRodapeOptOut,
} from '@/lib/cron-mensagens';

// Estende o timeout da função serverless para até 300 segundos (plano Pro do Vercel)
export const maxDuration = 300;

const DIAS_INATIVO = 90;

export async function GET(req: Request) {
  if (!(await autorizadoCron(req))) {
    return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
  }

  const url = new URL(req.url);
  const isVercelCron = Boolean(req.headers.get('x-vercel-cron'));
  const isExecute = url.searchParams.get('execute') === 'true' || isVercelCron;
  const force = url.searchParams.get('force') === 'true';

  const hoje = hojeBRT();
  const corteISO = somarDias(hoje, -DIAS_INATIVO);
  const horaAtual = horaAtualBRT();

  try {
    const supabase = await getSupabaseServiceClient();
    const config = await getMarketingConfig();
    const disparosHoje = await getDisparosHoje(hoje);
    // Fase 6: janela, opt-out, cooldown (30d) e teto de marketing.
    const cfgFase6 = await getConfigFase6();
    const optOuts = await carregarOptOuts();
    const historico = await carregarHistoricoMarketing(desdeHistorico(hoje, cfgFase6));

    // 1. Todos os clientes com telefone
    const { data: clientes, error: errClientes } = await supabase
      .from('salon_customers')
      .select('id, name, phone')
      .not('phone', 'is', null);

    if (errClientes) throw errClientes;

    // 2. Último agendamento CONCLUÍDO de cada cliente
    const { data: agendamentos, error: errAgs } = await supabase
      .from('salon_appointments')
      .select('customer_id, date, status')
      .eq('status', 'COMPLETED')
      .order('date', { ascending: false });

    if (errAgs) throw errAgs;

    const ultimaConclusaoPorCliente = new Map<string, string>();
    for (const a of (agendamentos ?? []) as any[]) {
      if (!a.customer_id) continue;
      if (!ultimaConclusaoPorCliente.has(a.customer_id)) {
        ultimaConclusaoPorCliente.set(a.customer_id, a.date);
      }
    }

    // 3. Filtrar clientes inativos: apenas quem REALMENTE já teve agendamento CONCLUÍDO e já passou de 90 dias
    const inativos = (clientes ?? []).filter(c => {
      const ultima = ultimaConclusaoPorCliente.get(c.id);
      if (!ultima) return false; // Ignora quem nunca teve atendimento concluído no sistema
      return ultima < corteISO;
    });

    // 4. Montar mensagens
    const itens = await Promise.all(inativos.map(async c => {
      const ultima = ultimaConclusaoPorCliente.get(c.id)!;
      const diff = new Date(`${hoje}T12:00:00`).getTime() - new Date(`${ultima}T12:00:00`).getTime();
      const dias = Math.floor(diff / (24 * 3600 * 1000));
      const msg = comRodapeOptOut(await msgReativacao(c.name ?? '', dias));
      const telefone = normalizarTelefone(c.phone ?? '');
      const chaveUnica = `reativacao:${c.id}:${hoje}`;
      const chaveLegada = `reativacao:${c.id}`;
      const jaEnviado = historico.chaves.has(chaveUnica) || disparosHoje.has(chaveLegada);
      // Bloqueios fase 6 (preview mostra o motivo; execute pula).
      const ultimaReativacao = historico.ultimaReativacaoPorCliente.get(c.id);
      const bloqueadoMotivo =
        optOuts.fonte === 'indisponivel' ? 'opt_out_indisponivel'
        : clienteOptOut(optOuts, c.id, telefone) ? 'opt_out'
        : cooldownAtivo(ultimaReativacao, hoje, cfgFase6.reativacaoCooldownDias) ? 'cooldown'
        : tetoAtingido(historico.contagemMarketingPorCliente.get(c.id) ?? 0, cfgFase6) ? 'teto_marketing'
        : null;

      return {
        id: c.id,
        cliente_id: c.id,
        tipo: 'reativacao',
        chaveUnica,
        chave_legada: chaveLegada,
        nome: c.name,
        telefone,
        diasDesdeUltima: dias,
        mensagem: msg,
        wa_link: telefone ? waMeLink(telefone, msg) : '',
        ja_enviado_hoje: jaEnviado,
        enviada_via_api: jaEnviado,
        opt_out: bloqueadoMotivo === 'opt_out',
        bloqueado_motivo: bloqueadoMotivo,
        ultima_reativacao: ultimaReativacao ?? null,
      };
    }));

    // SE FOR PREVIEW / LEITURA, RETORNA IMEDIATAMENTE SEM DISPARAR
    if (!isExecute) {
      return NextResponse.json({
        ok: true,
        modo: 'preview',
        dia: hoje,
        total: itens.length,
        evolution_conectada: evolutionConfigurada(),
        config_reativacao: config.reativacao,
        enviados_automaticos: 0,
        itens,
      });
    }

    // JANELA DE ENVIO (fase 6): nada de madrugada. force manual fura.
    if (!force && !dentroJanelaEnvio(horaAtual, cfgFase6)) {
      return NextResponse.json({
        ok: true, modo: 'fora_da_janela', dia: hoje, hora_atual_brt: horaAtual,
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

    const falhas: { nome: string; error: string }[] = [];
    let enviadosAutomaticos = 0;

    try {
      for (const item of itens) {
        if (!item.telefone) continue;

        // TRAVA 1: Verificar se reativação está ativa
        if (!force && !config.reativacao.ativo) continue;

        // TRAVA 2: Verificar horário programado
        if (!force && horaAtual < config.reativacao.horario) continue;

        // TRAVA 3: opt-out / cooldown / teto (fase 6)
        if (item.bloqueado_motivo) continue;

        // TRAVA 4: Anti-Duplicação (legado do dia + reserva atômica)
        if (item.ja_enviado_hoje || disparosHoje.has(item.chave_legada)) continue;
        const reserva = await reservarDisparo({
          chaveUnica: item.chaveUnica, tipo: 'reativacao',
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
          disparosHoje.add(item.chave_legada);
          await registrarDisparoHoje([item.chaveUnica, item.chave_legada], hoje);
        } else {
          falhas.push({ nome: item.nome ?? '', error: r.error ?? '' });
        }
      }
    } finally {
      liberarLockDisparo();
    }

    return NextResponse.json({
      ok: true,
      modo: 'execute',
      dia: hoje,
      total: itens.length,
      evolution_conectada: evolutionConfigurada(),
      enviados_automaticos: enviadosAutomaticos,
      falhas,
      itens,
    });
  } catch (error: any) {
    console.error('[cron/reativacao]', error.message);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
