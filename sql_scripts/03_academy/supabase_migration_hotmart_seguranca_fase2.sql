-- ==============================================================================
-- MIGRAÇÃO FASE 2 (auditoria) — Hotmart: senha em texto puro + fallback de curso
-- ==============================================================================
-- Contexto: o webhook /api/webhooks/hotmart NÃO chama mais as RPCs
-- process_hotmart_purchase / revoke_hotmart_purchase. Elas (a) liberavam o
-- primeiro curso ativo quando não havia match de produto e (b) gravavam a
-- senha do aluno em texto puro em hotmart_student_credentials.generated_password
-- e a enviavam por e-mail. O fluxo novo roda no servidor (Next.js) com senha
-- aleatória não divulgada + link de definição de senha.
--
-- Esta migração, para aplicar manualmente no SQL Editor do Supabase:
--   1. Apaga as senhas em texto puro já gravadas.
--   2. Neutraliza as RPCs antigas (passam a recusar), para nenhum outro
--      chamador reativar o comportamento inseguro.
--   3. Tenta criar índice único em payment_records(provider,
--      provider_payment_id) para reforçar a idempotência dos webhooks;
--      se houver duplicados, apenas avisa (deduplicar antes e reaplicar).
--
-- ATENÇÃO: alunos criados pelo fluxo antigo receberam a senha por e-mail/
-- WhatsApp; recomenda-se forçar troca de senha dessas contas
-- (app_metadata.must_change_password = true) — bloco opcional no fim.
-- ==============================================================================

-- 1. Limpar senhas em texto puro já gravadas -------------------------------
UPDATE public.hotmart_student_credentials
SET generated_password = NULL,
    updated_at = timezone('utc'::text, now())
WHERE generated_password IS NOT NULL;

-- 2. Neutralizar as RPCs antigas -------------------------------------------
CREATE OR REPLACE FUNCTION public.process_hotmart_purchase(
  p_transaction_id TEXT,
  p_buyer_email TEXT,
  p_buyer_name TEXT DEFAULT 'Aluno Hotmart',
  p_buyer_phone TEXT DEFAULT NULL,
  p_product_identifiers TEXT[] DEFAULT ARRAY[]::TEXT[],
  p_custom_course_id UUID DEFAULT NULL,
  p_amount_brl NUMERIC DEFAULT 0,
  p_event_type TEXT DEFAULT 'PURCHASE_APPROVED',
  p_password_override TEXT DEFAULT NULL,
  p_skip_email BOOLEAN DEFAULT false
)
RETURNS JSONB AS $$
BEGIN
  -- Desativada na fase 2 da auditoria: fallback p/ primeiro curso e senha
  -- em texto puro. O processamento vive em /api/webhooks/hotmart.
  RETURN jsonb_build_object(
    'success', false,
    'error', 'process_hotmart_purchase desativada (fase 2). Use o webhook /api/webhooks/hotmart.'
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION public.revoke_hotmart_purchase(
  p_transaction_id TEXT,
  p_event_type TEXT DEFAULT 'PURCHASE_REFUNDED'
)
RETURNS JSONB AS $$
BEGIN
  -- Desativada na fase 2: revogava a matrícula sem checar outra compra
  -- válida do mesmo curso. O processamento vive em /api/webhooks/hotmart.
  RETURN jsonb_build_object(
    'success', false,
    'error', 'revoke_hotmart_purchase desativada (fase 2). Use o webhook /api/webhooks/hotmart.'
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION public.process_hotmart_purchase(TEXT, TEXT, TEXT, TEXT, TEXT[], UUID, NUMERIC, TEXT, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.revoke_hotmart_purchase(TEXT, TEXT) FROM PUBLIC, anon, authenticated;

-- 3. Idempotência forte dos webhooks (se não houver duplicados) -------------
DO $$
DECLARE
  v_dupes BIGINT;
BEGIN
  SELECT COUNT(*) INTO v_dupes FROM (
    SELECT provider, provider_payment_id
    FROM public.payment_records
    WHERE provider_payment_id IS NOT NULL
    GROUP BY provider, provider_payment_id
    HAVING COUNT(*) > 1
  ) d;

  IF v_dupes = 0 THEN
    CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_records_provider_payment
      ON public.payment_records (provider, provider_payment_id)
      WHERE provider_payment_id IS NOT NULL;
    RAISE NOTICE 'Índice único uq_payment_records_provider_payment criado/confirmado.';
  ELSE
    RAISE WARNING 'payment_records tem % grupo(s) duplicado(s) (provider, provider_payment_id); índice único NÃO criado. Deduplicar e reaplicar este bloco.', v_dupes;
  END IF;
END $$;

-- 4. OPCIONAL (revisar antes de rodar): forçar troca de senha de quem
--    recebeu senha em texto puro pelo fluxo antigo do Hotmart.
-- UPDATE auth.users u
-- SET raw_app_meta_data = COALESCE(u.raw_app_meta_data, '{}'::jsonb)
--       || jsonb_build_object('must_change_password', true)
-- WHERE u.id IN (
--   SELECT DISTINCT user_id FROM public.hotmart_student_credentials
--   WHERE is_new_user = true AND user_id IS NOT NULL
-- );
