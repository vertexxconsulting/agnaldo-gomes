-- ==============================================================================
-- MIGRATION FASE 5B: ESTOQUE DO SALÃO — movimentação transacional e idempotente
-- ==============================================================================
-- Como aplicar: SQL Editor do Supabase, ANTES de subir o código da fase 5
-- (o código funciona sem ela com fallback em TS, mas a garantia forte —
-- transação única + índice único de idempotência — só vale com a migration).
-- Faça backup/snapshot antes.
--
-- O que faz:
--   1. salon_inventory_movements.idempotency_key + índice único parcial:
--      reexecutar o fechamento com a mesma baixa não baixa 2x.
--   2. RPC registrar_movimentacao_estoque: lock da linha do produto,
--      checagem de saldo (saída acima do saldo é recusada, salvo override
--      explícito com motivo), insert da movimentação e update do saldo na
--      MESMA transação. Erro = rollback total, nada fica pela metade.
-- ==============================================================================

BEGIN;

-- 1. Chave de idempotência da movimentação
ALTER TABLE salon_inventory_movements
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

COMMENT ON COLUMN salon_inventory_movements.idempotency_key IS
  'Chave de idempotência da movimentação (ex.: appt:<agendamento>:OUT_PROCEDURE:<produto>:<qty>:<hash-nota>, loja-pago:<pedido>:<produto>:<ja-baixado>). NULL = movimentação manual sem dedupe.';

CREATE UNIQUE INDEX IF NOT EXISTS uq_salon_inventory_movements_idempotency
  ON salon_inventory_movements (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- Apoio à dedupe/conferência por agendamento e por pedido (nota)
CREATE INDEX IF NOT EXISTS idx_salon_inventory_movements_appointment
  ON salon_inventory_movements (appointment_id, inventory_id, type)
  WHERE appointment_id IS NOT NULL;

-- 2. RPC transacional de movimentação
CREATE OR REPLACE FUNCTION registrar_movimentacao_estoque(
  p_inventory_id UUID,
  p_type TEXT,
  p_qty DECIMAL,
  p_appointment_id UUID DEFAULT NULL,
  p_notes TEXT DEFAULT NULL,
  p_created_by TEXT DEFAULT NULL,
  p_unit_cost DECIMAL DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL,
  p_permitir_saldo_negativo BOOLEAN DEFAULT FALSE
)
RETURNS JSONB AS $$
DECLARE
  v_inv RECORD;
  v_delta DECIMAL;
  v_novo_saldo DECIMAL;
  v_movement_id UUID;
BEGIN
  IF p_type NOT IN ('IN', 'OUT_SALE', 'OUT_PROCEDURE', 'ADJUSTMENT') THEN
    RETURN jsonb_build_object('error', 'Tipo de movimentação inválido', 'code', 'INVALID_TYPE');
  END IF;
  IF p_qty IS NULL OR p_qty <= 0 THEN
    RETURN jsonb_build_object('error', 'Quantidade inválida', 'code', 'INVALID_QTY');
  END IF;

  -- Lock da linha: baixas simultâneas do mesmo produto serializam aqui.
  SELECT id, stock_qty INTO v_inv
  FROM salon_inventory
  WHERE id = p_inventory_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Produto de estoque não encontrado', 'code', 'INVENTORY_NOT_FOUND');
  END IF;

  -- Idempotência: mesma chave = mesma baixa já aplicada.
  IF p_idempotency_key IS NOT NULL AND btrim(p_idempotency_key) <> '' THEN
    SELECT id INTO v_movement_id
    FROM salon_inventory_movements
    WHERE idempotency_key = p_idempotency_key;
    IF FOUND THEN
      RETURN jsonb_build_object(
        'success', true,
        'duplicate', true,
        'movement_id', v_movement_id,
        'stock_qty', v_inv.stock_qty
      );
    END IF;
  END IF;

  v_delta := CASE WHEN p_type = 'IN' THEN abs(p_qty) ELSE -abs(p_qty) END;
  v_novo_saldo := COALESCE(v_inv.stock_qty, 0) + v_delta;

  IF v_delta < 0 AND v_novo_saldo < 0 AND NOT COALESCE(p_permitir_saldo_negativo, FALSE) THEN
    RETURN jsonb_build_object(
      'error', 'Saldo insuficiente: disponível ' || COALESCE(v_inv.stock_qty, 0) ||
               ', baixa de ' || abs(p_qty) || '. Registre a entrada do produto e reexecute.',
      'code', 'SALDO_INSUFICIENTE',
      'available', COALESCE(v_inv.stock_qty, 0),
      'requested', abs(p_qty)
    );
  END IF;

  BEGIN
    INSERT INTO salon_inventory_movements (
      inventory_id, type, qty, unit_cost, appointment_id, notes, created_by, idempotency_key
    ) VALUES (
      p_inventory_id, p_type, abs(p_qty), p_unit_cost, p_appointment_id,
      p_notes, p_created_by, NULLIF(btrim(COALESCE(p_idempotency_key, '')), '')
    )
    RETURNING id INTO v_movement_id;
  EXCEPTION
    WHEN unique_violation THEN
      -- Corrida com a mesma chave: a outra transação venceu e já baixou.
      RETURN jsonb_build_object(
        'success', true,
        'duplicate', true,
        'movement_id', NULL,
        'stock_qty', v_inv.stock_qty
      );
  END;

  UPDATE salon_inventory
  SET stock_qty = v_novo_saldo, updated_at = now()
  WHERE id = p_inventory_id;

  RETURN jsonb_build_object(
    'success', true,
    'duplicate', false,
    'movement_id', v_movement_id,
    'stock_qty', v_novo_saldo
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- A RPC é chamada só pelo servidor (service role). Sem EXECUTE p/ anon:
-- movimentação de estoque não é operação pública.
REVOKE EXECUTE ON FUNCTION registrar_movimentacao_estoque(
  UUID, TEXT, DECIMAL, UUID, TEXT, TEXT, DECIMAL, TEXT, BOOLEAN
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION registrar_movimentacao_estoque(
  UUID, TEXT, DECIMAL, UUID, TEXT, TEXT, DECIMAL, TEXT, BOOLEAN
) TO service_role;

COMMIT;

-- ==============================================================================
-- OPCIONAL / DEPOIS (não rodar junto): fechar escrita direta no estoque.
-- Pré-requisito: front apontando registrarMovimentacao/salvarProdutoEstoque
-- para as rotas /api/admin/estoque* (sem fallback client-side). Hoje as
-- policies de salon_inventory/movements são USING(true) e a anon key
-- escreve direto. Depois do wiring, substituir por leitura autenticada e
-- escrita só service_role, ex.:
--   DROP POLICY "Admin full access salon_inventory" ON salon_inventory;
--   CREATE POLICY "estoque leitura equipe" ON salon_inventory
--     FOR SELECT TO authenticated USING (true);
--   (idem movements; INSERT/UPDATE/DELETE sem policy = só service_role)
-- ==============================================================================
