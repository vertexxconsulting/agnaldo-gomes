import { NextResponse } from 'next/server';
import { requireModulePermission } from '@/lib/api-auth';
import { supabaseAdmin } from '@/lib/supabase-admin';
import { syncStoreProductsFromInventory } from '@/lib/salon-stock-sync';
import {
  diferencasSaldoPreco,
  ehUuid,
  sanitizarProdutoEstoque,
} from '@/lib/estoque-regras';
import {
  EstoqueError,
  movimentacaoDeAjusteSaldo,
  registrarMovimentacaoEstoque,
  registrarTrilhaPreco,
} from '@/lib/estoque-server';

/**
 * Estoque do salão (auditoria fase 5, frente B).
 *
 * Mass assignment fechado: o POST não grava mais o corpo inteiro.
 * - Campos descritivos passam por allowlist validada
 *   (lib/estoque-regras.sanitizarProdutoEstoque); qualquer outro campo
 *   (id de outro registro, created_at, colunas futuras) é descartado.
 * - Saldo (stock_qty) e preço (cost_price/sale_price/price_per_gram)
 *   nunca são gravados direto: diferença de saldo vira movimentação
 *   IN/ADJUSTMENT e diferença de preço vira movimentação de trilha
 *   (qty 0), ambas com quem (e-mail da sessão), quando (created_at) e
 *   motivo (body.motivo ou padrão explícito do cadastro).
 * - DELETE é soft delete: desativa no salão E desativa o produto
 *   vinculado na loja (products.active=false, estoque zerado) — antes
 *   apagava a linha do salão e a loja continuava vendendo o vínculo
 *   órfão. Histórico de movimentações é preservado.
 */

