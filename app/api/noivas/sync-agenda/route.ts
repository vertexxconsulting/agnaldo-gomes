import { NextResponse } from 'next/server';
import { requireModulePermission } from '@/lib/api-auth';
import { ehSolicitacaoSemHorario, transicaoValida } from '@/lib/agenda-regras';

/** Máscara de PII para logs: telefone ***1234, nome só a inicial. */
function mascararTelefone(telefone: unknown): string {
  const digitos = String(telefone ?? '').replace(/\D/g, '');
  return digitos.length >= 4 ? `***${digitos.slice(-4)}` : '***';
}
function mascararNome(nome: unknown): string {
  const texto = String(nome ?? '').trim();
  return texto ? `${texto[0]}***` : '(sem nome)';
}

const STATUS_NOIVA_PARA_DB: Record<string, string> = {
  sinal_pendente: 'PENDING',
  sinal_pago: 'CONFIRMED',
  confirmado: 'CONFIRMED',
  concluido: 'COMPLETED',
  cancelado: 'CANCELLED',
};

/**
 * Sincroniza o status da noiva na agenda principal (fase 5A):
 * só transições válidas — cancelado/concluído NÃO ressuscita nem volta
 * para pendente, e o sync não reabre todos os agendamentos do dia.
 * Solicitação sem horário continua solicitação (sinal pago reserva a
 * data; a secretaria ainda define a hora). Contagem honesta de linhas.
 */
export async function POST(req: Request) {
  const auth = await requireModulePermission('agenda', 'write');
  if (auth.error) return auth.error;

  try {
    const { telefone, nome_noiva, data_agendamento, hora, status } = await req.json();

    if (!telefone || !data_agendamento || !hora) {
      return NextResponse.json({ error: 'Dados insuficientes para sincronizar.' }, { status: 400 });
    }
    const statusDb = STATUS_NOIVA_PARA_DB[String(status || '')];
    if (!statusDb) {
      return NextResponse.json({ error: 'Status de noiva inválido.' }, { status: 400 });
    }

    const supabase = auth.supabase!;
    const telLimpo = String(telefone).replace(/\D/g, '');

    const buscaCliente = await supabase
      .from('salon_customers').select('id').eq('phone', telLimpo).maybeSingle();
    let customer = buscaCliente.data;
    const erroCliente = buscaCliente.error;
    if (erroCliente) {
      console.error('[sync-agenda] Erro ao buscar cliente:', erroCliente.message);
      return NextResponse.json({ error: 'Erro ao sincronizar a agenda.' }, { status: 500 });
    }
    if (!customer && nome_noiva) {
      const { data: customerByName, error: erroNome } = await supabase
        .from('salon_customers').select('id').ilike('name', nome_noiva).maybeSingle();
      if (erroNome) {
        console.error('[sync-agenda] Erro ao buscar cliente por nome:', erroNome.message);
        return NextResponse.json({ error: 'Erro ao sincronizar a agenda.' }, { status: 500 });
      }
      if (customerByName) customer = customerByName;
    }

    if (!customer) {
      console.warn(
        `[sync-agenda] Cliente não encontrado para a noiva: ${mascararNome(nome_noiva)} (${mascararTelefone(telefone)})`,
      );
      return NextResponse.json({ success: true, updated: false, atualizados: 0, message: 'Cliente não encontrado' });
    }

    const { data: agendamentos, error: erroBusca } = await supabase
      .from('salon_appointments')
      .select('id, status, sub_services')
      .eq('customer_id', customer.id)
      .eq('date', data_agendamento)
      .eq('start_time', hora);
    if (erroBusca) {
      console.error('[sync-agenda] Erro ao buscar agendamentos:', erroBusca.message);
      return NextResponse.json({ error: 'Erro ao sincronizar a agenda.' }, { status: 500 });
    }

    const elegiveis = (agendamentos || []).filter((ag: any) => {
      if (ag.status === statusDb) return false;
      if (!transicaoValida(ag.status, statusDb)) return false;
      // Solicitação sem horário não vira PENDING/CONFIRMED à meia-noite:
      // continua aguardando a secretaria definir data/hora.
      if (ehSolicitacaoSemHorario(ag) && (statusDb === 'PENDING' || statusDb === 'CONFIRMED')) {
        return false;
      }
      return true;
    });
    const ignorados = (agendamentos || []).length - elegiveis.length;

    if (elegiveis.length === 0) {
      return NextResponse.json({
        success: true,
        updated: false,
        atualizados: 0,
        ignorados,
        message: 'Nenhum agendamento elegível para esta transição (terminal, solicitação sem horário ou já neste status).',
      });
    }

    const patch: Record<string, any> = { status: statusDb };
    if (statusDb === 'CANCELLED') patch.cancelado_em = new Date().toISOString();
    let { data: atualizados, error } = await supabase
      .from('salon_appointments')
      .update(patch)
      .in('id', elegiveis.map((ag: any) => ag.id))
      .select('id');
    if (error && String(error.message || '').includes('cancelado_em')) {
      delete patch.cancelado_em;
      ({ data: atualizados, error } = await supabase
        .from('salon_appointments')
        .update(patch)
        .in('id', elegiveis.map((ag: any) => ag.id))
        .select('id'));
    }
    if (error) {
      console.error('[sync-agenda] Erro ao atualizar salon_appointments:', error.message);
      return NextResponse.json({ error: 'Erro ao sincronizar a agenda.' }, { status: 500 });
    }

    return NextResponse.json({
      success: true,
      updated: (atualizados?.length ?? 0) > 0,
      atualizados: atualizados?.length ?? 0,
      ignorados,
    });
  } catch (err) {
    console.error(
      '[sync-agenda] Erro inesperado:',
      err instanceof Error ? err.message : 'erro desconhecido',
    );
    return NextResponse.json({ error: 'Erro interno ao sincronizar a agenda.' }, { status: 500 });
  }
}
