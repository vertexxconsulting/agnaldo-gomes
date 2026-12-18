import { createClient } from '@supabase/supabase-js';

// Client administrativo para configurações da loja (Executado APENAS no servidor)
export async function getSupabaseAdmin() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
}

export interface LojaSettings {
  cep_origem: string;
  prazo_manuseio: string;
  frete_gratis: boolean;
  frete_gratis_acima_de: string;
  valor_motoboy: string;
  valor_correios: string;
  envio_automatico: boolean;
  envio_manual: boolean;
  fidelidade_ativa: boolean;
  // Regra de pontos (fase 6). Opcionais: colunas criadas pelo
  // sql_scripts/fase6_fidelidade_pontos.sql; sem elas valem os padrões
  // de lib/fidelidade.ts (1 ponto/R$ 1; 100 pontos = R$ 5).
  fidelidade_pontos_por_real?: number;
  fidelidade_resgate_pontos?: number;
  fidelidade_resgate_valor?: number;
  agendamento_ativo: boolean;
  agendamento_direto?: boolean;
  whatsapp_contato?: string;
}

export async function getLojaSettings(): Promise<LojaSettings | null> {
  const supabaseAdmin = await getSupabaseAdmin();
  const { data, error } = await supabaseAdmin
    .from('loja_settings')
    .select('*')
    .single();

  if (error || !data) return null;

  return {
    cep_origem: data.cep_origem,
    prazo_manuseio: data.prazo_manuseio,
    frete_gratis: data.frete_gratis,
    frete_gratis_acima_de: data.frete_gratis_acima_de,
    valor_motoboy: data.valor_motoboy,
    valor_correios: data.valor_correios,
    envio_automatico: data.envio_automatico ?? false,
    envio_manual: data.envio_manual ?? true,
    fidelidade_ativa: data.fidelidade_ativa ?? true,
    fidelidade_pontos_por_real: data.fidelidade_pontos_por_real ?? undefined,
    fidelidade_resgate_pontos: data.fidelidade_resgate_pontos ?? undefined,
    fidelidade_resgate_valor: data.fidelidade_resgate_valor ?? undefined,
    agendamento_ativo: data.agendamento_ativo ?? true,
    agendamento_direto: data.agendamento_direto ?? false,
    whatsapp_contato: data.whatsapp_contato || '',
  };
}

export async function saveLojaSettings(settings: LojaSettings) {
  const supabaseAdmin = await getSupabaseAdmin();
  const payload = {
    id: 1,
    ...settings,
    updated_at: new Date().toISOString(),
  };
  const { error } = await supabaseAdmin.from('loja_settings').upsert(payload);
  if (!error) return { success: true };

  // Feature-detect: SQL da fase 6 ainda não aplicado (colunas de pontos
  // não existem). Salva o restante sem quebrar as telas de configuração;
  // a regra de pontos passa a persistir quando o SQL rodar.
  if (/fidelidade_(pontos_por_real|resgate_pontos|resgate_valor)/.test(error.message)) {
    const {
      fidelidade_pontos_por_real: _p,
      fidelidade_resgate_pontos: _r,
      fidelidade_resgate_valor: _v,
      ...semPontos
    } = payload;
    const retry = await supabaseAdmin.from('loja_settings').upsert(semPontos);
    if (!retry.error) return { success: true, regraPontosNaoPersistida: true };
    throw new Error(`Erro ao salvar configurações da loja: ${retry.error.message}`);
  }

  throw new Error(`Erro ao salvar configurações da loja: ${error.message}`);
}
