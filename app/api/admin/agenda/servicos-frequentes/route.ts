import { NextResponse } from 'next/server';
import { requireModulePermission, getMeuProfissionalId } from '@/lib/api-auth';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { hojeBRT } from '@/lib/data-brt';
import { contarServicosFrequentes, type LinhaAgendamentoFrequente } from '@/lib/servicos-frequentes';

/**
 * Serviços mais agendados do profissional (últimos 90 dias) para os botões
 * de acesso rápido do modal de agendamento, + combos frequentes
 * (adicionais mais comuns junto de cada principal).
 *
 * Só devolve ids e contagens — nenhum dado de cliente. Secretária/gestão
 * com agenda=read consultam qualquer profissional; profissional/auxiliar
 * só o próprio histórico.
 */

const JANELA_DIAS = 90;

function dataMenosDias(dataISO: string, dias: number): string {
  const [ano, mes, dia] = dataISO.split('-').map(Number);
  const data = new Date(Date.UTC(ano, mes - 1, dia - dias));
  return data.toISOString().slice(0, 10);
}

export async function GET(req: Request) {
  const auth = await requireModulePermission('agenda', 'read', { profissional: 'read', auxiliar: 'read' });
  if (auth.error) return auth.error;

  const profissionalId = new URL(req.url).searchParams.get('profissional_id') || '';
  if (!profissionalId) {
    return NextResponse.json({ error: 'profissional_id é obrigatório' }, { status: 400 });
  }

  const restrito = auth.user?.role === 'studio_profissional' || auth.user?.role === 'studio_auxiliar';
  if (restrito && auth.user) {
    const meuId = await getMeuProfissionalId(auth.user);
    if (!meuId || meuId !== profissionalId) {
      return NextResponse.json(
        { error: 'Acesso negado: permissão insuficiente neste módulo' },
        { status: 403 },
      );
    }
  }

  try {
    const supabase = await getSupabaseServiceClient();
    const desde = dataMenosDias(hojeBRT(), JANELA_DIAS);

    const linhas: LinhaAgendamentoFrequente[] = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await supabase
        .from('salon_appointments')
        .select('service_id, sub_services, status')
        .eq('professional_id', profissionalId)
        .gte('date', desde)
        .not('status', 'in', '("CANCELLED","NO_SHOW")')
        .range(from, from + 999);
      if (error) throw error;
      linhas.push(...(data ?? []));
      if (!data || data.length < 1000) break;
    }

    return NextResponse.json(contarServicosFrequentes(linhas));
  } catch (err) {
    console.error('[servicos-frequentes] erro:', err instanceof Error ? err.message : err);
    return NextResponse.json({ error: 'Erro ao buscar serviços frequentes.' }, { status: 500 });
  }
}
