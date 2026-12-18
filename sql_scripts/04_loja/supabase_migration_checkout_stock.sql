-- ==============================================================================
-- MIGRAÇÃO: RPC create_order_with_stock_check + idempotência do checkout
--            + correção RLS course_enrollments
-- ==============================================================================
-- Execute no SQL Editor do Supabase.
--
-- Fase 2 (auditoria loja):
-- * `orders.checkout_idempotency_key` + índice único parcial: duplo
--   clique/retry com a mesma chave (cliente ou hash do pedido) devolve o
--   pedido existente em vez de criar outro e baixar estoque de novo.
-- * A RPC NÃO confia mais em p_items.unit_price / p_subtotal / p_total:
--   preço vem de products.price, produto precisa estar ativo e não ser
--   AFFILIATE_ML, quantidade inteira > 0, estoque validado — tudo
--   recalculado no banco. p_shipping_cost continua vindo do servidor
--   (rota /api/checkout recalcula o frete; método validado lá e aqui).
-- * Valida TODOS os itens (com lock) antes de baixar qualquer estoque:
--   a versão anterior decrementava item a item e retornava erro no meio,
--   deixando baixa parcial sem pedido. Erro inesperado agora propaga
--   (rollback da transação inteira).
-- * O código da rota funciona SEM esta migration (valida tudo em TS e
--   chama a assinatura antiga); com ela, a proteção vale também no banco.
-- ==============================================================================

-- 0. Coluna + índice único de idempotência do checkout
ALTER TABLE orders ADD COLUMN IF NOT EXISTS checkout_idempotency_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_checkout_idempotency_key
  ON orders (checkout_idempotency_key)
  WHERE checkout_idempotency_key IS NOT NULL;

-- 1. Função RPC para criar pedido com validação de estoque atômica.
--    DROP da assinatura antiga p/ não deixar overload ambíguo no PostgREST;
--    os parâmetros novos têm DEFAULT, então chamadas antigas seguem válidas.
DROP FUNCTION IF EXISTS create_order_with_stock_check(
  UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT,
  TEXT, DECIMAL, DECIMAL, DECIMAL, JSONB
);

CREATE OR REPLACE FUNCTION create_order_with_stock_check(
  p_order_id UUID,
  p_customer_name TEXT,
  p_customer_email TEXT,
  p_customer_phone TEXT,
  p_customer_cpf TEXT,
  p_shipping_cep TEXT,
  p_shipping_address TEXT,
  p_shipping_number TEXT,
  p_shipping_complement TEXT,
  p_shipping_neighborhood TEXT,
  p_shipping_city TEXT,
  p_shipping_state TEXT,
  p_shipping_method TEXT,
  p_shipping_cost DECIMAL(10,2),
  p_subtotal DECIMAL(10,2),   -- ignorado: recalculado de products.price
  p_total DECIMAL(10,2),      -- ignorado: subtotal recalculado + frete
  p_items JSONB,              -- só product_id + quantity são lidos
  p_idempotency_key TEXT DEFAULT NULL,
  p_idempotency_window_minutes INTEGER DEFAULT 1440
)
RETURNS JSONB AS $$
DECLARE
  v_item RECORD;
  v_product RECORD;
  v_existing RECORD;
  v_subtotal DECIMAL(10,2) := 0;
  v_total DECIMAL(10,2);
  v_order_items JSONB := '[]'::JSONB;
