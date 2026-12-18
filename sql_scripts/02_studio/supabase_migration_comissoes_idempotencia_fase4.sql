-- ==============================================================================
-- MIGRATION FASE 4B: IDEMPOTÊNCIA DE COMISSÕES (servidor)
-- ==============================================================================
-- Como aplicar: SQL Editor do Supabase, ANTES de subir o código da fase 4B
-- (a comissão de balcão usa a coluna external_ref; a sincronização de
-- agendamento funciona sem ela, mas sem o índice único uma corrida entre
-- duas sincronizações ainda pode duplicar). Faça backup/snapshot antes.
--
-- O que faz:
--   1. Adiciona salon_commissions.external_ref (chave de idempotência da
--      venda de balcão: 'balcao:<vendaRef>'; appointment_id fica NULL).
--   2. Deduplica comissões do mesmo (appointment_id, professional_id):
--      mantém a "melhor" linha (PAID > PARTIAL > PENDING, depois a mais
--      antiga) e apaga duplicatas PENDING sem parcela paga (parcelas caem
--      junto via ON DELETE CASCADE). Se sobrar duplicata PAID/PARTIAL, a
--      migration ABORTA sem apagar nada: dinheiro já pago duplicado exige
--      decisão manual da gestão antes de rodar de novo.
--   3. Cria índice único parcial (appointment_id, professional_id) onde
--      appointment_id não é nulo — vales/saques e balcão (appointment_id
--      NULL) continuam podendo repetir por profissional.
--   4. Cria índice único parcial em external_ref onde não é nulo.
--
-- Conferência prévia (opcional, rodar antes e olhar o resultado):
--   SELECT appointment_id, professional_id, count(*) AS qtd,
--          array_agg(status ORDER BY created_at) AS status_linhas
--   FROM salon_commissions
--   WHERE appointment_id IS NOT NULL
--   GROUP BY appointment_id, professional_id
--   HAVING count(*) > 1
--   ORDER BY qtd DESC;
-- ==============================================================================

BEGIN;

-- 1. Chave de idempotência externa (balcão)
ALTER TABLE salon_commissions
  ADD COLUMN IF NOT EXISTS external_ref TEXT;

COMMENT ON COLUMN salon_commissions.external_ref IS
  'Chave de idempotência de comissão avulsa sem agendamento (ex.: balcao:<vendaRef> da venda no estoque). NULL para comissão de agendamento e vale/saque.';

-- 2. Deduplicação segura de (appointment_id, professional_id)
DO $$
DECLARE
  duplicatas_pagas INT;
  apagadas INT;
BEGIN
  WITH ranqueadas AS (
    SELECT
      id,
      status,
      ROW_NUMBER() OVER (
        PARTITION BY appointment_id, professional_id
        ORDER BY
          CASE status WHEN 'PAID' THEN 0 WHEN 'PARTIAL' THEN 1 ELSE 2 END,
          created_at ASC,
          id ASC
      ) AS posicao
    FROM salon_commissions
    WHERE appointment_id IS NOT NULL
  ),
  duplicatas AS (
    SELECT id, status FROM ranqueadas WHERE posicao > 1
  )
  SELECT count(*) INTO duplicatas_pagas
  FROM duplicatas d
  WHERE d.status IN ('PAID', 'PARTIAL')
     OR EXISTS (
       SELECT 1 FROM salon_commission_installments i
       WHERE i.commission_id = d.id AND i.status = 'PAID'
     );

  IF duplicatas_pagas > 0 THEN
    RAISE EXCEPTION
      'Deduplicação abortada: % comissão(ões) duplicada(s) já paga(s)/parcial(is) para o mesmo agendamento+profissional. Resolva manualmente (estorno/ajuste) e rode a migration de novo. Nada foi apagado.',
      duplicatas_pagas;
  END IF;

  WITH ranqueadas AS (
    SELECT
      id,
      ROW_NUMBER() OVER (
        PARTITION BY appointment_id, professional_id
        ORDER BY
          CASE status WHEN 'PAID' THEN 0 WHEN 'PARTIAL' THEN 1 ELSE 2 END,
          created_at ASC,
          id ASC
      ) AS posicao
    FROM salon_commissions
    WHERE appointment_id IS NOT NULL
  )
  DELETE FROM salon_commissions c
  USING ranqueadas r
  WHERE c.id = r.id
    AND r.posicao > 1
    AND c.status = 'PENDING';

  GET DIAGNOSTICS apagadas = ROW_COUNT;
  RAISE NOTICE 'Comissões duplicadas PENDING removidas: %', apagadas;
END $$;

-- 3. Uma comissão por agendamento+profissional (vale/balcão ficam fora)
CREATE UNIQUE INDEX IF NOT EXISTS uq_salon_commissions_appointment_professional
  ON salon_commissions (appointment_id, professional_id)
  WHERE appointment_id IS NOT NULL;

-- 4. Uma comissão por venda de balcão (retry não duplica)
CREATE UNIQUE INDEX IF NOT EXISTS uq_salon_commissions_external_ref
  ON salon_commissions (external_ref)
  WHERE external_ref IS NOT NULL;

-- Apoio à leitura/substituição de parcelas na re-sincronização
CREATE INDEX IF NOT EXISTS idx_salon_commission_installments_commission
  ON salon_commission_installments (commission_id);

COMMIT;

-- ==============================================================================
-- FIM DA MIGRATION FASE 4B
-- ==============================================================================
