-- ==============================================================================
-- MIGRATION FASE 5A: AGENDA — solicitação pública, idempotência e trava
-- anti-corrida (advisory lock) na criação de agendamentos.
--
-- Como aplicar: SQL Editor do Supabase. Faça backup/snapshot antes.
-- O código da fase 5A funciona SEM esta migration (checagens em memória,
-- solicitação gravada como PENDING + _meta, insert direto), mas só com
-- ela valem: status REQUESTED, idempotência garantida por índice único
-- e a trava transacional que impede dois pedidos simultâneos no mesmo
-- horário. Aplique ANTES de considerar a corrida fechada.
--
-- O que faz:
--   1. Enum appointment_status ganha 'REQUESTED' (solicitação pública
--      sem horário definido; a secretaria define data/hora depois).
--      Não ocupa horário. (Fora de transação: ADD VALUE não pode ser
--      usado na mesma transação em que é criado.)
--   2. salon_appointments.idempotency_key (texto) + índice único parcial:
--      mesma chave = mesmo agendamento (duplo clique/retry não duplica;
--      recorrência usa uma chave por ocorrência).
--   3. salon_appointments.cancelado_em (o código já escrevia nela sem
--      migration correspondente).
--   4. Índices de conflito (professional_id, date) e (date).
--   5. RPC agenda_criar_agendamentos(payloads, permitir_sobreposicao,
--      forcar_bloqueio): advisory_xact_lock por profissional+data
--      (titular e auxiliares), idempotência, conflito (status que ocupam:
--      PENDING/CONFIRMED/IN_PROGRESS, titular ou auxiliar) e bloqueio/
--      férias (salon_schedule_blocks.start_time/end_time timestamptz),
--      inserindo 1..N linhas na mesma transação. Erros:
--      AGENDA_CONFLITO / AGENDA_BLOQUEIO.
-- ==============================================================================

-- 1. Status de solicitação (fora de BEGIN de propósito)
ALTER TYPE appointment_status ADD VALUE IF NOT EXISTS 'REQUESTED';

BEGIN;

-- 2. Chave de idempotência
ALTER TABLE salon_appointments
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

COMMENT ON COLUMN salon_appointments.idempotency_key IS
  'Chave de idempotência da criação (header/body). Mesma chave devolve o agendamento original sem duplicar. Recorrência: uma chave por ocorrência (chave:data).';

