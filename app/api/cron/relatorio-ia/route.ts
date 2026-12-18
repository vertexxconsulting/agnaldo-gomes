import { NextResponse } from 'next/server';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { autorizacaoCron, type OrigemAutorizacaoCron } from '@/lib/cron-auth';
import { enviarTexto } from '@/lib/evolution';
import {
  partesBRT, hojeBRT, periodoSemanaBRT, periodoMesBRT,
  formatarDataBR, formatarMoedaBRL, nomeMesBR,
} from '@/lib/data-brt';

export const dynamic = 'force-dynamic';

// Períodos sempre no relógio BRT (o servidor roda em UTC: sem isso, às
// 20h BRT o "hoje"/mês do relatório já era o dia/mês seguinte em UTC).
function periodoSemanaAtual(): { inicio: string; fim: string } {
  return periodoSemanaBRT(new Date(), 0); // semana de domingo a sábado
}

async function carregarConfigRelatorio(supabase: any) {
  try {
    const { data } = await supabase
      .from('app_settings')
      .select('value')
      .eq('key', 'relatorio_ia')
      .single();

    if (data?.value) return data.value;
  } catch {}

  return {
    frequencia: 'diario',
    diaSemana: 0,
    horarioEnvio: '20:00',
    whatsappAgnaldo: '5542998271222',
    ativo: true,
  };
}

async function processarEnvioRelatorio(supabase: any, opts: { forcado?: boolean }) {
  const agora = partesBRT();
  const config = await carregarConfigRelatorio(supabase);

  // ── Verificação de Frequência (skip se não for o dia certo) ──
  if (!opts.forcado) {
    if (!config.ativo) {
      return { sucesso: false, pulado: true, motivo: 'Envio automático desativado nas configurações.' };
    }

    const diaSemanaHoje = agora.diaSemana; // 0 = Dom, 1 = Seg, ...
    const diaDoMes = agora.dia;

    if (config.frequencia === 'semanal') {
      const diaEscolhido = Number(config.diaSemana ?? 0);
      if (diaSemanaHoje !== diaEscolhido) {
        return {
          sucesso: false,
          pulado: true,
          motivo: `Frequência semanal: hoje é dia ${diaSemanaHoje}, envio programado para dia ${diaEscolhido} da semana. Pulando.`,
        };
      }
    }

    if (config.frequencia === 'mensal') {
      if (diaDoMes !== 1) {
        return {
          sucesso: false,
          pulado: true,
          motivo: `Frequência mensal: hoje é dia ${diaDoMes}, envio programado apenas para o dia 1. Pulando.`,
        };
      }
    }
  }

  // ── Determinar período de consulta ──
  let periodoInicio: string;
  let periodoFim: string;
  let periodoLabel: string;

  if (config.frequencia === 'semanal') {
    const { inicio, fim } = periodoSemanaAtual();
    periodoInicio = inicio;
    periodoFim = fim;
    periodoLabel = `Semana de ${formatarDataBR(inicio)} a ${formatarDataBR(fim)}`;
  } else if (config.frequencia === 'mensal') {
    // No dia 1 o relatório mensal é do MÊS FECHADO (anterior), não do mês
    // que acabou de começar. Disparo manual fora do dia 1 mostra o mês
    // atual até hoje, rotulado como parcial.
    const fechado = agora.dia === 1;
    const per = periodoMesBRT(fechado ? -1 : 0);
    periodoInicio = per.inicio;
    periodoFim = fechado ? per.fim : hojeBRT();
    const nomeMes = nomeMesBR(per.ano, per.mes);
    periodoLabel = `Mês de ${nomeMes} de ${per.ano}${fechado ? ' (fechado)' : ' (parcial, até hoje)'}`;
  } else {
    // Diário
    const hoje = hojeBRT();
    periodoInicio = hoje;
    periodoFim = hoje;
    periodoLabel = `Dia ${formatarDataBR(hoje)}`;
  }

  // ── Buscar Agendamentos do Período ──
  const { data: agendamentos, error: errAgendamentos } = await supabase
    .from('salon_appointments')
    .select(`
      id,
      date,
      start_time,
      status,
      service:salon_services(id, name, price, category),
      professional:salon_professionals(id, name),
      customer:salon_customers(id, name, phone)
    `)
    .gte('date', periodoInicio)
    .lte('date', periodoFim);

  if (errAgendamentos) {
    throw new Error(errAgendamentos.message);
  }

  // Sem linhas duplicadas (mesmo id conta uma vez).
  const idsVistos = new Set<string>();
  const lista = (agendamentos || []).filter((a: any) => {
    if (!a?.id) return true;
    if (idsVistos.has(a.id)) return false;
    idsVistos.add(a.id);
    return true;
  });
  // REALIZADO é só COMPLETED. Confirmado/em atendimento/pendente é
  // PREVISTO — antes entrava como "faturamento" mesmo sendo futuro.
  const concluidos = lista.filter((a: any) => a.status === 'COMPLETED');
  const previstos = lista.filter(
    (a: any) => a.status === 'PENDING' || a.status === 'CONFIRMED' || a.status === 'IN_PROGRESS'
  );
  const cancelados = lista.filter((a: any) => a.status === 'CANCELLED' || a.status === 'NO_SHOW');
  const faturamentoPrevisto = previstos.reduce(
    (acc: number, a: any) => acc + Number(a.service?.price || 0), 0,
  );
  const baseTaxa = concluidos.length + cancelados.length;
  const taxaConclusao = baseTaxa > 0
    ? Math.min(100, Math.round((concluidos.length / baseTaxa) * 100))
    : 0;

  // ── Métricas ──
  let faturamento = 0;
  const servicosMap: Record<string, number> = {};
  const profMap: Record<string, number> = {};

  concluidos.forEach((a: any) => {
    const preco = Number(a.service?.price || 0);
    faturamento += preco;
    const sNome = a.service?.name || 'Geral';
    servicosMap[sNome] = (servicosMap[sNome] || 0) + 1;
    const pNome = a.professional?.name || 'Equipe';
    profMap[pNome] = (profMap[pNome] || 0) + preco;
  });

  const ticketMedio = concluidos.length > 0 ? Math.round(faturamento / concluidos.length) : 0;

  const servicosDestaque = Object.entries(servicosMap)
    .map(([nome, quantidade]) => ({ nome, quantidade }))
    .sort((a, b) => b.quantidade - a.quantidade);

  const profissionaisDestaque = Object.entries(profMap)
    .map(([nome, fat]) => ({ nome, faturamento: fat }))
    .sort((a, b) => b.faturamento - a.faturamento);

  const telDestino = config.whatsappAgnaldo || '5542998271222';

  const etiquetaFrequencia =
    config.frequencia === 'semanal' ? 'SEMANAL' :
    config.frequencia === 'mensal' ? 'MENSAL' : 'DIÁRIO';

  const resumoTexto = `📊 *STUDIO AGNALDO GOMES — RELATÓRIO ${etiquetaFrequencia}*
*Período: ${periodoLabel}*

Olá Mestre Agnaldo Gomes! Segue o balanço automático consolidado:

💰 *Faturamento realizado:* ${formatarMoedaBRL(faturamento)}
🗓️ *Previsto a realizar:* ${formatarMoedaBRL(faturamentoPrevisto)} (${previstos.length} agendamento(s))
👥 *Atendimentos concluídos:* ${concluidos.length} cliente(s)
📈 *Ticket Médio:* ${formatarMoedaBRL(ticketMedio)}
✅ *Taxa de conclusão:* ${taxaConclusao}%
⚠️ *Cancelamentos:* ${cancelados.length}

✂️ *Serviços em Destaque:*
${servicosDestaque.slice(0, 3).map(s => `• ${s.nome} (${s.quantidade}x)`).join('\n') || '• Nenhum serviço no período'}

👑 *Profissionais:*
${profissionaisDestaque.map(p => `• ${p.nome}: ${formatarMoedaBRL(p.faturamento)}`).join('\n') || '• Sem faturamento no período'}

💡 *Disparo automático via WhatsApp — Frequência: ${etiquetaFrequencia}.*`;

  // ── Disparar via WhatsApp (Evolution API) para o destino configurado ──
  const resEnvio = await enviarTexto(telDestino, resumoTexto);

  // Falha de envio é FALHA: sucesso só quando o WhatsApp aceitou de fato.
  return {
    sucesso: resEnvio.ok,
    pulado: false,
    ...(resEnvio.ok ? {} : { erro: `Falha ao enviar o relatório no WhatsApp: ${resEnvio.error || 'erro desconhecido'}` }),
    frequencia: config.frequencia,
    periodo: periodoLabel,
    destino: telDestino,
    faturamento,
    faturamentoPrevisto,
    atendimentos: concluidos.length,
    atendimentosPrevistos: previstos.length,
    taxaConclusao,
    envio: resEnvio,
    resumoTexto,
  };
}

