import { getSupabaseServiceClient } from '@/lib/supabase/server';

/**
 * Normaliza número de telefone para apenas dígitos.
 * Remove máscaras, parênteses, traços e espaços.
 */
export function normalizarTelefone(telefone: string | null | undefined): string {
  if (!telefone) return '';
  return String(telefone).replace(/\D/g, '');
}

export interface ClienteInput {
  id?: string;
  codigo?: number | null;
  nome: string;
  telefone: string;
  email?: string | null;
  cpf?: string | null;
  endereco?: string | null;
  nascimento?: string | null;
  observacoes?: string | null;
}

/**
 * Busca cliente no banco de forma resiliente a variações de formato telefônico
 * (com/sem DDI 55, com/sem 0 inicial, com/sem 9º dígito, ou busca por sufixo dos últimos 8 dígitos).
 */
export async function buscarClientePorTelefone(supabase: any, telefone: string | null | undefined) {
  if (!supabase || !telefone) return null;
  const clean = String(telefone).replace(/\D/g, '');
  if (clean.length < 8) return null;

  let semDdi = clean;
  if (clean.startsWith('55') && clean.length >= 12) {
    semDdi = clean.slice(2);
  } else if (clean.startsWith('0') && clean.length >= 11) {
    semDdi = clean.slice(1);
  }

  const candidates = new Set<string>();
  candidates.add(clean);
  candidates.add(semDdi);
  candidates.add('55' + semDdi);
  candidates.add('0' + semDdi);

  // Variação de 9º dígito móvel brasileiro (ex: 42 99153-4011 vs 42 9153-4011)
  if (semDdi.length === 11 && semDdi[2] === '9') {
    candidates.add(semDdi.slice(0, 2) + semDdi.slice(3));
  } else if (semDdi.length === 10) {
    candidates.add(semDdi.slice(0, 2) + '9' + semDdi.slice(2));
  }

  // 1. Busca direta pelas variações exatas
  const { data: directMatches, error: errDirect } = await supabase
    .from('salon_customers')
    .select('*')
    .in('phone', Array.from(candidates))
    .limit(1);

  if (!errDirect && directMatches && directMatches.length > 0) {
    return directMatches[0];
  }

  // 2. Fallback: busca por sufixo dos últimos 8 dígitos (ignora formatação legada ou pontuações no banco)
  const last8 = semDdi.slice(-8);
  if (last8.length === 8) {
    const { data: suffixMatches, error: errSuffix } = await supabase
      .from('salon_customers')
      .select('*')
      .ilike('phone', '%' + last8)
      .limit(5);

    if (!errSuffix && suffixMatches && suffixMatches.length > 0) {
      // Prioriza cliente com o mesmo DDD
      const ddd = semDdi.length >= 10 ? semDdi.slice(0, 2) : '';
      if (ddd) {
        const comMesmoDdd = suffixMatches.find((c: any) => {
          const cPhone = (c.phone || '').replace(/\D/g, '');
          return cPhone.includes(ddd);
        });
        if (comMesmoDdd) return comMesmoDdd;
      }
      return suffixMatches[0];
    }
  }

  return null;
}

export interface UpsertClienteOptions {
  /**
   * true SOMENTE para fluxos internos autenticados (ex.: POST /api/clientes
   * do admin): permite localizar por id/e-mail e sobrescrever campos.
   * Default (false) = modo público seguro: ignora `input.id`, vincula
   * cliente existente SÓ pelo telefone e nunca sobrescreve campo já
   * preenchido — só cria cadastro novo ou preenche campos vazios.
   * ATENÇÃO: chamador interno que edita cliente precisa passar
   * `{ permitirAtualizacao: true }` explicitamente, senão a edição
   * de campos preenchidos não persiste (comportamento intencional).
   */
  permitirAtualizacao?: boolean;
}

function campoVazio(valor: unknown): boolean {
  return valor === null || valor === undefined || (typeof valor === 'string' && valor.trim() === '');
}