CREATE UNIQUE INDEX IF NOT EXISTS idx_salon_appointments_idempotency_key
  ON salon_appointments (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- 3. Momento do cancelamento
ALTER TABLE salon_appointments
  ADD COLUMN IF NOT EXISTS cancelado_em TIMESTAMPTZ;

COMMENT ON COLUMN salon_appointments.cancelado_em IS
  'Quando o agendamento foi cancelado (NULL se nunca cancelado).';

-- 4. Índices das checagens de conflito
CREATE INDEX IF NOT EXISTS idx_salon_appointments_prof_date
  ON salon_appointments (professional_id, date);
CREATE INDEX IF NOT EXISTS idx_salon_appointments_date
  ON salon_appointments (date);

-- 5. RPC de criação com trava
CREATE OR REPLACE FUNCTION public.agenda_criar_agendamentos(
  p_payloads JSONB,
  p_permitir_sobreposicao BOOLEAN DEFAULT false,
  p_forcar_bloqueio BOOLEAN DEFAULT false
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_payload JSONB;
  v_profs UUID[];
  v_prof UUID;
  v_date DATE;
  v_start TIME;
  v_end TIME;
  v_status TEXT;
  v_key TEXT;
  v_existing salon_appointments%ROWTYPE;
  v_row salon_appointments%ROWTYPE;
  v_result JSONB := '[]'::jsonb;
BEGIN
  IF p_payloads IS NULL OR jsonb_typeof(p_payloads) <> 'array'
     OR jsonb_array_length(p_payloads) = 0 THEN
    RAISE EXCEPTION 'AGENDA_PAYLOAD_INVALIDO';
  END IF;

  FOR v_payload IN SELECT * FROM jsonb_array_elements(p_payloads)
  LOOP
    v_date := (v_payload->>'date')::date;
    v_start := (v_payload->>'start_time')::time;
    v_end := (v_payload->>'end_time')::time;
    v_status := COALESCE(v_payload->>'status', 'PENDING');
    v_key := NULLIF(btrim(COALESCE(v_payload->>'idempotency_key', '')), '');

    -- Titular + auxiliares, ordenados (ordem fixa evita deadlock)
    SELECT ARRAY(
      SELECT DISTINCT x FROM (
        SELECT (v_payload->>'professional_id')::uuid AS x
        UNION
        SELECT (jsonb_array_elements_text(
          COALESCE(v_payload->'assistant_ids', '[]'::jsonb)))::uuid
      ) s ORDER BY x
    ) INTO v_profs;

    -- Trava por profissional+data até o fim da transação
    FOREACH v_prof IN ARRAY v_profs LOOP
      PERFORM pg_advisory_xact_lock(
        hashtext('agenda:' || v_prof::text || ':' || v_date::text));
    END LOOP;

    -- Idempotência: mesma chave devolve a linha original
    IF v_key IS NOT NULL THEN
      SELECT * INTO v_existing
      FROM salon_appointments
      WHERE idempotency_key = v_key;
      IF FOUND THEN
        v_result := v_result || (to_jsonb(v_existing)
          || jsonb_build_object('_ja_existia', true));
        CONTINUE;
      END IF;
    END IF;

    -- Solicitação sem horário (REQUESTED ou duração zero) não ocupa
    -- slot: sem checagem de conflito/bloqueio.
    IF v_status <> 'REQUESTED' AND v_end > v_start THEN
      -- Bloqueios/férias (start_time/end_time são timestamptz;
      -- horário do salão em America/Sao_Paulo)
      IF NOT COALESCE(p_forcar_bloqueio, false) AND EXISTS (
        SELECT 1 FROM salon_schedule_blocks b
        WHERE b.professional_id = ANY (v_profs)
          AND b.start_time < ((v_date + v_end)::timestamp
                AT TIME ZONE 'America/Sao_Paulo')
          AND b.end_time > ((v_date + v_start)::timestamp
                AT TIME ZONE 'America/Sao_Paulo')
      ) THEN
        RAISE EXCEPTION 'AGENDA_BLOQUEIO';
      END IF;

      -- Conflito com quem ocupa horário (titular ou auxiliar; legado
      -- _meta.auxiliares_ids incluído; solicitação PENDING+_meta fora)
      IF NOT COALESCE(p_permitir_sobreposicao, false) AND EXISTS (
        SELECT 1 FROM salon_appointments a
        WHERE a.date = v_date
          AND a.status::text IN ('PENDING', 'CONFIRMED', 'IN_PROGRESS')
          AND a.end_time > a.start_time
          AND a.start_time < v_end
          AND a.end_time > v_start
          AND NOT (COALESCE(a.sub_services, '[]'::jsonb) @>
            '[{"_meta": true, "solicitacao_sem_horario": true}]'::jsonb)
          AND (
            a.professional_id = ANY (v_profs)
            OR COALESCE(a.assistant_ids, '{}'::uuid[]) && v_profs
            OR EXISTS (
              SELECT 1
              FROM jsonb_array_elements(COALESCE(a.sub_services, '[]'::jsonb)) e
              WHERE e->'_meta' = 'true'::jsonb
                AND EXISTS (
                  SELECT 1
                  FROM jsonb_array_elements_text(
                    COALESCE(e->'auxiliares_ids', '[]'::jsonb)) aux
                  WHERE aux::uuid = ANY (v_profs)
                )
            )
          )
      ) THEN
        RAISE EXCEPTION 'AGENDA_CONFLITO';
      END IF;
    END IF;

    INSERT INTO salon_appointments (
      customer_id, professional_id, service_id, date, start_time, end_time,
      status, channel, is_fixed, recurrence_type, recurrence_custom_day,
      sub_services, allow_overlap, assistant_ids, idempotency_key
    ) VALUES (
      (v_payload->>'customer_id')::uuid,
      (v_payload->>'professional_id')::uuid,
      (v_payload->>'service_id')::uuid,
      v_date,
      v_start,
      v_end,
      v_status::appointment_status,
      COALESCE(v_payload->>'channel', 'RECEPTION')::appointment_channel,
      COALESCE((v_payload->>'is_fixed')::boolean, false),
      NULLIF(v_payload->>'recurrence_type', '')::appointment_recurrence,
      NULLIF(v_payload->>'recurrence_custom_day', '')::integer,
      v_payload->'sub_services',
      COALESCE((v_payload->>'allow_overlap')::boolean, false),
      COALESCE(
        ARRAY(SELECT (jsonb_array_elements_text(v_payload->'assistant_ids'))::uuid),
        '{}'::uuid[]),
      v_key
    )
    RETURNING * INTO v_row;

    v_result := v_result || to_jsonb(v_row);
  END LOOP;

  RETURN v_result;
END;
$$;

-- Só o servidor (service role) chama; nunca anon/authenticated direto.
REVOKE ALL ON FUNCTION public.agenda_criar_agendamentos(JSONB, BOOLEAN, BOOLEAN)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.agenda_criar_agendamentos(JSONB, BOOLEAN, BOOLEAN)
  TO service_role;

COMMIT;
