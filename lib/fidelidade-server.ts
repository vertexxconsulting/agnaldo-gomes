/**
 * Fidelidade no servidor (auditoria fase 6): crédito, resgate, saldo/extrato.
 *
 * Fonte da verdade: salon_customers.loyalty_points (saldo, já exibido em
 * Admin > Clientes) + loyalty_transactions (extrato/idempotência, criada
 * pelo sql_scripts/fase6_fidelidade_pontos.sql).
 *
 * Tolerante a SQL ainda não aplicado: sem as RPCs/tabela, degrada para
 * atualização direta do saldo com marcador no _meta do agendamento
 * (crédito) e update condicional (resgate, sem saldo negativo), sem
 * quebrar confirmação de pagamento nem a tela admin. Com o SQL aplicado,
 * crédito e resgate são transacionais e idempotentes no banco:
 * mesmo agendamento nunca credita 2x (índice único parcial) e o mesmo
 * idempotency_key de resgate nunca debita 2x.
 *
 * SOMENTE servidor (service role). Regras puras em lib/fidelidade.ts.
 */
import { getLojaSettings } from '@/lib/loja-settings';
import {
  normalizarFidelidadeConfig,
  pontosDoAtendimento,
  valorDoResgate,
  type FidelidadeConfig,
} from '@/lib/fidelidade';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SupabaseService = any;

export async function getFidelidadeConfig(): Promise<FidelidadeConfig | null> {
  try {
    const settings = await getLojaSettings();
    if (!settings) return null;
    return normalizarFidelidadeConfig(settings);
  } catch (err) {
    console.warn('[fidelidade] config indisponível:', err instanceof Error ? err.message : err);
    return null;
  }
}

/** Erro de "objeto ainda não existe" (SQL da fase 6 não aplicado). */
function objetoAusente(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  if (error.code === 'PGRST202' || error.code === '42883' || error.code === '42P01') return true;
  return /does not exist|schema cache|Could not find the function/i.test(error.message || '');
}

export interface CreditoResultado {
  creditado: boolean;
  jaCreditado?: boolean;
  pontos: number;
  saldo?: number | null;
  motivo?: string;
  /** true quando rodou sem o SQL da fase 6 (sem extrato transacional). */
  degradado?: boolean;
}

/**
 * Credita os pontos de um atendimento concluído/pago. Nunca lança:
 * falha de fidelidade não pode derrubar a confirmação do pagamento.
 */