/**
 * Para o chamador cron (Bearer CRON_SECRET) a resposta é mínima: nunca
 * devolve faturamento, resumoTexto nem o telefone de destino no corpo.
 * Os dados completos só vão para sessão admin logada.
 */
function respostaPorOrigem(resultado: any, origem: OrigemAutorizacaoCron) {
  if (origem === 'admin') {
    return NextResponse.json(resultado);
  }
  return NextResponse.json({
    sucesso: Boolean(resultado?.sucesso),
    pulado: Boolean(resultado?.pulado),
    ...(resultado?.motivo ? { motivo: resultado.motivo } : {}),
    ...(resultado?.erro ? { erro: resultado.erro } : {}),
  });
}

// GET – Vercel Cron (roda todo dia às 20h BRT = 23h UTC)
export async function GET(req: Request) {
  const origem = await autorizacaoCron(req);
  if (!origem) {
    return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
  }
  try {
    const supabase = await getSupabaseServiceClient();
    const resultado = await processarEnvioRelatorio(supabase, { forcado: false });
    return respostaPorOrigem(resultado, origem);
  } catch (err: any) {
    console.error('[cron/relatorio-ia] Falha no Cron:', err);
    return NextResponse.json({ sucesso: false, error: 'Erro no Cron' }, { status: 500 });
  }
}

// POST – Disparo manual imediato pelo painel (sessão admin) ou cron.
// O corpo da requisição é ignorado: o destino vem só da configuração.
export async function POST(req: Request) {
  const origem = await autorizacaoCron(req);
  if (!origem) {
    return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
  }
  try {
    const supabase = await getSupabaseServiceClient();
    const resultado = await processarEnvioRelatorio(supabase, {
      forcado: true, // ignora verificação de dia/frequência no disparo manual
    });
    return respostaPorOrigem(resultado, origem);
  } catch (err: any) {
    console.error('[cron/relatorio-ia] Falha no disparo manual:', err);
    return NextResponse.json({ sucesso: false, error: 'Erro no disparo' }, { status: 500 });
  }
}
