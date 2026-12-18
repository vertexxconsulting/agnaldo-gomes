/**
 * CRON diário: aniversariantes do dia.
 *
 * TRAVA DE SEGURANÇA:
 * - Se chamado sem ?execute=true, opera em modo PREVIEW (apenas lista, NUNCA dispara).
 * - Quando execute=true, respeita as travas de ativação (aniversarios),
 *   horário programado, proteção anti-duplicação e intervalo mínimo de 1 minuto entre envios.
 *
 * NOTA: maxDuration = 300s para suportar múltiplos disparos com intervalo de 1 min cada.
 */
import { NextResponse } from 'next/server';
import { autorizadoCron, hojeBRT } from '@/lib/cron-auth';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { msgAniversario, normalizarTelefone, waMeLink } from '@/lib/mensagens';
import { enviarTexto, evolutionConfigurada } from '@/lib/evolution';
import {
  getMarketingConfig, getDisparosHoje, registrarDisparoHoje,
  aguardarJanelaSeguraAntesDoDisparo, horaAtualBRT, tentarObterLockDisparo, liberarLockDisparo,
} from '@/lib/marketing-control';
import {
  getConfigFase6, dentroJanelaEnvio, carregarOptOuts, clienteOptOut,
  carregarHistoricoMarketing, desdeHistorico, reservarDisparo,
  concluirDisparo, comRodapeOptOut, ehAniversarioHoje,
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
  const horaAtual = horaAtualBRT();

  try {
    const supabase = await getSupabaseServiceClient();
    const config = await getMarketingConfig();
    const disparosHoje = await getDisparosHoje(hoje);
    const cfgFase6 = await getConfigFase6();
    const optOuts = await carregarOptOuts();
    const historico = await carregarHistoricoMarketing(desdeHistorico(hoje, cfgFase6));

    const { data: clientes, error } = await supabase
      .from('salon_customers')
      .select('id, name, phone, birth_date, data_nascimento');

    if (error) throw error;

    // ehAniversarioHoje trata 29/02: em ano não bissexto recebe em 28/02
    // (antes nunca recebia nesses anos — bug da auditoria).
    const aniversariantes = (clientes ?? []).filter(c =>
      ehAniversarioHoje(c.birth_date ?? c.data_nascimento ?? null, hoje)
    );

    const itens = await Promise.all(aniversariantes.map(async c => {
      const msg = comRodapeOptOut(await msgAniversario(c.name ?? ''));
      const telefone = normalizarTelefone(c.phone ?? '');
      const chaveUnica = `aniversario:${c.id}:${hoje.slice(0, 4)}`;
      const chaveLegada = `aniversario:${c.id}`;
      const jaEnviado = historico.chaves.has(chaveUnica) || disparosHoje.has(chaveLegada);
      const bloqueadoMotivo =
        optOuts.fonte === 'indisponivel' ? 'opt_out_indisponivel'
        : clienteOptOut(optOuts, c.id, telefone) ? 'opt_out'
        : null;

      return {
        id: c.id,
        cliente_id: c.id,
        tipo: 'aniversario',
        chaveUnica,
        chave_legada: chaveLegada,
        nome: c.name ?? null,
        telefone,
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
        dia: hoje,
        total: itens.length,
        evolution_conectada: evolutionConfigurada(),
        config_aniversarios: config.aniversarios,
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

    const enviados: string[] = [];
    const falhas: { nome: string; error: string }[] = [];

    try {
      for (const item of itens) {
        if (!item.telefone) continue;

        // TRAVA 1: Verificar se a sessão está ativa
        if (!force && !config.aniversarios.ativo) continue;

        // TRAVA 2: Verificar horário programado
        if (!force && horaAtual < config.aniversarios.horario) continue;

        // TRAVA 3: opt-out (fase 6)
        if (item.bloqueado_motivo) continue;

        // TRAVA 4: Anti-Duplicação (reserva atômica por cliente/ano)
        if (item.ja_enviado_hoje) continue;
        const reserva = await reservarDisparo({
          chaveUnica: item.chaveUnica, tipo: 'aniversario',
          clienteId: item.cliente_id, telefone: item.telefone,
        });
        if (reserva === 'duplicado') continue;

        // TRAVA 5: Garante intervalo mínimo de pelo menos 1 minuto (60s) desde o último envio
        await aguardarJanelaSeguraAntesDoDisparo(config.intervalo_segundos);

        const r = await enviarTexto(item.telefone, item.mensagem);
        await concluirDisparo(item.chaveUnica, r.ok);
        if (r.ok) {
          enviados.push(item.nome ?? '');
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
      enviados_automaticos: enviados.length,
      enviados,
      falhas,
      itens,
    });
  } catch (error: any) {
    console.error('[cron/aniversarios]', error.message);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
