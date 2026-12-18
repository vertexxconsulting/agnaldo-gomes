import { NextResponse } from 'next/server';
import { autorizadoCron } from '@/lib/cron-auth';
import { expirarPedidosPendentes, limiteExpiracaoHoras } from '@/lib/salon-stock-sync';

/**
 * Expiração de pedidos pendentes abandonados (auditoria fase 5).
 *
 * Pedido PENDING_PAYMENT há mais de ORDER_PENDING_EXPIRY_HOURS
 * (padrão 72h; cobrança Asaas vence em 1 dia) vira CANCELLED e a
 * reserva de estoque volta p/ prateleira. Também reconcilia
 * cancelados recentes sem devolução registrada.
 *
 * Auth fail-closed igual aos demais crons (CRON_SECRET ou sessão
 * admin). Agendar no vercel.json (ex.: de hora em hora) — enquanto
 * não agenda, o checkout dispara a mesma varredura de forma
 * oportunista e limitada.
 */
export async function GET(req: Request) {
  if (!(await autorizadoCron(req))) {
    return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
  }
  try {
    const resultado = await expirarPedidosPendentes({ maxPedidos: 100 });
    return NextResponse.json({
      ok: resultado.erros.length === 0,
      limiteHoras: limiteExpiracaoHoras(),
      ...resultado,
    });
  } catch (err: any) {
    console.error('[cron/expirar-pedidos]', err);
    return NextResponse.json(
      { error: err?.message || 'Erro ao expirar pedidos pendentes' },
      { status: 500 }
    );
  }
}
