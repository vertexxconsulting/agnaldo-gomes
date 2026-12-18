-- ==============================================================================
-- MIGRATION FASE 5B: LOJA — devolução de estoque e expiração de pendente
-- ==============================================================================
-- Como aplicar: SQL Editor do Supabase, ANTES de subir o código da fase 5
-- (o código funciona sem ela de forma degradada: devolução protegida pela
-- transição de status + marcador de movimentação; com ela, o claim em
-- orders.stock_restored_at torna a devolução idempotente também p/
-- produto sem vínculo com o salão e habilita a reconciliação do cron).
-- Faça backup/snapshot antes.
--
-- O que faz:
--   1. orders.stock_restored_at (claim de devolução já feita).
--   2. Backfill: cancelado antigo (>7 dias) é marcado como já devolvido
--      p/ a reconciliação não ressuscitar estoque ajustado manualmente.
--   3. Índice p/ varredura de PENDING_PAYMENT expirado.
--   4. Trigger de baixa do salão no PAID reescrito: agrupado por item,
--      idempotente por saldo líquido (OUT − devolução IN) e com a mesma
--      idempotency_key que o código usa — trigger e app não baixam 2x,
--      e pagar de novo após estorno re-baixa só a diferença.
--   (A RPC create_order_with_stock_check já valida todos os itens antes
--   de baixar qualquer um desde a fase 2 — sem baixa parcial em erro;
--   nada a mudar nela nesta fase.)
-- ==============================================================================

BEGIN;

-- 1. Claim de devolução
ALTER TABLE orders ADD COLUMN IF NOT EXISTS stock_restored_at TIMESTAMPTZ;

COMMENT ON COLUMN orders.stock_restored_at IS
  'Quando o estoque do pedido cancelado/estornado/expirado foi devolvido. NULL + status CANCELLED recente = devolução pendente (cron reconcilia). Limpo quando o pedido volta a PAID.';

-- Coluna de idempotência das movimentações (também criada na migration
-- de estoque da fase 5; IF NOT EXISTS torna as duas independentes).
ALTER TABLE salon_inventory_movements
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_salon_inventory_movements_idempotency
  ON salon_inventory_movements (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- 2. Backfill de cancelamentos antigos
UPDATE orders
SET stock_restored_at = now()
WHERE status = 'CANCELLED'
  AND stock_restored_at IS NULL
  AND updated_at < now() - interval '7 days';

-- 3. Varredura de pendentes expirados
CREATE INDEX IF NOT EXISTS idx_orders_pending_expiry
  ON orders (status, created_at)
  WHERE status = 'PENDING_PAYMENT';

-- 4. Trigger de baixa do salão no PAID (idempotente por saldo líquido)
CREATE OR REPLACE FUNCTION sync_store_order_to_salon_inventory()
RETURNS TRIGGER AS $$
DECLARE
  item RECORD;
  v_ja_baixado DECIMAL;
  v_qty DECIMAL;
BEGIN
  IF NEW.status = 'PAID' AND OLD.status IS DISTINCT FROM 'PAID' THEN
    FOR item IN
      SELECT p.salon_inventory_id AS inventory_id, SUM(oi.quantity) AS quantity
      FROM order_items oi
      JOIN products p ON p.id = oi.product_id
      WHERE oi.order_id = NEW.id
        AND p.type = 'LOCAL_STOCK'
        AND p.salon_inventory_id IS NOT NULL
      GROUP BY p.salon_inventory_id
    LOOP
      -- Saldo líquido já baixado deste pedido neste item.
      SELECT COALESCE(SUM(CASE
        WHEN type = 'OUT_SALE' THEN qty
        WHEN type = 'IN' AND notes LIKE '%Devolução de estoque%' THEN -qty
        ELSE 0 END), 0)
      INTO v_ja_baixado
      FROM salon_inventory_movements
      WHERE inventory_id = item.inventory_id
        AND notes LIKE '%Pedido: ' || NEW.id || '%';

      v_qty := item.quantity - v_ja_baixado;
      IF v_qty > 0 THEN
        INSERT INTO salon_inventory_movements (
          inventory_id, type, qty, notes, created_by, idempotency_key
        ) VALUES (
          item.inventory_id, 'OUT_SALE', v_qty,
          'Venda Loja Virtual - Pedido: ' || NEW.id,
          'SISTEMA LOJA',
          'loja-pago:' || NEW.id || ':' || item.inventory_id || ':' || v_ja_baixado
        )
        ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

        IF FOUND THEN
          UPDATE salon_inventory
          SET stock_qty = COALESCE(stock_qty, 0) - v_qty, updated_at = now()
          WHERE id = item.inventory_id;
        END IF;
      END IF;
    END LOOP;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DROP TRIGGER IF EXISTS trigger_sync_store_order ON orders;
CREATE TRIGGER trigger_sync_store_order
AFTER UPDATE ON orders
FOR EACH ROW EXECUTE PROCEDURE sync_store_order_to_salon_inventory();

COMMIT;
