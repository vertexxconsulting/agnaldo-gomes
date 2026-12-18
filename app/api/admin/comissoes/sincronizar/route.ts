import { NextResponse } from 'next/server';
import { getMeuProfissionalId, requireModulePermission } from '@/lib/api-auth';
import { ComissaoError, sincronizarComissoesAgendamentoServer } from '@/lib/comissoes-server';

/**
 * POST /api/admin/comissoes/sincronizar { agendamentoId }
 *
 * Cálculo e gravação da comissão no servidor, derivando do agendamento no
 * banco (lib/comissoes-server.ts). O corpo só traz o id: valores enviados
 * pelo navegador são ignorados.
 *
 * Quem pode chamar (chamadores reais: pagamentos/gestão, agenda,
 * meu-painel do profissional e CheckoutModal da secretaria):
 * - Gravar (agendamento já CONFIRMED pela gestão): pagamentos=write OU
 *   comissoes=write. A secretária que confirma o fechamento em Pagamentos
 *   pode ter comissoes=none; exigir só comissoes quebraria esse fluxo.
 *   ADMIN/studio_admin passam pelos dois módulos.
 * - Prévia (pré-fechamento, PENDING_CONFIRMATION): além dos acima,
 *   agenda=write (secretaria no checkout). Profissional/auxiliar só a
 *   prévia de agendamento em que está envolvido (titular/auxiliar/vendedor)
 *   e nunca grava comissão.
 * Em pré-fechamento nada é gravado: a comissão pagável nasce só na
 * confirmação da gestão, com a fórmula única (serviço − insumos).
 */
export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => ({}));
    const agendamentoId = String(body?.agendamentoId || body?.appointmentId || '').trim();
    if (!agendamentoId) {
      return NextResponse.json({ error: 'agendamentoId é obrigatório' }, { status: 400 });
    }

    let podeGravar = false;
    let verificarVinculoProfId: string | null = null;

    const authPagamentos = await requireModulePermission('pagamentos', 'write');
    if (!authPagamentos.error) {
      podeGravar = true;
    } else {
      const authComissoes = await requireModulePermission('comissoes', 'write');
      if (!authComissoes.error) {
        podeGravar = true;
      } else {
        const authAgenda = await requireModulePermission('agenda', 'write', {
          profissional: 'write',
          auxiliar: 'write',
        });
        if (authAgenda.error || !authAgenda.user) return authAgenda.error ?? NextResponse.json({ error: 'Acesso negado' }, { status: 403 });
        if (authAgenda.user.role === 'studio_profissional' || authAgenda.user.role === 'studio_auxiliar') {
          verificarVinculoProfId = await getMeuProfissionalId(authAgenda.user);
          if (!verificarVinculoProfId) {
            return NextResponse.json(
              { error: 'Acesso negado: usuário sem profissional vinculado' },
              { status: 403 }
            );
          }
        }
      }
    }

    const resultado = await sincronizarComissoesAgendamentoServer(agendamentoId, {
      podeGravar,
      verificarVinculoProfId,
    });
    return NextResponse.json({ ok: true, ...resultado });
  } catch (err: any) {
    if (err instanceof ComissaoError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    console.error('[comissoes/sincronizar]', err);
    return NextResponse.json({ error: 'Erro ao sincronizar comissões' }, { status: 500 });
  }
}