export async function GET(req: Request) {
  const auth = await requireModulePermission('estoque', 'read', { profissional: 'read', auxiliar: 'read' });
  if (auth.error) return auth.error;

  try {
    const { searchParams } = new URL(req.url);
    const apenasAtivos = searchParams.get('apenasAtivos') === 'true';

    let query = supabaseAdmin
      .from('salon_inventory')
      .select('*')
      .order('name');

    if (apenasAtivos) {
      query = query.eq('active', true);
    }

    const { data, error } = await query;
    if (error) {
      console.error('[api/admin/estoque GET]', error);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json(data || []);
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

async function desativarNaLoja(inventoryId: string): Promise<void> {
  // active pode não existir em schema antigo: zera o estoque também,
  // que sozinho já tira o produto de venda no checkout.
  let { error } = await supabaseAdmin
    .from('products')
    .update({ active: false, stock_quantity: 0, updated_at: new Date().toISOString() })
    .eq('salon_inventory_id', inventoryId);
  if (error && (error.code === '42703' || /active|schema cache/i.test(error.message ?? ''))) {
    ({ error } = await supabaseAdmin
      .from('products')
      .update({ stock_quantity: 0, updated_at: new Date().toISOString() })
      .eq('salon_inventory_id', inventoryId));
  }
  if (error) throw new EstoqueError(`Erro ao desativar produto na loja: ${error.message}`, 500);
}

export async function POST(req: Request) {
  const auth = await requireModulePermission('estoque', 'write');
  if (auth.error) return auth.error;
  const autor = auth.user?.email || 'Gestão do Salão';

  try {
    const body = await req.json().catch(() => null);
    const id = body?.id;
    if (id != null && !ehUuid(id)) {
      return NextResponse.json({ error: 'ID do produto inválido.' }, { status: 400 });
    }
    const sanitizado = sanitizarProdutoEstoque(body, { criando: !id });
    if (!sanitizado.ok) {
      return NextResponse.json({ error: sanitizado.erro }, { status: sanitizado.status });
    }
    const { descritivo, saldoPreco, descartados, motivo } = sanitizado.valor;
    if (descartados.length > 0) {
      console.warn('[api/admin/estoque POST] campos fora da allowlist descartados:', descartados);
    }
    const motivoFinal = motivo || 'Ajuste pelo cadastro de estoque';

    if (id) {
      const { data: atual, error: atualErr } = await supabaseAdmin
        .from('salon_inventory')
        .select('*')
        .eq('id', id)
        .maybeSingle();
      if (atualErr) {
        return NextResponse.json({ error: atualErr.message }, { status: 500 });
      }
      if (!atual) {
        return NextResponse.json({ error: 'Produto não encontrado.' }, { status: 404 });
      }

      const { deltaSaldo, precosAlterados } = diferencasSaldoPreco(atual, saldoPreco);

      // Preço: grava só os campos de preço alterados, com trilha antes.
      // Se a trilha falhar, preço não muda (erro sobe).
      const patchPreco: Record<string, unknown> = {};
      for (const alt of precosAlterados) patchPreco[alt.campo] = alt.para;
      if (precosAlterados.length > 0) {
        await registrarTrilhaPreco({
          inventoryId: id,
          descricao: precosAlterados
            .map((a) => `${a.campo} ${a.de ?? '—'} → ${a.para ?? '—'}`)
            .join('; '),
          motivo: motivoFinal,
          createdBy: autor,
        });
      }

      const patch = { ...descritivo, ...patchPreco, updated_at: new Date().toISOString() };
      const { data, error } = await supabaseAdmin
        .from('salon_inventory')
        .update(patch)
        .eq('id', id)
        .select('*')
        .single();
      if (error) {
        console.error('[api/admin/estoque POST update]', error);
        return NextResponse.json({ error: error.message }, { status: 500 });
      }

      // Saldo: só via movimentação (delta), nunca update direto.
      let stockQty = Number(data?.stock_qty ?? atual.stock_qty ?? 0);
      if (deltaSaldo !== 0) {
        const resultado = await registrarMovimentacaoEstoque(
          movimentacaoDeAjusteSaldo({ inventoryId: id, deltaSaldo, motivo: motivoFinal }),
          autor
        );
        stockQty = resultado.stockQty ?? stockQty + deltaSaldo;
      }

      if (descritivo.active === false) {
        await desativarNaLoja(id);
      } else {
        await syncStoreProductsFromInventory(id, stockQty, data?.image_url).catch((err) =>
          console.error('[api/admin/estoque POST] sync loja falhou:', err)
        );
      }
      return NextResponse.json({
        ok: true,
        id,
        data: { ...data, stock_qty: stockQty },
        saldoAjustadoViaMovimentacao: deltaSaldo !== 0,
        precoAlteradoComTrilha: precosAlterados.length > 0,
      });
    }

    // Criação: nasce com saldo 0; estoque inicial entra como
    // movimentação IN com trilha. Preço inicial também fica na trilha.
    const insertRow: Record<string, unknown> = {
      ...descritivo,
      stock_qty: 0,
      cost_price: saldoPreco.cost_price ?? 0,
      sale_price: saldoPreco.sale_price ?? null,
      price_per_gram: saldoPreco.price_per_gram ?? null,
    };
    const { data, error } = await supabaseAdmin
      .from('salon_inventory')
      .insert(insertRow)
      .select('*')
      .single();
    if (error) {
      console.error('[api/admin/estoque POST insert]', error);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    let stockQty = 0;
    const saldoInicial = saldoPreco.stock_qty ?? 0;
    if (saldoInicial > 0) {
      const resultado = await registrarMovimentacaoEstoque(
        {
          inventoryId: data.id,
          tipo: 'IN',
          qty: saldoInicial,
          appointmentId: null,
          notes: 'Estoque inicial do cadastro',
          unitCost: saldoPreco.cost_price ?? null,
          motivo: motivoFinal,
          permitirSaldoNegativo: false,
          idempotencyKey: `estoque-inicial:${data.id}`,
        },
        autor
      );
      stockQty = resultado.stockQty ?? saldoInicial;
    } else {
      await registrarTrilhaPreco({
        inventoryId: data.id,
        descricao: `cadastro inicial cost_price=${insertRow.cost_price} sale_price=${insertRow.sale_price ?? '—'} price_per_gram=${insertRow.price_per_gram ?? '—'}`,
        motivo: motivoFinal,
        createdBy: autor,
        idempotencyKey: `estoque-inicial-preco:${data.id}`,
      });
    }

    return NextResponse.json({
      ok: true,
      id: data?.id,
      data: { ...data, stock_qty: stockQty },
    });
  } catch (err: any) {
    if (err instanceof EstoqueError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    }
    console.error('[api/admin/estoque POST]', err);
    return NextResponse.json({ error: err.message || 'Erro interno' }, { status: 500 });
  }
}

export async function DELETE(req: Request) {
  const auth = await requireModulePermission('estoque', 'write');
  if (auth.error) return auth.error;
  const autor = auth.user?.email || 'Gestão do Salão';

  try {
    const { searchParams } = new URL(req.url);
    const id = searchParams.get('id');
    if (!id || !ehUuid(id)) {
      return NextResponse.json({ error: 'ID do produto é obrigatório.' }, { status: 400 });
    }
    const motivo = searchParams.get('motivo')?.trim().slice(0, 500) || 'Exclusão pelo cadastro de estoque';

    const { data: atual, error: atualErr } = await supabaseAdmin
      .from('salon_inventory')
      .select('id, active')
      .eq('id', id)
      .maybeSingle();
    if (atualErr) return NextResponse.json({ error: atualErr.message }, { status: 500 });
    if (!atual) return NextResponse.json({ error: 'Produto não encontrado.' }, { status: 404 });

    // Soft delete no salão (histórico preservado) + desativa na loja.
    const { error } = await supabaseAdmin
      .from('salon_inventory')
      .update({ active: false, allow_sale: false, updated_at: new Date().toISOString() })
      .eq('id', id);
    if (error) {
      console.error('[api/admin/estoque DELETE]', error);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    await desativarNaLoja(id);
    await registrarTrilhaPreco({
      inventoryId: id,
      descricao: 'produto desativado (soft delete) e retirado da loja',
      motivo,
      createdBy: autor,
    }).catch((err) => console.error('[api/admin/estoque DELETE] trilha falhou:', err));

    return NextResponse.json({ ok: true, desativado: true });
  } catch (err: any) {
    if (err instanceof EstoqueError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    }
    return NextResponse.json({ error: err.message || 'Erro interno' }, { status: 500 });
  }
}
