import { NextResponse } from 'next/server';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { getWhatsAppBookingUrl } from '@/lib/whatsapp';
import { criarPixMercadoPagoServer as criarPixMercadoPago } from '@/lib/pagamentos-studio-server';
import { gerarPixCopiaCola } from '@/lib/noivas';
import { isOriginPermitida } from '@/lib/public-origin';
import { rateLimitAll, getClientIp, getRateLimitHeaders } from '@/lib/rate-limit';
import {
  agoraSaoPaulo, calcularHoraFim, dataValida, ehSolicitacaoPublica,
  ehSolicitacaoSemHorario, horaParaMinutos, validarHorarioPublico,
} from '@/lib/agenda-regras';
import { AgendaErro, checarDisponibilidade, inserirAgendamentosComTrava } from '@/lib/agenda-server';
import { ehProfissionalAuxiliar } from '@/lib/profissional-auxiliar';

/**
 * Agendamento público (fase 3 anti-spam/PII + fase 5A agenda):
 * - Origin por igualdade de host (sem Origin = 403; ver lib/public-origin).
 * - Rate limit: 30/hora por IP e 5/hora por telefone. 429 genérico.
 * - `clienteId` do corpo é IGNORADO: vínculo só pelo telefone, sem
 *   sobrescrever cadastro existente (lib/crm-sync, modo público default).
 * - Passo de data oculto (secretaria define data/hora): sem data/hora ou
 *   com o fictício "hoje 00:00", grava SOLICITAÇÃO (status REQUESTED,
 *   00:00–00:00, _meta solicitacao_sem_horario) que NÃO ocupa horário,
 *   não bloqueia slot e não gera 409 na 2ª solicitação do dia. Com
 *   data/hora reais, valida passado/jornada/dia fechado/conflito/
 *   bloqueios no servidor (fail-closed: erro na consulta = erro).
 * - Serviço/profissional inexistente, inativo, fora do app ou sem
 *   vínculo profissional×serviço = 400 (sem preço/duração padrão, sem
 *   fallback mock).
 * - Falha ao salvar = erro real, sem success/ID inventado. Pix de sinal
 *   de noiva só é gerado DEPOIS de persistir.
 * - Idempotência: header `Idempotency-Key` ou campo `idempotency_key`
 *   (mesma chave = mesmo agendamento); solicitação repetida idêntica em
 *   até 10 min (duplo toque) devolve a original.
 * - Captcha: nenhum provedor configurado — PENDÊNCIA da fase 3 mantida.
 */

function sanitizeInput(input: string): string {
  return input.trim().slice(0, 500);
}

function validatePhone(phone: string): string {
  let cleaned = phone.replace(/\D/g, '');
  if (cleaned.startsWith('55') && (cleaned.length === 12 || cleaned.length === 13)) {
    cleaned = cleaned.slice(2);
  }
  if (cleaned.length < 10 || cleaned.length > 11) {
    throw new Error('Telefone inválido (deve conter DDD e número com 10 ou 11 dígitos)');
  }
  return cleaned;
}

function validateEmail(email: string): string {
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(email)) {
    throw new Error('E-mail inválido');
  }
  return email.toLowerCase().slice(0, 254);
}

const ehUuid = (v: unknown): v is string =>
  typeof v === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