export async function creditarPontosAtendimento(
  supabase: SupabaseService,
  args: { appointmentId: string; customerId: string | null | undefined; valorPago: number; createdBy?: string },
): Promise<CreditoResultado> {
  try {
    if (!args.customerId) return { creditado: false, pontos: 0, motivo: 'sem_cliente' };

    const config = await getFidelidadeConfig();
    if (!config) return { creditado: false, pontos: 0, motivo: 'config_indisponivel' };
    if (!config.ativa) return { creditado: false, pontos: 0, motivo: 'desativado' };

    const pontos = pontosDoAtendimento(args.valorPago, config);
    if (pontos <= 0) return { creditado: false, pontos: 0, motivo: 'sem_pontos' };

    const { data, error } = await supabase.rpc('creditar_pontos_fidelidade', {
      p_customer_id: args.customerId,
      p_appointment_id: args.appointmentId,
      p_pontos: pontos,
      p_valor_reais: Number(args.valorPago.toFixed(2)),
      p_created_by: args.createdBy || null,
    });
    if (!error) {
      return {
        creditado: Boolean(data?.creditado),
        jaCreditado: Boolean(data?.ja_creditado),
        pontos: Number(data?.pontos ?? pontos),
        saldo: data?.saldo != null ? Number(data.saldo) : null,
      };
    }
    if (!objetoAusente(error)) {
      console.warn('[fidelidade] RPC de crédito falhou:', error.message);
      return { creditado: false, pontos, motivo: 'erro' };
    }

    // Degradado (sem SQL): marcador no _meta do agendamento segura a
    // idempotência entre confirmação e reconfirmação.
    const { data: appt } = await supabase
      .from('salon_appointments')
      .select('sub_services')
      .eq('id', args.appointmentId)
      .maybeSingle();
    const subs: Record<string, unknown>[] = Array.isArray(appt?.sub_services) ? appt.sub_services : [];
    const meta = subs.find((s) => s && s._meta) || { _meta: true };
    if (meta.fidelidade_pontos_creditados != null) {
      return { creditado: false, jaCreditado: true, pontos: Number(meta.fidelidade_pontos_creditados), degradado: true };
    }

    const { data: cliente, error: cliErr } = await supabase
      .from('salon_customers')
      .select('loyalty_points')
      .eq('id', args.customerId)
      .maybeSingle();
    if (cliErr || !cliente) return { creditado: false, pontos, motivo: 'cliente_nao_encontrado', degradado: true };

    const novoSaldo = Math.max(0, Number(cliente.loyalty_points || 0)) + pontos;
    const { error: updErr } = await supabase
      .from('salon_customers')
      .update({ loyalty_points: novoSaldo })
      .eq('id', args.customerId);
    if (updErr) {
      console.warn('[fidelidade] crédito degradado falhou:', updErr.message);
      return { creditado: false, pontos, motivo: 'erro', degradado: true };
    }

    const novoMeta = {
      ...meta,
      fidelidade_pontos_creditados: pontos,
      fidelidade_creditado_em: new Date().toISOString(),
    };
    const { error: metaErr } = await supabase
      .from('salon_appointments')
      .update({ sub_services: [...subs.filter((s) => !s || !s._meta), novoMeta] })
      .eq('id', args.appointmentId);
    if (metaErr) {
      // Saldo já creditado; sem marcador, uma reconfirmação poderia
      // creditar de novo. Registrar alto para aplicar o SQL da fase 6.
      console.error('[fidelidade] crédito sem marcador (aplicar SQL fase6):', args.appointmentId, metaErr.message);
    }
    return { creditado: true, pontos, saldo: novoSaldo, degradado: true };
  } catch (err) {
    console.warn('[fidelidade] crédito falhou:', err instanceof Error ? err.message : err);
    return { creditado: false, pontos: 0, motivo: 'erro' };
  }
}

export interface ResgateResultado {
  ok: boolean;
  status: number;
  erro?: string;
  pontos?: number;
  valorReais?: number;
  saldo?: number | null;
  jaResgatado?: boolean;
  /** false no modo degradado (sem tabela de extrato ainda). */
  registrado?: boolean;
}

