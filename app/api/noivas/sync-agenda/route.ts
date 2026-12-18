import { NextResponse } from 'next/server';
import { requireModulePermission } from '@/lib/api-auth';

/** Máscara de PII para logs: telefone ***1234, nome só a inicial. */
function mascararTelefone(telefone: unknown): string {
  const digitos = String(telefone ?? '').replace(/\D/g, '');
  return digitos.length >= 4 ? `***${digitos.slice(-4)}` : '***';
}
function mascararNome(nome: unknown): string {
  const texto = String(nome ?? '').trim();
  return texto ? `${texto[0]}***` : '(sem nome)';
}

export async function POST(req: Request) {
  const auth = await requireModulePermission('agenda', 'write');
  if (auth.error) return auth.error;

  try {
    const { telefone, nome_noiva, data_agendamento, hora, status } = await req.json();

    if (!telefone || !data_agendamento || !hora) {
      return NextResponse.json({ error: 'Dados insuficientes para sincronizar.' }, { status: 400 });
    }

    const supabase = auth.supabase!;

    // Status que queremos na agenda principal
    const statusDb = (status === 'confirmado' || status === 'sinal_pago') ? 'CONFIRMED' : 'PENDING';

    const telLimpo = String(telefone).replace(/\D/g, '');

    // 1. Tentar encontrar o cliente pelo telefone
    let { data: customer } = await supabase.from('salon_customers').select('id').eq('phone', telLimpo).maybeSingle();

    // 2. Fallback: buscar pelo nome
    if (!customer && nome_noiva) {
      const { data: customerByName } = await supabase.from('salon_customers').select('id').ilike('name', nome_noiva).maybeSingle();
      if (customerByName) customer = customerByName;
    }

    // Se achou o cliente, atualiza a agenda geral
    if (customer) {
      const { error } = await supabase.from('salon_appointments')
        .update({ status: statusDb })
        .eq('customer_id', customer.id)
        .eq('date', data_agendamento)
        .eq('start_time', hora);

      if (error) {
        console.error('[sync-agenda] Erro ao atualizar salon_appointments:', error.message);
        return NextResponse.json({ error: 'Erro ao sincronizar a agenda.' }, { status: 500 });
      }

      return NextResponse.json({ success: true, updated: true });
    } else {
      console.warn(
        `[sync-agenda] Cliente não encontrado para a noiva: ${mascararNome(nome_noiva)} (${mascararTelefone(telefone)})`
      );
      return NextResponse.json({ success: true, updated: false, message: 'Cliente não encontrado' });
    }
  } catch (err) {
    console.error(
      '[sync-agenda] Erro inesperado:',
      err instanceof Error ? err.message : 'erro desconhecido'
    );
    return NextResponse.json({ error: 'Erro interno ao sincronizar a agenda.' }, { status: 500 });
  }
}