BEGIN
  -- Idempotência: mesma chave dentro da janela → devolve o pedido original
  -- (sem novo pedido, sem nova baixa de estoque).
  IF p_idempotency_key IS NOT NULL AND btrim(p_idempotency_key) <> '' THEN
    SELECT id, total, shipping_cost, created_at INTO v_existing
    FROM orders
    WHERE checkout_idempotency_key = p_idempotency_key
    FOR UPDATE;

    IF FOUND THEN
      IF v_existing.created_at >= now() - make_interval(mins => GREATEST(COALESCE(p_idempotency_window_minutes, 1440), 0)) THEN
        RETURN jsonb_build_object(
          'success', true,
          'duplicate', true,
          'order_id', v_existing.id,
          'total', v_existing.total,
          'shipping_cost', v_existing.shipping_cost
        );
      END IF;
      -- Fora da janela: libera a chave do pedido antigo p/ o novo pedido.
      UPDATE orders
      SET checkout_idempotency_key = p_idempotency_key || ':expired:' || v_existing.id::TEXT
      WHERE id = v_existing.id;
    END IF;
  END IF;

  -- Frete: método conhecido e custo não-negativo (valor calculado no servidor).
  IF p_shipping_method IS NULL OR p_shipping_method NOT IN ('MOTOBOY', 'CORREIOS', 'JADLOG', 'RETIRADA') THEN
    RETURN jsonb_build_object('error', 'Método de envio inválido', 'code', 'INVALID_SHIPPING_METHOD');
  END IF;
  IF p_shipping_cost IS NULL OR p_shipping_cost < 0 THEN
    RETURN jsonb_build_object('error', 'Custo de frete inválido', 'code', 'INVALID_SHIPPING_COST');
  END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RETURN jsonb_build_object('error', 'Nenhum item enviado', 'code', 'INVALID_ITEM');
  END IF;

  -- PASSO 1: validar todos os itens (lock nas linhas) e precificar pelo banco.
  -- Linhas duplicadas do mesmo produto são somadas antes de validar estoque.
  FOR v_item IN
    SELECT (item->>'product_id') AS product_id,
           SUM((item->>'quantity')::NUMERIC) AS quantity
    FROM jsonb_array_elements(p_items) AS item
    GROUP BY item->>'product_id'
  LOOP
    IF v_item.quantity IS NULL OR v_item.quantity <> floor(v_item.quantity) OR v_item.quantity < 1 THEN
      RETURN jsonb_build_object('error', 'Quantidade inválida', 'code', 'INVALID_ITEM');
    END IF;

    SELECT * INTO v_product
    FROM products
    WHERE id = v_item.product_id::UUID
    FOR UPDATE;

    IF NOT FOUND OR COALESCE(v_product.active, true) = false THEN
      RETURN jsonb_build_object('error', 'Produto não encontrado: ' || v_item.product_id, 'code', 'PRODUCT_NOT_FOUND');
    END IF;

    IF v_product.type = 'AFFILIATE_ML' THEN
      RETURN jsonb_build_object(
        'error', 'Produtos do Mercado Livre são adquiridos diretamente na oferta externa.',
        'code', 'AFFILIATE_PRODUCT',
        'productId', v_product.id
      );
    END IF;

    IF v_product.price IS NULL OR v_product.price <= 0 THEN
      RETURN jsonb_build_object('error', 'Produto sem preço válido: ' || v_product.name, 'code', 'INVALID_PRICE');
    END IF;

    IF v_product.type = 'LOCAL_STOCK'
       AND COALESCE(v_product.stock_quantity, 0) < v_item.quantity::INTEGER THEN
      RETURN jsonb_build_object(
        'error', 'Estoque insuficiente para ' || v_product.name,
        'code', 'INSUFFICIENT_STOCK',
        'productId', v_product.id,
        'available', COALESCE(v_product.stock_quantity, 0),
        'requested', v_item.quantity::INTEGER
      );
    END IF;

    v_subtotal := v_subtotal + ROUND(v_product.price, 2) * v_item.quantity;
    v_order_items := v_order_items || jsonb_build_object(
      'product_id', v_product.id,
      'quantity', v_item.quantity::INTEGER,
      'unit_price', ROUND(v_product.price, 2),
      'total_price', ROUND(v_product.price, 2) * v_item.quantity,
      'type', v_product.type
    );
  END LOOP;

  v_total := v_subtotal + p_shipping_cost;

  -- PASSO 2: só agora baixa estoque (LOCAL_STOCK) — tudo já validado.
  FOR v_item IN SELECT * FROM jsonb_array_elements(v_order_items) AS item
  LOOP
    IF v_item->>'type' = 'LOCAL_STOCK' THEN
      UPDATE products
      SET stock_quantity = COALESCE(stock_quantity, 0) - (v_item->>'quantity')::INTEGER,
          updated_at = now()
      WHERE id = (v_item->>'product_id')::UUID;
    END IF;
  END LOOP;

  -- Criar o pedido com valores recalculados
  INSERT INTO orders (
    id,
    customer_name,
    customer_email,
    customer_phone,
    customer_cpf,
    shipping_cep,
    shipping_address,
    shipping_number,
    shipping_complement,
    shipping_neighborhood,
    shipping_city,
    shipping_state,
    shipping_method,
    shipping_cost,
    subtotal,
    total,
    status,
    checkout_idempotency_key,
    created_at,
    updated_at
  ) VALUES (
    p_order_id,
    p_customer_name,
    p_customer_email,
    p_customer_phone,
    p_customer_cpf,
    p_shipping_cep,
    p_shipping_address,
    p_shipping_number,
    p_shipping_complement,
    p_shipping_neighborhood,
    p_shipping_city,
    p_shipping_state,
    p_shipping_method,
    p_shipping_cost,
    v_subtotal,
    v_total,
    'PENDING_PAYMENT',
    NULLIF(btrim(COALESCE(p_idempotency_key, '')), ''),
    now(),
    now()
  );

  -- Inserir itens do pedido (preço do banco)
  INSERT INTO order_items (order_id, product_id, quantity, unit_price, total_price)
  SELECT
    p_order_id,
    (item->>'product_id')::UUID,
    (item->>'quantity')::INTEGER,
    (item->>'unit_price')::DECIMAL,
    (item->>'total_price')::DECIMAL
  FROM jsonb_array_elements(v_order_items) AS item;

  RETURN jsonb_build_object(
    'success', true,
    'order_id', p_order_id,
    'subtotal', v_subtotal,
    'shipping_cost', p_shipping_cost,
    'total', v_total
  );
