-- ==============================================================================
-- CONFIGURAÇÃO RESEND & ENCAMINHAMENTO DE E-MAILS (`public.email_fwd_config`)
-- ==============================================================================
-- RLS habilitado e SEM policies: apenas `service_role` (Edge Functions / Backend)
-- e funções PostgreSQL `SECURITY DEFINER` têm leitura. O frontend/anon não acessa.
-- ==============================================================================

CREATE TABLE IF NOT EXISTS public.email_fwd_config (
  id INT PRIMARY KEY,
  resend_api_key TEXT,
  forward_to TEXT,
  from_addr TEXT,
  updated_at TIMESTAMPTZ DEFAULT timezone('utc'::text, now())
);

ALTER TABLE public.email_fwd_config ENABLE ROW LEVEL SECURITY;

-- Preserva os dados já existentes (ex.: resend_api_key já preenchida em produção)
INSERT INTO public.email_fwd_config (id, forward_to, from_addr)
VALUES (1, 'agnaldogom@icloud.com', 'contato@agnaldogomes.com')
ON CONFLICT (id) DO NOTHING;
