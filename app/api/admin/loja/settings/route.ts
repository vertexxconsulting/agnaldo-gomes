import { NextRequest, NextResponse } from 'next/server';
import { getLojaSettings, saveLojaSettings } from '@/lib/loja-settings';
import { requireModulePermission } from '@/lib/api-auth';

// Configuração completa (round-trip GET -> POST das telas admin/api,
// admin/sistema e admin/fidelidade): módulo loja_configuracoes
// (loja_admin/ADMIN) + studio_admin gestor. Secretária não vê nem edita
// o completo; o GET público abaixo devolve só o subconjunto não-sensível
// usado pelo layout da loja e pela página pública de agendamento.

export async function GET() {
  try {
    const settings = await getLojaSettings();
    if (!settings) {
      return NextResponse.json({ error: 'Configurações não encontradas' }, { status: 404 });
    }

    // Gestão autenticada recebe a configuração completa.
    const auth = await requireModulePermission('loja_configuracoes', 'read', { allowRoles: ['studio_admin'] });
    if (!auth.error) {
      return NextResponse.json(settings);
    }

    // Público (layout da loja e página de agendamento): só campos não-sensíveis
    // já exibidos nessas telas. Não expor cep_origem, valores internos de frete
    // (valor_motoboy/valor_correios) nem envio_*. A regra de fidelidade é
    // material de vitrine (a loja anuncia pontos quando o programa está
    // ligado e esconde a faixa quando desligado — fase 6).
    return NextResponse.json({
      frete_gratis: settings.frete_gratis,
      frete_gratis_acima_de: settings.frete_gratis_acima_de,
      agendamento_ativo: settings.agendamento_ativo,
      whatsapp_contato: settings.whatsapp_contato ?? '',
      fidelidade_ativa: settings.fidelidade_ativa,
      fidelidade_pontos_por_real: settings.fidelidade_pontos_por_real ?? null,
      fidelidade_resgate_pontos: settings.fidelidade_resgate_pontos ?? null,
      fidelidade_resgate_valor: settings.fidelidade_resgate_valor ?? null,
    });
  } catch (error: any) {
    console.error('Erro na API Loja Settings GET:', error);
    return NextResponse.json({ error: 'Erro interno ao carregar configurações' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const auth = await requireModulePermission('loja_configuracoes', 'write', { allowRoles: ['studio_admin'] });
  if (auth.error) return auth.error;

  try {
    const settings = await req.json();
    const result = await saveLojaSettings(settings);

    if (result.success) {
      return NextResponse.json({ success: true, message: 'Configurações salvas com sucesso!' });
    } else {
      return NextResponse.json({ error: 'Erro ao salvar configurações' }, { status: 400 });
    }
  } catch (error: any) {
    console.error('Erro na API Loja Settings POST:', error);
    return NextResponse.json({ error: 'Erro interno ao salvar configurações' }, { status: 500 });
  }
}