EXCEPTION
  WHEN unique_violation THEN
    -- Corrida entre dois checkouts com a mesma chave: o outro venceu.
    -- O rollback desta transação desfaz a baixa de estoque feita acima;
    -- relê o pedido vencedor em nova consulta não é possível aqui dentro
    -- (transação abortada), então sinaliza duplicado p/ a rota reler.
    RAISE EXCEPTION 'CHECKOUT_DUPLICATE:%', p_idempotency_key
      USING ERRCODE = 'unique_violation';
  -- Demais erros propagam (rollback total) em vez de retornar DB_ERROR
  -- com baixa parcial aplicada, como fazia a versão anterior.
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- NOTA: a função continua executável por quem já executava (checkout usa
-- service role quando SUPABASE_SERVICE_ROLE_KEY está configurada). Como
-- preço/estoque agora são recalculados no banco, o abuso residual de um
-- chamador anon é criar pedidos PENDING_PAYMENT baixando estoque sem
-- pagar — avaliar REVOKE EXECUTE ... FROM anon/authenticated quando a
-- service role estiver garantida em produção.

-- 2. Corrigir RLS course_enrollments (Item 18) - apenas cursos gratuitos
DROP POLICY IF EXISTS "Users insert own enrollments" ON course_enrollments;
CREATE POLICY "Users insert own enrollments" ON course_enrollments 
  FOR INSERT WITH CHECK (
    user_id = auth.uid() AND 
    EXISTS (SELECT 1 FROM courses WHERE id = course_id AND price = 0)
  );

-- Cursos pagos: INSERT apenas via service_role (webhook pagamento)
DROP POLICY IF EXISTS "Service Role manages enrollments" ON course_enrollments;
CREATE POLICY "Service Role manages enrollments" ON course_enrollments 
  FOR ALL USING (auth.role() = 'service_role');