/** Resgate em blocos da regra (ex.: 100 pontos = R$ 5), sem saldo negativo. */
export async function resgatarPontos(
  supabase: SupabaseService,
  args: { customerId: string; pontos: number; descricao?: string; idempotencyKey: string; createdBy?: string },
): Promise<ResgateResultado> {
  const config = await getFidelidadeConfig();
  if (!config) return { ok: false, status: 503, erro: 'Configurações da loja indisponíveis.' };
  if (!config.ativa) return { ok: false, status: 409, erro: 'Programa de fidelidade desativado.' };

  const pontos = Math.floor(Number(args.pontos));
  const valorReais = valorDoResgate(pontos, config);
  if (valorReais === null) {
    return {
      ok: false,
      status: 422,
      erro: `Resgate só em blocos de ${config.resgatePontos} pontos (= R$ ${config.resgateValor.toFixed(2).replace('.', ',')}).`,
    };
  }

  const { data, error } = await supabase.rpc('resgatar_pontos_fidelidade', {
    p_customer_id: args.customerId,
    p_pontos: pontos,
    p_valor_reais: valorReais,
    p_descricao: args.descricao || null,
    p_idempotency_key: args.idempotencyKey,
    p_created_by: args.createdBy || null,
  });
  if (!error) {
    if (data?.ok) {
      return {
        ok: true,
        status: 200,
        pontos,
        valorReais: Number(data.valor_reais ?? valorReais),
        saldo: data.saldo != null ? Number(data.saldo) : null,
        jaResgatado: Boolean(data.ja_resgatado),
        registrado: true,
      };
    }
    if (data?.erro === 'saldo_insuficiente') {
      return { ok: false, status: 422, erro: 'Saldo de pontos insuficiente.', saldo: Number(data.saldo ?? 0) };
    }
    if (data?.erro === 'cliente_nao_encontrado') {
      return { ok: false, status: 404, erro: 'Cliente não encontrado.' };
    }
    return { ok: false, status: 500, erro: 'Erro ao resgatar pontos.' };
  }
  if (!objetoAusente(error)) {
    console.warn('[fidelidade] RPC de resgate falhou:', error.message);
    return { ok: false, status: 500, erro: 'Erro ao resgatar pontos.' };
  }

  // Degradado (sem SQL): débito condicional sobre o saldo lido — se outra
  // operação mexer no saldo no meio, o update não casa e nada é debitado.
  const { data: cliente, error: cliErr } = await supabase
    .from('salon_customers')
    .select('loyalty_points')
    .eq('id', args.customerId)
    .maybeSingle();
  if (cliErr || !cliente) return { ok: false, status: 404, erro: 'Cliente não encontrado.' };
  const saldoAtual = Math.max(0, Number(cliente.loyalty_points || 0));
  if (saldoAtual < pontos) {
    return { ok: false, status: 422, erro: 'Saldo de pontos insuficiente.', saldo: saldoAtual };
  }
  const { data: updated, error: updErr } = await supabase
    .from('salon_customers')
    .update({ loyalty_points: saldoAtual - pontos })
    .eq('id', args.customerId)
    .eq('loyalty_points', cliente.loyalty_points)
    .select('id');
  if (updErr) return { ok: false, status: 500, erro: 'Erro ao resgatar pontos.' };
  if (!updated || updated.length === 0) {
    return { ok: false, status: 409, erro: 'Saldo mudou durante o resgate; confira e tente de novo.' };
  }
  return { ok: true, status: 200, pontos, valorReais, saldo: saldoAtual - pontos, registrado: false };
}

export interface ClientePontos {
  id: string;
  nome: string;
  telefone: string;
  saldo: number;
}

/** Busca clientes para a tela de resgate (nome/telefone, máx. 20). */
export async function buscarClientesPontos(supabase: SupabaseService, termo: string): Promise<ClientePontos[]> {
  const limpo = termo.trim().replace(/[%_]/g, '');
  if (limpo.length < 2) return [];
  const digitos = limpo.replace(/\D/g, '');
  let query = supabase.from('salon_customers').select('id, name, phone, loyalty_points');
  query = digitos.length >= 4
    ? query.or(`name.ilike.%${limpo}%,phone.ilike.%${digitos}%`)
    : query.ilike('name', `%${limpo}%`);
  const { data, error } = await query.order('name').limit(20);
  if (error || !data) return [];
  return data.map((c: { id: string; name?: string; phone?: string; loyalty_points?: number }) => ({
    id: c.id,
    nome: c.name || '',
    telefone: c.phone || '',
    saldo: Math.max(0, Number(c.loyalty_points || 0)),
  }));
}

/** Saldo + extrato recente; sem a tabela, extrato vem vazio e sinalizado. */
export async function extratoCliente(supabase: SupabaseService, customerId: string) {
  const { data: cliente } = await supabase
    .from('salon_customers')
    .select('id, name, phone, loyalty_points')
    .eq('id', customerId)
    .maybeSingle();
  if (!cliente) return null;

  const { data: transacoes, error } = await supabase
    .from('loyalty_transactions')
    .select('id, tipo, pontos, valor_reais, descricao, appointment_id, created_by, created_at')
    .eq('customer_id', customerId)
    .order('created_at', { ascending: false })
    .limit(30);

  return {
    cliente: {
      id: cliente.id,
      nome: cliente.name || '',
      telefone: cliente.phone || '',
      saldo: Math.max(0, Number(cliente.loyalty_points || 0)),
    },
    extratoDisponivel: !error,
    transacoes: error ? [] : (transacoes || []),
  };
}
