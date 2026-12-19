/**
 * Detecção de profissional AUXILIAR (sem cadeira própria) a partir da
 * linha crua de `salon_professionals`.
 *
 * Mesma semântica de `mapProfissional` (lib/supabase-queries.ts), que é
 * quem alimenta as telas admin: auxiliar é quem tem "auxiliar" na
 * categoria, ou — quando a categoria não é explicitamente outra
 * (ex.: "Unhas", "Cabeleireira") — flag/cargo/especialidade de auxiliar,
 * incluindo `_meta.is_auxiliar` dentro de `weekly_schedule`.
 *
 * Usado no servidor para a vitrine pública do agendamento (auxiliar não
 * aparece para o cliente escolher) e para barrar agendamento público
 * direto com auxiliar. `weekly_schedule` é lido só aqui no servidor e
 * nunca exposto na resposta pública.
 */
export interface ProfissionalRowAuxiliar {
  categoria?: string | null;
  category?: string | null;
  role_title?: string | null;
  cargo?: string | null;
  specialties?: unknown;
  is_auxiliar?: boolean | null;
  weekly_schedule?: unknown;
}

function contemAuxiliar(valor: unknown): boolean {
  return typeof valor === 'string' && valor.toLowerCase().includes('auxiliar');
}

export function ehProfissionalAuxiliar(row: ProfissionalRowAuxiliar | null | undefined): boolean {
  if (!row) return false;

  const rawCat = row.categoria ?? row.category ?? null;
  const categoria = typeof rawCat === 'string' && rawCat.trim() ? rawCat.trim() : null;
  if (contemAuxiliar(categoria)) return true;

  // Categoria explicitamente de cadeira própria (ex.: "Unhas",
  // "Cabeleireira / Colorista") vence flags legadas de auxiliar —
  // mesmo critério do mapProfissional das telas admin.
  const categoriaExplicitaNaoAuxiliar = Boolean(
    categoria &&
    categoria.toLowerCase() !== 'cabelo' &&
    !contemAuxiliar(categoria),
  );
  if (categoriaExplicitaNaoAuxiliar) return false;

  const sched = (row.weekly_schedule ?? {}) as { _meta?: Record<string, unknown> };
  const meta = sched && typeof sched === 'object' ? sched._meta : undefined;
  const cargo = row.cargo ?? row.role_title ?? meta?.role_title ?? meta?.cargo ?? null;

  return Boolean(
    row.is_auxiliar ||
    meta?.is_auxiliar ||
    contemAuxiliar(cargo) ||
    (Array.isArray(row.specialties) && row.specialties.some(contemAuxiliar)),
  );
}
