import { NextResponse } from 'next/server';
import { getMeuProfissionalId, requireModulePermission } from '@/lib/api-auth';
import {
  ComissaoError,
  criarComissaoBalcaoServer,
  criarValeSaqueServer,
} from '@/lib/comissoes-server';

/**
 * POST /api/admin/comissoes/balcao
 * Comissão avulsa (sem agendamento), calculada e gravada no servidor:
 *
 * 1) Venda de balcão (estoque): { vendaRef, professionalId, totalAmount,
 *    paymentMethod, installments?, itensResumo?, clienteNome?, observacoes? }
 *    vendaRef é a chave de idempotência da venda (gerada uma vez pelo
 *    cliente e reutilizada em retry). O pct vem do cadastro do profissional
 *    (product_commission_pct) ou do padrão de 10% — nunca retorna ok sem
 *    criar quando houve venda.
 *    Quem pode: estoque=write (secretaria/gestão que opera a venda; o PIN
 *    do vendedor continua exigido na tela) OU comissoes=write.
 *    Profissional/auxiliar logado só registra venda própria
 *    (professionalId = profissional vinculado ao usuário).
 *
 * 2) Vale/saque da gestão: { tipo: 'vale', professionalId, valor,
 *    observacoes?, paymentMethod? } — só comissoes=write (é lançamento
 *    financeiro da gestão, sem relação com estoque).
 */
export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => ({}));

    if (body?.tipo === 'vale') {
      const auth = await requireModulePermission('comissoes', 'write');
      if (auth.error) return auth.error;
      const resultado = await criarValeSaqueServer({
        professionalId: String(body?.professionalId || ''),
        valor: Number(body?.valor),
        observacoes: body?.observacoes ? String(body.observacoes) : undefined,
        paymentMethod: body?.paymentMethod ? String(body.paymentMethod) : undefined,
      });
      return NextResponse.json({ ok: true, ...resultado });
    }

    const professionalId = String(body?.professionalId || '');
    const authEstoque = await requireModulePermission('estoque', 'write', {
      profissional: 'write',
      auxiliar: 'write',
      allowRoles: ['loja_admin'], // venda balcão da loja
    });
    if (authEstoque.error || !authEstoque.user) {
      const authComissoes = await requireModulePermission('comissoes', 'write');
      if (authComissoes.error) return authEstoque.error ?? NextResponse.json({ error: 'Acesso negado' }, { status: 403 });
    } else if (
      authEstoque.user.role === 'studio_profissional' ||
      authEstoque.user.role === 'studio_auxiliar'
    ) {
      const meuProfId = await getMeuProfissionalId(authEstoque.user);
      if (!meuProfId || meuProfId !== professionalId) {
        return NextResponse.json(
          { error: 'Acesso negado: profissional só registra comissão de venda própria' },
          { status: 403 }
        );
      }
    }

    const resultado = await criarComissaoBalcaoServer({
      vendaRef: String(body?.vendaRef || ''),
      professionalId,
      totalAmount: Number(body?.totalAmount),
      paymentMethod: String(body?.paymentMethod || 'DINHEIRO'),
      installments: body?.installments != null ? Number(body.installments) : undefined,
      itensResumo: body?.itensResumo ? String(body.itensResumo) : undefined,
      clienteNome: body?.clienteNome ? String(body.clienteNome) : undefined,
      observacoes: body?.observacoes ? String(body.observacoes) : undefined,
    });
    return NextResponse.json({ ok: true, ...resultado });
  } catch (err: any) {
    if (err instanceof ComissaoError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    console.error('[comissoes/balcao]', err);
    return NextResponse.json({ error: 'Erro ao registrar comissão de balcão' }, { status: 500 });
  }
}
