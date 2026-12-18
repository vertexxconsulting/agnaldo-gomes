import { NextRequest, NextResponse } from 'next/server';
import { getLojaSettings, saveLojaSettings } from '@/lib/loja-settings';
import { requireAuth } from '@/lib/api-auth';

// Gestão que pode ver/editar a configuração completa (round-trip GET -> POST
// das telas admin/api, admin/sistema e admin/fidelidade).
const ROLES_GESTAO = ['studio_admin', 'studio_secretaria', 'loja_admin'] as const;

export async function GET() {
  try {
    const settings = await getLojaSettings();
    if (!settings) {
      return NextResponse.json({ error: 'Configurações não encontradas' }, { status: 404 });
    }

    // Gestão autenticada recebe a configuração completa.
    const auth = await requireAuth([...ROLES_GESTAO]);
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
  const auth = await requireAuth([...ROLES_GESTAO]);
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
