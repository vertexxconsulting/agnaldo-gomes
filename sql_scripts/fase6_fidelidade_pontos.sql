-- Fase 6 (auditoria 17/12/2026) — Fidelidade ponta a ponta.
--
-- O que cria:
--   1. Regra configurável em loja_settings (padrão conservador, ajustável
--      na tela Admin > Fidelidade): 1 ponto por R$ 1 pago;
--      resgate em blocos de 100 pontos = R$ 5,00.
--   2. loyalty_transactions: extrato de créditos/resgates com
--      idempotência no banco (mesmo agendamento nunca credita 2x;
--      mesmo idempotency_key de resgate nunca debita 2x).
--   3. RPCs transacionais creditar/resgatar (saldo nunca negativo).
--
-- O código tolera este SQL ainda não aplicado (degrada sem extrato),
-- mas o extrato e a idempotência forte só existem depois de rodar aqui.
-- Idempotente: pode rodar mais de uma vez.

-- 1) Regra configurável ------------------------------------------------------
ALTER TABLE public.loja_settings
  ADD COLUMN IF NOT EXISTS fidelidade_pontos_por_real numeric NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS fidelidade_resgate_pontos integer NOT NULL DEFAULT 100,
  ADD COLUMN IF NOT EXISTS fidelidade_resgate_valor numeric NOT NULL DEFAULT 5;

-- Saldo existente continua em salon_customers.loyalty_points.
ALTER TABLE public.salon_customers
  ADD COLUMN IF NOT EXISTS loyalty_points integer NOT NULL DEFAULT 0;

-- 2) Extrato -----------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.loyalty_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES public.salon_customers(id) ON DELETE CASCADE,
  appointment_id uuid REFERENCES public.salon_appointments(id) ON DELETE SET NULL,
  tipo text NOT NULL CHECK (tipo IN ('CREDITO', 'RESGATE', 'AJUSTE')),
  pontos integer NOT NULL CHECK (pontos <> 0),
  valor_reais numeric,
  descricao text,
  idempotency_key text NOT NULL UNIQUE,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Idempotência forte do crédito: um único CREDITO por agendamento.
CREATE UNIQUE INDEX IF NOT EXISTS loyalty_transactions_credito_agendamento_uidx
  ON public.loyalty_transactions (appointment_id)
  WHERE tipo = 'CREDITO' AND appointment_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS loyalty_transactions_cliente_idx
  ON public.loyalty_transactions (customer_id, created_at DESC);

-- Sem policy pública: só service role (rotas admin) lê/escreve.
ALTER TABLE public.loyalty_transactions ENABLE ROW LEVEL SECURITY;

-- 3) RPCs --------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.creditar_pontos_fidelidade(
  p_customer_id uuid,
  p_appointment_id uuid,
  p_pontos integer,
  p_valor_reais numeric DEFAULT NULL,
  p_created_by text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_saldo integer;
  v_inserido integer;
BEGIN
  IF p_pontos IS NULL OR p_pontos <= 0 THEN
    RETURN jsonb_build_object('creditado', false, 'motivo', 'sem_pontos');
  END IF;

  INSERT INTO public.loyalty_transactions
    (customer_id, appointment_id, tipo, pontos, valor_reais, descricao, idempotency_key, created_by)
  VALUES
    (p_customer_id, p_appointment_id, 'CREDITO', p_pontos, p_valor_reais,
     'Atendimento concluído/pago', 'credito:' || p_appointment_id::text, p_created_by)
  ON CONFLICT DO NOTHING;

  GET DIAGNOSTICS v_inserido = ROW_COUNT;

  IF v_inserido = 0 THEN
    SELECT loyalty_points INTO v_saldo FROM public.salon_customers WHERE id = p_customer_id;
    RETURN jsonb_build_object('creditado', false, 'ja_creditado', true,
                              'pontos', p_pontos, 'saldo', COALESCE(v_saldo, 0));
  END IF;

  UPDATE public.salon_customers
     SET loyalty_points = COALESCE(loyalty_points, 0) + p_pontos
   WHERE id = p_customer_id
   RETURNING loyalty_points INTO v_saldo;

  IF v_saldo IS NULL THEN
    RAISE EXCEPTION 'cliente_nao_encontrado';
  END IF;

  RETURN jsonb_build_object('creditado', true, 'ja_creditado', false,
                            'pontos', p_pontos, 'saldo', v_saldo);
END;
$$;

CREATE OR REPLACE FUNCTION public.resgatar_pontos_fidelidade(
  p_customer_id uuid,
  p_pontos integer,
  p_valor_reais numeric,
  p_descricao text DEFAULT NULL,
  p_idempotency_key text DEFAULT NULL,
  p_created_by text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_saldo integer;
  v_existente public.loyalty_transactions%ROWTYPE;
BEGIN
  IF p_pontos IS NULL OR p_pontos <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'pontos_invalidos');
  END IF;

  -- Replay do mesmo resgate (duplo clique/retry): devolve o já feito.
  SELECT * INTO v_existente
    FROM public.loyalty_transactions
   WHERE idempotency_key = 'resgate:' || p_idempotency_key;
  IF FOUND THEN
    SELECT loyalty_points INTO v_saldo FROM public.salon_customers WHERE id = p_customer_id;
    RETURN jsonb_build_object('ok', true, 'ja_resgatado', true,
                              'pontos', -v_existente.pontos,
                              'valor_reais', v_existente.valor_reais,
                              'saldo', COALESCE(v_saldo, 0));
  END IF;

  -- Trava a linha do cliente: dois resgates simultâneos não furam o saldo.
  SELECT loyalty_points INTO v_saldo
    FROM public.salon_customers
   WHERE id = p_customer_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'cliente_nao_encontrado');
  END IF;

  IF COALESCE(v_saldo, 0) < p_pontos THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'saldo_insuficiente',
                              'saldo', COALESCE(v_saldo, 0));
  END IF;

  INSERT INTO public.loyalty_transactions
    (customer_id, tipo, pontos, valor_reais, descricao, idempotency_key, created_by)
  VALUES
    (p_customer_id, 'RESGATE', -p_pontos, p_valor_reais,
     COALESCE(NULLIF(p_descricao, ''), 'Resgate de pontos'),
     'resgate:' || p_idempotency_key, p_created_by);

  UPDATE public.salon_customers
     SET loyalty_points = COALESCE(loyalty_points, 0) - p_pontos
   WHERE id = p_customer_id
   RETURNING loyalty_points INTO v_saldo;

  RETURN jsonb_build_object('ok', true, 'ja_resgatado', false,
                            'pontos', p_pontos, 'valor_reais', p_valor_reais,
                            'saldo', v_saldo);
END;
$$;

-- Só o service role chama as RPCs (rotas admin autenticadas).
REVOKE ALL ON FUNCTION public.creditar_pontos_fidelidade(uuid, uuid, integer, numeric, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.resgatar_pontos_fidelidade(uuid, integer, numeric, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.creditar_pontos_fidelidade(uuid, uuid, integer, numeric, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.resgatar_pontos_fidelidade(uuid, integer, numeric, text, text, text) TO service_role;
