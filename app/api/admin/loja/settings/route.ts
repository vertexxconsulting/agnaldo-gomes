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
    // (valor_motoboy/valor_correios), envio_* nem fidelidade_ativa.
    return NextResponse.json({
      frete_gratis: settings.frete_gratis,
      frete_gratis_acima_de: settings.frete_gratis_acima_de,
      agendamento_ativo: settings.agendamento_ativo,
      whatsapp_contato: settings.whatsapp_contato ?? '',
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