/**
 * CRM SISTEMA MÃE — Single Source of Truth
 * Garante que o cliente exista no Supabase (salon_customers) sem duplicação.
 * Ver UpsertClienteOptions: default é o modo público que NÃO sobrescreve
 * cadastro existente (fase 3 — agendamento público não pode alterar
 * nome/CPF/e-mail/endereço de cliente já cadastrado só sabendo o telefone).
 */
export async function upsertClienteMae(input: ClienteInput, options: UpsertClienteOptions = {}) {
  const permitirAtualizacao = options.permitirAtualizacao === true;
  const supabase = await getSupabaseServiceClient();
  const phoneClean = normalizarTelefone(input.telefone);
  const emailClean = input.email ? String(input.email).trim().toLowerCase() : null;
  const nameClean = String(input.nome).trim();

  if (!nameClean || !phoneClean) {
    throw new Error('Nome e Telefone são obrigatórios no CRM.');
  }

  let clienteExistente: any = null;

  if (permitirAtualizacao) {
    // Fluxo interno: id (UUID válido) tem prioridade.
    const isUUID = input.id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.id);
    if (isUUID) {
      const { data } = await supabase
        .from('salon_customers')
        .select('*')
        .eq('id', input.id)
        .maybeSingle();
      clienteExistente = data;
    }
  }
  // Modo público: input.id é IGNORADO (veio do corpo da requisição).

  // Telefone é o identificador principal do salão (busca resiliente).
  if (!clienteExistente && phoneClean.length >= 8) {
    clienteExistente = await buscarClientePorTelefone(supabase, phoneClean);
  }

  if (permitirAtualizacao && !clienteExistente && emailClean) {
    // Só interno: no público, vincular por e-mail permitiria colar o
    // agendamento (e dados) no cadastro de outra pessoa.
    const { data } = await supabase
      .from('salon_customers')
      .select('*')
      .eq('email', emailClean)
      .maybeSingle();
    clienteExistente = data;
  }

  if (clienteExistente && !permitirAtualizacao) {
    // Modo público: só preenche campos VAZIOS, nunca substitui preenchidos
    // (inclui name e phone — o telefone gravado fica como está).
    const candidatos: Record<string, unknown> = {
      name: nameClean,
      codigo: input.codigo ?? null,
      email: emailClean,
      cpf: input.cpf ? String(input.cpf).trim() : null,
      address: input.endereco ? String(input.endereco).trim() : null,
      birth_date: input.nascimento || null,
      notes: input.observacoes ? String(input.observacoes).trim() : null,
    };
    const patch: Record<string, unknown> = {};
    for (const [campo, valor] of Object.entries(candidatos)) {
      if (!campoVazio(valor) && campoVazio(clienteExistente[campo])) {
        patch[campo] = valor;
      }
    }
    if (Object.keys(patch).length === 0) {
      return clienteExistente;
    }
    const { data, error } = await supabase
      .from('salon_customers')
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq('id', clienteExistente.id)
      .select('*')
      .single();
    if (error) throw error;
    return data;
  }

  const payload: any = {
    name: nameClean,
    phone: phoneClean,
    codigo: input.codigo !== undefined ? input.codigo : clienteExistente?.codigo,
    email: emailClean || clienteExistente?.email || null,
    cpf: input.cpf !== undefined ? input.cpf : clienteExistente?.cpf || null,
    address: input.endereco !== undefined ? input.endereco : clienteExistente?.address || null,
    birth_date: input.nascimento || clienteExistente?.birth_date || null,
    notes: input.observacoes !== undefined ? input.observacoes : clienteExistente?.notes || null,
    updated_at: new Date().toISOString(),
  };

  if (clienteExistente) {
    // Só chega aqui no modo interno (permitirAtualizacao).
    const { data, error } = await supabase
      .from('salon_customers')
      .update(payload)
      .eq('id', clienteExistente.id)
      .select('*')
      .single();

    if (error) throw error;
    return data;
  }

  // Novo cadastro (público ou interno).
  const { data, error } = await supabase
    .from('salon_customers')
    .insert({
      ...payload,
      created_at: new Date().toISOString(),
    })
    .select('*')
    .single();

  if (error) throw error;
  return data;
}

