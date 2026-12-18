-- ==============================================================================
-- MIGRATION FASE 5B: CAIXA e PARCELA — autor, idempotência e travas no banco
-- ==============================================================================
-- Como aplicar: SQL Editor do Supabase, ANTES de subir o código da fase 5
-- (o código funciona sem ela: autor cai p/ trilha em notes/descrição e a
-- dedupe de lançamento fica só na trava de estado; com ela, external_ref
-- único impede lançamento duplicado no caixa e paid_by/closed_by/
-- created_by registram o autor em coluna).
-- Faça backup/snapshot antes.
--
-- O que faz:
--   1. caixa_diario.closed_by; financial_transactions.created_by +
--      external_ref (único parcial — ex.: 'parcela:<id>',
--      'agendamento:<id>'); salon_commission_installments.paid_by.
--   2. Um único caixa OPEN (índice único parcial). Se houver mais de um
--      aberto hoje, a migration ABORTA pedindo fechar os extras antes.
--   3. CHECKs NOT VALID (valem p/ linhas novas, legado não bloqueia):
--      status do caixa, saldos >= 0, amount > 0, enums de lançamento.
-- ==============================================================================

BEGIN;

-- 1. Autor e referência de idempotência
ALTER TABLE caixa_diario ADD COLUMN IF NOT EXISTS closed_by VARCHAR(255);
ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS created_by VARCHAR(255);
ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS external_ref TEXT;
ALTER TABLE salon_commission_installments ADD COLUMN IF NOT EXISTS paid_by TEXT;

COMMENT ON COLUMN financial_transactions.external_ref IS
  'Chave de idempotência do lançamento (ex.: parcela:<id> da comissão, agendamento:<id> do recebimento em dinheiro). NULL = lançamento manual sem dedupe.';

CREATE UNIQUE INDEX IF NOT EXISTS uq_financial_transactions_external_ref
  ON financial_transactions (external_ref)
  WHERE external_ref IS NOT NULL;

-- 2. Um único caixa aberto
DO $$
DECLARE
  abertos INT;
BEGIN
  SELECT count(*) INTO abertos FROM caixa_diario WHERE status = 'OPEN';
  IF abertos > 1 THEN
    RAISE EXCEPTION
      'Existem % caixas OPEN. Feche os extras pela tela de Pagamentos e rode a migration de novo. Nada foi alterado.', abertos;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_caixa_diario_um_aberto
  ON caixa_diario ((status))
  WHERE status = 'OPEN';

-- 3. CHECKs p/ linhas novas (NOT VALID: legado fora do padrão não aborta;
--    validar depois com ALTER TABLE ... VALIDATE CONSTRAINT quando limpo)
ALTER TABLE caixa_diario
  ADD CONSTRAINT ck_caixa_diario_status
  CHECK (status IN ('OPEN', 'CLOSED')) NOT VALID;
ALTER TABLE caixa_diario
  ADD CONSTRAINT ck_caixa_diario_opening_balance
  CHECK (opening_balance >= 0) NOT VALID;
ALTER TABLE caixa_diario
  ADD CONSTRAINT ck_caixa_diario_closing_balance
  CHECK (closing_balance IS NULL OR closing_balance >= 0) NOT VALID;

ALTER TABLE financial_transactions
  ADD CONSTRAINT ck_financial_transactions_type
  CHECK (type IN ('INCOME', 'EXPENSE')) NOT VALID;
ALTER TABLE financial_transactions
  ADD CONSTRAINT ck_financial_transactions_category
  CHECK (category IN ('PAYROLL', 'MAINTENANCE', 'SUPPLIES', 'BILLS', 'OTHER', 'SERVICE', 'PRODUCT', 'COMMISSION')) NOT VALID;
ALTER TABLE financial_transactions
  ADD CONSTRAINT ck_financial_transactions_amount
  CHECK (amount > 0) NOT VALID;
ALTER TABLE financial_transactions
  ADD CONSTRAINT ck_financial_transactions_payment_method
  CHECK (payment_method IS NULL OR payment_method IN ('DINHEIRO', 'PIX', 'CARTAO', 'CARTAO_CREDITO', 'CARTAO_DEBITO', 'TRANSFERENCIA', 'BOLETO', 'OUTRO')) NOT VALID;
ALTER TABLE financial_transactions
  ADD CONSTRAINT ck_financial_transactions_status
  CHECK (status IS NULL OR status IN ('PAID', 'PENDING')) NOT VALID;

COMMIT;