export async function POST(req: Request) {
  if (!isOriginPermitida(req)) {
    return NextResponse.json({ error: 'Origem não permitida' }, { status: 403 });
  }

  try {
    const supabase = await getSupabaseServiceClient();
    const body = await req.json();
    const {
      servicoId, profissionalId, data, hora, nome, telefone, email, cpf, endereco,
      // clienteId do corpo é ignorado de propósito (não confiar no cliente).
    } = body;
    const idempotencyKey = String(
      req.headers.get('idempotency-key') || body.idempotency_key || '',
    ).trim().slice(0, 200) || null;

    // Nome é opcional para cliente já cadastrado: se vier vazio, o
    // servidor resolve pelo cadastro existente do telefone (abaixo,
    // depois do rate limit). Sem cadastro e sem nome = 400.
    if (!servicoId || !profissionalId || !telefone) {
      return NextResponse.json(
        { error: 'Todos os campos são obrigatórios: servicoId, profissionalId, telefone' },
        { status: 400 },
      );
    }
    if (!ehUuid(servicoId) || !ehUuid(profissionalId)) {
      return NextResponse.json({ error: 'Serviço ou profissional inválido.' }, { status: 400 });
    }

    let nomeSanitizado = nome ? sanitizeInput(String(nome)) : '';
    const telefoneLimpo = validatePhone(String(telefone));
    const emailSanitizado = email ? validateEmail(String(email)) : null;

    const limite = rateLimitAll([
      { identifier: getClientIp(req), config: { maxRequests: 30, windowMs: 60 * 60_000, keyPrefix: 'agendamento:ip' } },
      { identifier: telefoneLimpo, config: { maxRequests: 5, windowMs: 60 * 60_000, keyPrefix: 'agendamento:tel' } },
    ]);
    if (!limite.allowed) {
      return NextResponse.json(
        { error: 'Muitas tentativas de agendamento. Aguarde um pouco e tente de novo, ou chame o salão no WhatsApp.' },
        { status: 429, headers: getRateLimitHeaders(limite) },
      );
    }

    // Nome vazio + cliente reconhecido pelo telefone: usa o nome do
    // cadastro existente (só no servidor; a resposta não devolve PII).
    if (!nomeSanitizado) {
      const { buscarClientePorTelefone } = await import('@/lib/crm-sync');
      const existente = await buscarClientePorTelefone(supabase, telefoneLimpo);
      nomeSanitizado = sanitizeInput(String(existente?.name || ''));
      if (!nomeSanitizado) {
        return NextResponse.json(
          { error: 'Informe seu nome completo para continuar.' },
          { status: 400 },
        );
      }
    }

    // 1. Serviço, profissional e vínculo reais do banco (sem mock/default)
    const [srvRes, profRes, vinculoRes] = await Promise.all([
      supabase.from('salon_services')
        .select('id, name, category, price, duration_minutes, active, visible_in_app')
        .eq('id', servicoId).maybeSingle(),
      supabase.from('salon_professionals')
        .select('id, name, active, weekly_schedule, categoria, specialties, role_title')
        .eq('id', profissionalId).maybeSingle(),
      supabase.from('salon_professional_services')
        .select('professional_id')
        .eq('professional_id', profissionalId)
        .eq('service_id', servicoId)
        .maybeSingle(),
    ]);
    if (srvRes.error || profRes.error || vinculoRes.error) {
      console.error('[API Agendamento] Falha ao validar serviço/profissional:',
        srvRes.error?.message || profRes.error?.message || vinculoRes.error?.message);
      return NextResponse.json(
        { error: 'Não foi possível validar o serviço agora. Tente novamente.' },
        { status: 500 },
      );
    }
    const servico = srvRes.data;
    const profissional = profRes.data;
    if (!servico || servico.active === false || servico.visible_in_app === false) {
      return NextResponse.json({ error: 'Serviço indisponível para agendamento online.' }, { status: 400 });
    }
    if (!profissional || profissional.active === false) {
      return NextResponse.json({ error: 'Profissional indisponível para agendamento online.' }, { status: 400 });
    }
    // Auxiliar não tem cadeira própria: não aparece na vitrine pública
    // nem aceita agendamento online direto (interno/admin segue livre).
    if (ehProfissionalAuxiliar(profissional)) {
      return NextResponse.json({ error: 'Profissional indisponível para agendamento online.' }, { status: 400 });
    }
    if (!vinculoRes.data) {
      return NextResponse.json(
        { error: 'Este profissional não realiza o serviço selecionado.' },
        { status: 400 },
      );
    }
    const servicoNome = servico.name;
    const servicoCategoria = servico.category || '';
    const servicoPreco = Number(servico.price);
    const servicoDuracao = Number(servico.duration_minutes);
    if (!Number.isFinite(servicoPreco) || servicoPreco < 0 || !Number.isFinite(servicoDuracao) || servicoDuracao <= 0) {
      console.error('[API Agendamento] Serviço com preço/duração inválidos:', servicoId);
      return NextResponse.json(
        { error: 'Serviço indisponível para agendamento online.' },
        { status: 400 },
      );
    }
    const profissionalNome = profissional.name;

    // 2. Solicitação sem horário (fluxo atual) x horário real escolhido
    const solicitacao = ehSolicitacaoPublica(data, hora);
    const hoje = agoraSaoPaulo().data;
    let dataAgendamento: string;
    let horaInicio: string;
    let horaFim: string;

    if (solicitacao) {
      // Data pretendida futura é preservada (ex.: data da noiva); sem
      // data ou data passada/fictícia, a solicitação é registrada hoje.
      // 00:00–00:00: duração zero, nunca ocupa slot.
      dataAgendamento = dataValida(data) && data >= hoje ? data : hoje;
      horaInicio = '00:00';
      horaFim = '00:00';
    } else {
      if (!dataValida(data) || horaParaMinutos(String(hora)) === null) {
        return NextResponse.json({ error: 'Data ou hora inválida' }, { status: 400 });
      }
      dataAgendamento = data;
      horaInicio = String(hora).slice(0, 5);
      const erroJornada = validarHorarioPublico({
        data: dataAgendamento,
        horaInicio,
        weeklySchedule: profissional.weekly_schedule,
      });
      if (erroJornada === 'no_passado') {
        return NextResponse.json(
          { error: 'Horário no passado. Escolha uma data e hora futuras.' },
          { status: 400 },
        );
      }
      if (erroJornada === 'dia_fechado') {
        return NextResponse.json(
          { error: 'O salão não atende neste dia. Escolha outra data.' },
          { status: 400 },
        );
      }
      if (erroJornada) {
        return NextResponse.json(
          { error: 'Horário fora do atendimento do profissional. Escolha outro horário.' },
          { status: 400 },
        );
      }
      horaFim = calcularHoraFim({ horaInicio, duracaoServicoMin: servicoDuracao })!.horaFim;

      // Conflito + bloqueios/férias, fail-closed (erro na consulta = erro)
      await checarDisponibilidade(supabase, [{
        data: dataAgendamento,
        horaInicio,
        horaFim,
        profissionaisIds: [profissionalId],
      }]);
    }

    // 3. Cliente no Sistema Mãe (sem sobrescrever cadastro). Falha aqui
    // é erro real: sem cliente não há agendamento para fingir sucesso.
    const { upsertClienteMae } = await import('@/lib/crm-sync');
    const clienteSalvo = await upsertClienteMae({
      nome: nomeSanitizado,
      telefone: telefoneLimpo,
      email: emailSanitizado,
      cpf: cpf ? sanitizeInput(String(cpf)) : null,
      endereco: endereco ? sanitizeInput(String(endereco)) : null,
    });
    if (!clienteSalvo?.id) {
      return NextResponse.json(
        { error: 'Não foi possível registrar seus dados. Tente novamente ou chame o salão no WhatsApp.' },
        { status: 500 },
      );
    }
    const clienteId = clienteSalvo.id;

    // 4. Duplo toque na solicitação: idêntica nos últimos 10 min devolve
    // a original (sem chave explícita; com chave, a RPC/índice resolve).
    if (solicitacao && !idempotencyKey) {
      const desde = new Date(Date.now() - 10 * 60_000).toISOString();
      const { data: recentes, error: erroRecentes } = await supabase
        .from('salon_appointments')
        .select('id, status, sub_services, created_at')
        .eq('customer_id', clienteId)
        .eq('professional_id', profissionalId)
        .eq('service_id', servicoId)
        .eq('date', dataAgendamento)
        .gte('created_at', desde)
        .order('created_at', { ascending: false })
        .limit(5);
      if (erroRecentes) {
        console.error('[API Agendamento] Falha na checagem de duplicidade:', erroRecentes.message);
        return NextResponse.json(
          { error: 'Não foi possível registrar a solicitação. Tente novamente.' },
          { status: 500 },
        );
      }
      const duplicada = (recentes || []).find((r: any) => ehSolicitacaoSemHorario(r));
      if (duplicada) {
        return NextResponse.json({
          success: true,
          id: duplicada.id,
          solicitacao: true,
          duplicada: true,
          servico: servicoNome,
          profissional: profissionalNome,
          data: dataAgendamento,
          hora: null,
          nome: nomeSanitizado,
          message: 'Solicitação já registrada. A secretaria entrará em contato para definir data e horário.',
        });
      }
    }

    // 5. Persistir (com trava anti-corrida via RPC quando migrado).
    // Só depois disso qualquer Pix/WhatsApp é gerado.
    const isNoiva = servicoCategoria === 'Noivas' || servicoCategoria === 'Dia da Noiva'
      || servicoNome.toLowerCase().includes('noiva');
    const valorTotal = servicoPreco;
    const valorSinal = isNoiva ? Math.round(valorTotal * 0.5 * 100) / 100 : 0;

    const payload: Record<string, any> = {
      customer_id: clienteId,
      professional_id: profissionalId,
      service_id: servicoId,
      date: dataAgendamento,
      start_time: horaInicio,
      end_time: horaFim,
      status: solicitacao ? 'REQUESTED' : 'PENDING',
      channel: 'ONLINE',
    };
    if (solicitacao) {
      payload.sub_services = [{ _meta: true, solicitacao_sem_horario: true, origem: 'publico' }];
    }
    if (idempotencyKey) payload.idempotency_key = `publico:${idempotencyKey}`;

    const { linhas } = await inserirAgendamentosComTrava(supabase, [payload]);
    const agendamento = linhas[0];
    const agendamentoId = agendamento.id;

    // Espelho no Dashboard "Dia da Noiva" (o agendamento já persistiu;
    // falha aqui é registrada e sinalizada, não vira sucesso fingido
    // nem apaga o que foi salvo).
    let avisoNoiva: string | undefined;
    if (isNoiva) {
      const { error: brideError } = await supabase.from('salon_bride_appointments').insert({
        pacote_id: servicoId,
        nome_noiva: nomeSanitizado,
        telefone: telefoneLimpo,
        email: emailSanitizado,
        data_evento: dataAgendamento,
        data_agendamento: dataAgendamento,
        hora: horaInicio,
        profissional_id: profissionalId,
        status: 'sinal_pendente',
        sinal_percentual: 50,
        observacoes: solicitacao
          ? 'Solicitação pelo APP Público (sem horário definido — secretaria define). Favor entrar em contato para marcar o teste e detalhes.'
          : 'Agendado pelo APP Público. Favor entrar em contato para marcar o teste e detalhes.',
      });
      if (brideError) {
        console.error('[API Agendamento] Falha ao espelhar noiva:', brideError.message);
        avisoNoiva = 'Agendamento salvo, mas o espelho no painel de noivas falhou; a secretaria foi sinalizada pelo registro na agenda.';
      }
    }

    // 6. Pix do sinal de noiva — só após persistir
    let pixCopiaCola = '';
    let qrcodeBase64 = '';
    let isRealPix = false;
    if (isNoiva) {
      try {
        const pixRes = await criarPixMercadoPago(
          valorSinal,
          `Sinal 50% Noiva - ${nomeSanitizado.slice(0, 30)} - ${String(agendamentoId).slice(0, 8)}`,
        );
        pixCopiaCola = pixRes.copia_e_cola;
        qrcodeBase64 = pixRes.qrcode_base64;
        isRealPix = pixRes.real;
      } catch (err) {
        console.warn('Mercado Pago não configurado ou indisponível, gerando PIX padrão:', err);
        pixCopiaCola = gerarPixCopiaCola(valorSinal, `Sinal Noiva ${String(agendamentoId).slice(0, 10)}`);
        isRealPix = false;
      }
    }

    // 7. WhatsApp do salão
    let whatsappSalao = process.env.NEXT_PUBLIC_WHATSAPP_PHONE || '5542998271222';
    try {
      const { data: lojaConfig } = await supabase
        .from('loja_settings')
        .select('whatsapp_contato')
        .eq('id', 1)
        .maybeSingle();
      if (lojaConfig?.whatsapp_contato?.trim()) {
        whatsappSalao = lojaConfig.whatsapp_contato.trim();
      } else {
        const { data: sysSetting } = await supabase
          .from('salon_system_settings')
          .select('value')
          .in('key', ['whatsapp_contato', 'whatsapp_salao', 'whatsapp_atendimento'])
          .maybeSingle();
        if (sysSetting?.value?.trim()) whatsappSalao = sysSetting.value.trim();
      }
    } catch (err) {
      console.warn('Aviso ao consultar WhatsApp cadastrado para o salão:', err);
    }

    const whatsappUrl = getWhatsAppBookingUrl({
      id: agendamentoId,
      cliente: nomeSanitizado,
      telefone: telefoneLimpo,
      servico: servicoNome,
      profissional: profissionalNome,
      data: solicitacao
        ? 'A definir pela secretaria'
        : new Date(`${dataAgendamento}T12:00:00`).toLocaleDateString('pt-BR'),
      hora: solicitacao ? 'A definir' : horaInicio,
      valor: valorTotal,
      isNoiva,
      valorSinal,
      whatsappDestino: whatsappSalao,
    });

    return NextResponse.json({
      success: true,
      id: agendamentoId,
      solicitacao,
      isNoiva,
      valorTotal,
      valorSinal,
      pixCopiaCola,
      qrcodeBase64,
      isRealPix,
      servico: servicoNome,
      profissional: profissionalNome,
      data: dataAgendamento,
      hora: solicitacao ? null : horaInicio,
      nome: nomeSanitizado,
      whatsappUrl,
      whatsappSalao,
      ...(avisoNoiva ? { aviso: avisoNoiva } : {}),
      ...(solicitacao
        ? { message: 'Solicitação registrada. A secretaria entrará em contato para definir data e horário.' }
        : {}),
    });
  } catch (error: any) {
    if (error instanceof AgendaErro) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error('Erro na API de agendamento:', error);
    const message = typeof error?.message === 'string' ? error.message : '';
    const isValidacao = message.includes('inválido') || message.includes('inválida');
    return NextResponse.json(
      { error: isValidacao ? message : 'Erro ao processar agendamento. Tente novamente.' },
      { status: isValidacao ? 400 : 500 },
    );
  }
}
