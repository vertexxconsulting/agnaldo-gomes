-- Fase 2 da auditoria: credenciais de pagamento fora do navegador.
-- A tabela payment_settings guarda secret Stripe / token Mercado Pago.
-- O app agora lê/grava SOMENTE via service role no servidor
-- (lib/payment-settings-server.ts). Nenhum papel de cliente (anon ou
-- authenticated) pode ler ou escrever direto via PostgREST.
-- Aplicar no Supabase de produção. Service role ignora RLS, então o
-- app continua funcionando; o navegador perde o acesso direto.

ALTER TABLE public.payment_settings ENABLE ROW LEVEL SECURITY;

-- Remove qualquer policy permissiva existente (nomes desconhecidos).
DO $$
DECLARE
  pol record;
BEGIN
  FOR pol IN
    SELECT policyname FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'payment_settings'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.payment_settings', pol.policyname);
  END LOOP;
END $$;

-- Sem policies = negado para anon/authenticated. Revoga também os
-- grants de tabela para não depender só do RLS.
REVOKE ALL ON TABLE public.payment_settings FROM anon;
REVOKE ALL ON TABLE public.payment_settings FROM authenticated;

-- Recomendado após migrar os segredos para env na Vercel e rotacionar
-- (eles já foram entregues ao navegador): limpar os valores da tabela.
-- UPDATE public.payment_settings SET access_token = NULL, secret_key = NULL;
