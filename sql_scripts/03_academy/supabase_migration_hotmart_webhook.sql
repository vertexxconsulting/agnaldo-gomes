-- ==============================================================================
-- INTEGRAÇÃO HOTMART -> AGNALDO GOMES ACADEMY + ENVIO AUTOMÁTICO VIA RESEND
-- Liberação automática de curso + Senha Segura + Disparo de E-mail pelo Banco
-- ==============================================================================
-- 100% Idempotente e Seguro:
-- • NÃO apaga nem sobrescreve `public.hotmart_product_mapping` nem o curso vinculado.
-- • NÃO apaga nem sobrescreve `public.email_fwd_config` (usa a `resend_api_key` e
--   `from_addr = contato@agnaldogomes.com` já cadastrados na tabela).
-- ==============================================================================

-- 1. Extensões necessárias
-- pgcrypto: hash bcrypt (Supabase Auth) + bytes criptográficos p/ senha segura
-- pg_net: disparo HTTP assíncrono direto do PostgreSQL para a API do Resend
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS pg_net;

-- 2. Garantir papel 'STUDENT' no enum user_role e colunas auxiliares em profiles
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'user_role') THEN
    ALTER TYPE public.user_role ADD VALUE IF NOT EXISTS 'STUDENT';
  END IF;
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;

ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS phone TEXT;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS is_blocked BOOLEAN DEFAULT false;

-- 3. Garantir estrutura de `public.email_fwd_config` SEM tocar nos dados já inseridos
-- (RLS ativo e sem nenhuma policy: apenas service_role / SECURITY DEFINER acessam)
CREATE TABLE IF NOT EXISTS public.email_fwd_config (
  id INT PRIMARY KEY,
  resend_api_key TEXT,
  forward_to TEXT,
  from_addr TEXT,
  updated_at TIMESTAMPTZ DEFAULT timezone('utc'::text, now())
);

ALTER TABLE public.email_fwd_config ENABLE ROW LEVEL SECURITY;

-- 4. Trigger handle_new_user() respeitando a role STUDENT sem conflitos
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger AS $$
DECLARE
  v_role_text TEXT;
BEGIN
  v_role_text := UPPER(COALESCE(new.raw_user_meta_data->>'role', 'CUSTOMER'));
  IF v_role_text = 'ALUNO' THEN
    v_role_text := 'STUDENT';
  END IF;

  INSERT INTO public.profiles (id, email, full_name, phone, role)
  VALUES (
    new.id,
    LOWER(TRIM(new.email)),
    COALESCE(NULLIF(TRIM(new.raw_user_meta_data->>'full_name'), ''), 'Aluno Academy'),
    NULLIF(TRIM(new.raw_user_meta_data->>'phone'), ''),
    CASE
      WHEN v_role_text IN ('ADMIN', 'PROFESSIONAL', 'STUDENT', 'CUSTOMER') THEN v_role_text::public.user_role
      ELSE 'STUDENT'::public.user_role
    END
  )
  ON CONFLICT (id) DO UPDATE SET
    email = EXCLUDED.email,
    full_name = COALESCE(NULLIF(EXCLUDED.full_name, 'Aluno Academy'), public.profiles.full_name),
    phone = COALESCE(EXCLUDED.phone, public.profiles.phone),
    updated_at = timezone('utc'::text, now());

  RETURN new;
EXCEPTION WHEN OTHERS THEN
  RETURN new;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- 5. Colunas de HotLink direto no cadastro do Curso (`public.courses`) + Tabela `hotmart_product_mapping`
ALTER TABLE public.courses ADD COLUMN IF NOT EXISTS hotmart_link TEXT;
ALTER TABLE public.courses ADD COLUMN IF NOT EXISTS hotmart_product_id TEXT;
ALTER TABLE public.courses ADD COLUMN IF NOT EXISTS hotmart_offer_id TEXT;
ALTER TABLE public.courses ADD COLUMN IF NOT EXISTS current_price NUMERIC(10,2);
ALTER TABLE public.courses ADD COLUMN IF NOT EXISTS original_price NUMERIC(10,2);

CREATE TABLE IF NOT EXISTS public.hotmart_product_mapping (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  course_id UUID NOT NULL REFERENCES public.courses(id) ON DELETE CASCADE,
  hotmart_product_id TEXT,
  hotmart_offer_id TEXT,
  hotmart_link TEXT,
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

ALTER TABLE public.hotmart_product_mapping ADD COLUMN IF NOT EXISTS hotmart_product_id TEXT;
ALTER TABLE public.hotmart_product_mapping ADD COLUMN IF NOT EXISTS hotmart_offer_id TEXT;
ALTER TABLE public.hotmart_product_mapping ADD COLUMN IF NOT EXISTS hotmart_link TEXT;
ALTER TABLE public.hotmart_product_mapping ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT true;

-- Extrai automaticamente o código da oferta/HotLink a partir da URL da Hotmart
-- Ex: https://pay.hotmart.com/M12345678P?off=abc987 -> extrai 'abc987' (ou 'M12345678P')
CREATE OR REPLACE FUNCTION public.extract_hotmart_code_from_link(p_url TEXT)
RETURNS TEXT AS $$
DECLARE
  v_clean TEXT := TRIM(COALESCE(p_url, ''));
  v_off_match TEXT[];
  v_path_match TEXT[];
BEGIN
  IF v_clean = '' THEN
    RETURN NULL;
  END IF;

  -- 1. Prioridade para parâmetro ?off=CODIGO ou &off=CODIGO
  v_off_match := regexp_match(v_clean, '[?&]off=([A-Za-z0-9_-]+)', 'i');
  IF v_off_match IS NOT NULL AND v_off_match[1] IS NOT NULL THEN
    RETURN v_off_match[1];
  END IF;

  -- 2. Código direto após pay.hotmart.com/CODIGO ou go.hotmart.com/CODIGO
  v_path_match := regexp_match(v_clean, 'hotmart\.com/([A-Za-z0-9_-]+)', 'i');
  IF v_path_match IS NOT NULL AND v_path_match[1] IS NOT NULL THEN
    RETURN v_path_match[1];
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql IMMUTABLE;

-- Trigger: ao salvar `hotmart_link` ou `hotmart_product_id` em um Curso no painel da Academy,
-- sincroniza automaticamente o vínculo na tabela `public.hotmart_product_mapping`!
CREATE OR REPLACE FUNCTION public.sync_course_to_hotmart_mapping()
RETURNS trigger AS $$
DECLARE
  v_extracted_offer TEXT;
  v_final_offer TEXT;
  v_final_prod TEXT;
  v_final_link TEXT;
  v_existing_id UUID;
BEGIN
  v_final_link := NULLIF(TRIM(COALESCE(NEW.hotmart_link, '')), '');
  v_extracted_offer := public.extract_hotmart_code_from_link(v_final_link);
  v_final_offer := COALESCE(NULLIF(TRIM(COALESCE(NEW.hotmart_offer_id, '')), ''), v_extracted_offer);
  v_final_prod := NULLIF(TRIM(COALESCE(NEW.hotmart_product_id, '')), '');

  -- Preenche hotmart_offer_id no próprio curso se extraído do link
  IF v_final_offer IS NOT NULL AND (NEW.hotmart_offer_id IS NULL OR TRIM(NEW.hotmart_offer_id) = '') THEN
    NEW.hotmart_offer_id := v_final_offer;
  END IF;

  IF v_final_link IS NOT NULL OR v_final_offer IS NOT NULL OR v_final_prod IS NOT NULL THEN
    SELECT id INTO v_existing_id
    FROM public.hotmart_product_mapping
    WHERE course_id = NEW.id
    ORDER BY created_at DESC
    LIMIT 1;

    IF v_existing_id IS NOT NULL THEN
      UPDATE public.hotmart_product_mapping
      SET
        hotmart_link = COALESCE(v_final_link, hotmart_link),
        hotmart_offer_id = COALESCE(v_final_offer, hotmart_offer_id),
        hotmart_product_id = COALESCE(v_final_prod, hotmart_product_id),
        active = true
      WHERE id = v_existing_id;
    ELSE
      INSERT INTO public.hotmart_product_mapping (
        course_id, hotmart_product_id, hotmart_offer_id, hotmart_link, active
      ) VALUES (
        NEW.id, v_final_prod, v_final_offer, v_final_link, true
      );
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DROP TRIGGER IF EXISTS trg_sync_course_hotmart_mapping ON public.courses;
CREATE TRIGGER trg_sync_course_hotmart_mapping
  BEFORE INSERT OR UPDATE OF hotmart_link, hotmart_product_id, hotmart_offer_id
  ON public.courses
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_course_to_hotmart_mapping();

-- Sincronizar cursos já vinculados em `hotmart_product_mapping` de volta para `courses` (sem sobrescrever o que já tiver)
UPDATE public.courses c
SET
  hotmart_product_id = COALESCE(c.hotmart_product_id, m.hotmart_product_id),
  hotmart_offer_id   = COALESCE(c.hotmart_offer_id, m.hotmart_offer_id),
  hotmart_link       = COALESCE(c.hotmart_link, m.hotmart_link)
FROM public.hotmart_product_mapping m
WHERE m.course_id = c.id AND m.active = true;

ALTER TABLE public.hotmart_product_mapping ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admins manage hotmart_product_mapping" ON public.hotmart_product_mapping;
CREATE POLICY "Admins manage hotmart_product_mapping"
  ON public.hotmart_product_mapping
  FOR ALL
  USING (
    auth.role() = 'service_role'
    OR UPPER(COALESCE(public.get_user_role(), '')) IN ('ADMIN', 'ACADEMY_ADMIN')
  );

-- 6. Garantir índice único de matrícula em course_enrollments
CREATE UNIQUE INDEX IF NOT EXISTS uq_course_enrollments_user_course
  ON public.course_enrollments (user_id, course_id);

-- 7. Tabela de credenciais e auditoria de envio para compras Hotmart
CREATE TABLE IF NOT EXISTS public.hotmart_student_credentials (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_id TEXT UNIQUE NOT NULL,
  user_id UUID REFERENCES public.profiles(id) ON DELETE CASCADE,
  course_id UUID REFERENCES public.courses(id) ON DELETE SET NULL,
  buyer_name TEXT,
  login_email TEXT NOT NULL,
  buyer_phone TEXT,
  generated_password TEXT,
  is_new_user BOOLEAN NOT NULL DEFAULT true,
  access_status TEXT NOT NULL DEFAULT 'active',
  login_url TEXT NOT NULL DEFAULT 'https://academy.agnaldogomes.com/login',
  whatsapp_sent BOOLEAN NOT NULL DEFAULT false,
  email_sent BOOLEAN NOT NULL DEFAULT false,
  resend_request_id BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

ALTER TABLE public.hotmart_student_credentials ADD COLUMN IF NOT EXISTS resend_request_id BIGINT;

CREATE INDEX IF NOT EXISTS idx_hotmart_credentials_email ON public.hotmart_student_credentials(login_email);
CREATE INDEX IF NOT EXISTS idx_hotmart_credentials_user ON public.hotmart_student_credentials(user_id);

ALTER TABLE public.hotmart_student_credentials ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admins manage hotmart_student_credentials" ON public.hotmart_student_credentials;
CREATE POLICY "Admins manage hotmart_student_credentials"
  ON public.hotmart_student_credentials
  FOR ALL
  USING (
    auth.role() = 'service_role'
    OR UPPER(COALESCE(public.get_user_role(), '')) IN ('ADMIN', 'ACADEMY_ADMIN')
  );

-- 8. Tabela de eventos do Webhook da Hotmart
CREATE TABLE IF NOT EXISTS public.hotmart_webhook_events (
  transaction_id TEXT PRIMARY KEY,
  event_type TEXT,
  hottok_used TEXT,
  buyer_email TEXT,
  product_id TEXT,
  user_id UUID,
  course_id UUID,
  status TEXT DEFAULT 'processed',
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

ALTER TABLE public.hotmart_webhook_events ADD COLUMN IF NOT EXISTS user_id UUID;
ALTER TABLE public.hotmart_webhook_events ADD COLUMN IF NOT EXISTS course_id UUID;
ALTER TABLE public.hotmart_webhook_events ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'processed';

ALTER TABLE public.hotmart_webhook_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Enable ALL access for admins" ON public.hotmart_webhook_events;
CREATE POLICY "Enable ALL access for admins"
  ON public.hotmart_webhook_events
  FOR ALL
  USING (
    auth.role() = 'service_role'
    OR UPPER(COALESCE(public.get_user_role(), '')) IN ('ADMIN', 'ACADEMY_ADMIN')
  );

CREATE INDEX IF NOT EXISTS idx_hotmart_webhook_events_email ON public.hotmart_webhook_events(buyer_email);
CREATE INDEX IF NOT EXISTS idx_hotmart_webhook_events_created ON public.hotmart_webhook_events(created_at);

-- ==============================================================================
-- 9. GERADOR DE SENHA FORTE E CRIPTOGRAFICAMENTE SEGURA (12 caracteres)
-- Garante letras maiúsculas, minúsculas, números e símbolos especiais (@#$!%*)
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.generate_academy_password()
RETURNS TEXT AS $$
DECLARE
  v_upper   TEXT := 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  v_lower   TEXT := 'abcdefghijkmnopqrstuvwxyz';
  v_digits  TEXT := '23456789';
  v_symbols TEXT := '@#$!%*';
  v_all     TEXT := 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789@#$!%*';
  v_bytes   BYTEA := gen_random_bytes(16);
  v_chars   TEXT[] := ARRAY[]::TEXT[];
  v_temp    TEXT;
  v_i       INT;
  v_swap    INT;
BEGIN
  -- Garantir pelo menos 2 maiúsculas, 2 minúsculas, 2 números e 2 símbolos + 4 mistos = 12 chars
  v_chars := v_chars || substr(v_upper,   (get_byte(v_bytes, 0) % length(v_upper))   + 1, 1);
  v_chars := v_chars || substr(v_lower,   (get_byte(v_bytes, 1) % length(v_lower))   + 1, 1);
  v_chars := v_chars || substr(v_digits,  (get_byte(v_bytes, 2) % length(v_digits))  + 1, 1);
  v_chars := v_chars || substr(v_symbols, (get_byte(v_bytes, 3) % length(v_symbols)) + 1, 1);
  v_chars := v_chars || substr(v_upper,   (get_byte(v_bytes, 4) % length(v_upper))   + 1, 1);
  v_chars := v_chars || substr(v_lower,   (get_byte(v_bytes, 5) % length(v_lower))   + 1, 1);
  v_chars := v_chars || substr(v_digits,  (get_byte(v_bytes, 6) % length(v_digits))  + 1, 1);
  v_chars := v_chars || substr(v_symbols, (get_byte(v_bytes, 7) % length(v_symbols)) + 1, 1);

  FOR v_i IN 8..11 LOOP
    v_chars := v_chars || substr(v_all, (get_byte(v_bytes, v_i) % length(v_all)) + 1, 1);
  END LOOP;

  -- Embaralhar posições (Fisher-Yates com bytes criptográficos)
  FOR v_i IN REVERSE 12..2 LOOP
    v_swap := (get_byte(v_bytes, (v_i % 16)) % v_i) + 1;
    v_temp := v_chars[v_i];
    v_chars[v_i] := v_chars[v_swap];
    v_chars[v_swap] := v_temp;
  END LOOP;

  RETURN array_to_string(v_chars, '');
END;
$$ LANGUAGE plpgsql VOLATILE SET search_path = public, extensions;

-- ==============================================================================
-- 10. DISPARO DE E-MAIL DE ACESSO DIRETO PELO BANCO VIA RESEND (`email_fwd_config`)
-- Lê `resend_api_key` e `from_addr` (contato@agnaldogomes.com) de `public.email_fwd_config`
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.send_academy_access_email(
  p_to_email TEXT,
  p_buyer_name TEXT,
  p_course_title TEXT,
  p_generated_password TEXT DEFAULT NULL
)
RETURNS BIGINT AS $$
DECLARE
  v_api_key TEXT;
  v_from_addr TEXT;
  v_from_formatted TEXT;
  v_login_url TEXT := 'https://academy.agnaldogomes.com/login';
  v_profile_password_url TEXT := 'https://academy.agnaldogomes.com/aluno/perfil#alterar-senha';
  v_reset_url TEXT := 'https://academy.agnaldogomes.com/esqueci-senha';
  v_password_block TEXT;
  v_html TEXT;
  v_request_id BIGINT := NULL;
BEGIN
  SELECT resend_api_key, from_addr
  INTO v_api_key, v_from_addr
  FROM public.email_fwd_config
  WHERE resend_api_key IS NOT NULL AND TRIM(resend_api_key) <> ''
  ORDER BY id ASC
  LIMIT 1;

  IF v_api_key IS NULL THEN
    RETURN NULL;
  END IF;

  v_from_addr := COALESCE(NULLIF(TRIM(v_from_addr), ''), 'contato@agnaldogomes.com');
  IF position('<' in v_from_addr) > 0 THEN
    v_from_formatted := v_from_addr;
  ELSE
    v_from_formatted := 'Agnaldo Gomes Academy <' || v_from_addr || '>';
  END IF;

  IF p_generated_password IS NOT NULL AND TRIM(p_generated_password) <> '' THEN
    v_password_block :=
      '<p style="margin:10px 0;font-size:15px;color:#f5f5f5;">' ||
      '<strong>Senha segura de acesso:</strong> ' ||
      '<code style="background:#0a0a0a;color:#d4af37;padding:6px 12px;border-radius:6px;border:1px solid #3a311d;font-size:16px;font-weight:bold;letter-spacing:1px;">' ||
      p_generated_password ||
      '</code></p>';
  ELSE
    v_password_block :=
      '<p style="margin:10px 0;font-size:15px;color:#f5f5f5;">' ||
      '<strong>Senha:</strong> Utilize a senha que você já usa na plataforma (ou clique abaixo caso deseje criar uma nova).</p>';
  END IF;

  v_html :=
    '<div style="font-family:Arial,Helvetica,sans-serif;max-width:580px;margin:0 auto;background:#0d0d0d;color:#f5f5f5;padding:36px 28px;border-radius:16px;border:1px solid #2a2416;">' ||
      '<div style="text-align:center;margin-bottom:24px;">' ||
        '<span style="display:inline-block;padding:4px 12px;border-radius:999px;background:#1f1a0e;color:#d4af37;font-size:11px;font-weight:bold;letter-spacing:1.5px;text-transform:uppercase;">Acesso Liberado</span>' ||
        '<h1 style="color:#ffffff;font-size:24px;margin:14px 0 6px;">Bem-vindo(a) à Agnaldo Gomes Academy!</h1>' ||
        '<p style="color:#b3b3b3;font-size:14px;margin:0;">Sua compra foi confirmada com sucesso.</p>' ||
      '</div>' ||

      '<p style="font-size:15px;line-height:1.6;color:#e5e5e5;">Olá, <strong>' || COALESCE(NULLIF(TRIM(p_buyer_name), ''), 'Aluno(a)') || '</strong>!</p>' ||
      '<p style="font-size:15px;line-height:1.6;color:#e5e5e5;">Seu acesso ao curso <strong style="color:#d4af37;">' || COALESCE(p_course_title, 'Agnaldo Gomes Academy') || '</strong> já está liberado na nossa plataforma.</p>' ||

      '<div style="background:#161616;padding:20px;border-radius:12px;border-left:4px solid #d4af37;margin:24px 0;">' ||
        '<p style="margin:0 0 10px;font-size:12px;text-transform:uppercase;letter-spacing:1px;color:#d4af37;font-weight:bold;">Seus Dados de Acesso</p>' ||
        '<p style="margin:10px 0;font-size:15px;color:#f5f5f5;"><strong>Login (E-mail):</strong> ' || p_to_email || '</p>' ||
        v_password_block ||
      '</div>' ||

      '<div style="text-align:center;margin:28px 0;">' ||
        '<a href="' || v_login_url || '" style="display:inline-block;background:#d4af37;color:#0a0a0a;text-decoration:none;font-weight:bold;font-size:15px;padding:14px 32px;border-radius:10px;">Acessar Área do Aluno</a>' ||
      '</div>' ||

      '<div style="background:#141414;padding:16px 18px;border-radius:10px;border:1px solid #262626;margin-top:24px;">' ||
        '<p style="margin:0 0 8px;font-size:13px;color:#ffffff;font-weight:bold;">🔒 Deseja personalizar sua senha?</p>' ||
        '<p style="margin:0;font-size:13px;line-height:1.55;color:#a3a3a3;">A senha acima é segura e exclusiva para você, mas se preferir trocá-la por uma de sua escolha, basta entrar na plataforma e acessar <a href="' || v_profile_password_url || '" style="color:#d4af37;text-decoration:underline;">Minha Conta &rarr; Alterar Senha</a>, ou redefinir diretamente em <a href="' || v_reset_url || '" style="color:#d4af37;text-decoration:underline;">Esqueci minha senha</a>.</p>' ||
      '</div>' ||

      '<hr style="border:none;border-top:1px solid #222;margin:28px 0 16px;" />' ||
      '<p style="font-size:12px;color:#737373;text-align:center;margin:0;">Agnaldo Gomes Academy &bull; Dúvidas? Basta responder a este e-mail.</p>' ||
    '</div>';

  SELECT net.http_post(
    url := 'https://api.resend.com/emails',
    headers := jsonb_build_object(
      'Authorization', 'Bearer ' || TRIM(v_api_key),
      'Content-Type', 'application/json'
    ),
    body := jsonb_build_object(
      'from', v_from_formatted,
      'to', jsonb_build_array(LOWER(TRIM(p_to_email))),
      'subject', 'Seu acesso chegou: ' || COALESCE(p_course_title, 'Agnaldo Gomes Academy'),
      'html', v_html
    )
  ) INTO v_request_id;

  RETURN v_request_id;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions;

-- ==============================================================================
-- 11. FUNÇÃO PRINCIPAL (RPC): Processar Compra Hotmart
-- Cria Login + Senha Segura -> Libera Curso Atrelado -> Envia E-mail via Resend
-- ==============================================================================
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
DECLARE
  v_email TEXT := LOWER(TRIM(COALESCE(p_buyer_email, '')));
  v_name TEXT := COALESCE(NULLIF(TRIM(p_buyer_name), ''), 'Aluno Hotmart');
  v_phone TEXT := NULLIF(TRIM(COALESCE(p_buyer_phone, '')), '');
  v_tx_id TEXT := COALESCE(NULLIF(TRIM(p_transaction_id), ''), 'hm_' || extract(epoch from now())::bigint::text);
  v_user_id UUID;
  v_course_id UUID;
  v_course_title TEXT;
  v_is_new_user BOOLEAN := false;
  v_plain_password TEXT := NULL;
  v_existing_meta JSONB;
  v_existing_role TEXT;
  v_already_sent_email BOOLEAN := false;
  v_resend_req_id BIGINT := NULL;
  v_email_sent BOOLEAN := false;
BEGIN
  IF v_email = '' THEN
    RETURN jsonb_build_object('success', false, 'error', 'E-mail do comprador é obrigatório.');
  END IF;

  -- Evitar reenviar e-mail duplicado se a mesma transação já foi processada e enviada
  SELECT email_sent, generated_password
  INTO v_already_sent_email, v_plain_password
  FROM public.hotmart_student_credentials
  WHERE transaction_id = v_tx_id
  LIMIT 1;

  -- A) Identificar o curso vinculado em hotmart_product_mapping
  IF p_custom_course_id IS NOT NULL THEN
    SELECT id, title INTO v_course_id, v_course_title
    FROM public.courses
    WHERE id = p_custom_course_id
    LIMIT 1;
  END IF;

  IF v_course_id IS NULL AND array_length(p_product_identifiers, 1) > 0 THEN
    SELECT m.course_id, c.title
    INTO v_course_id, v_course_title
    FROM public.hotmart_product_mapping m
    JOIN public.courses c ON c.id = m.course_id
    WHERE m.active = true
      AND (
        (m.hotmart_product_id IS NOT NULL AND LOWER(TRIM(m.hotmart_product_id)) = ANY (
          SELECT LOWER(TRIM(x)) FROM unnest(p_product_identifiers) AS x WHERE x IS NOT NULL AND TRIM(x) <> ''
        ))
        OR
        (m.hotmart_offer_id IS NOT NULL AND LOWER(TRIM(m.hotmart_offer_id)) = ANY (
          SELECT LOWER(TRIM(x)) FROM unnest(p_product_identifiers) AS x WHERE x IS NOT NULL AND TRIM(x) <> ''
        ))
        OR
        (m.hotmart_link IS NOT NULL AND LOWER(COALESCE(public.extract_hotmart_code_from_link(m.hotmart_link), '')) = ANY (
          SELECT LOWER(TRIM(x)) FROM unnest(p_product_identifiers) AS x WHERE x IS NOT NULL AND TRIM(x) <> ''
        ))
      )
    ORDER BY m.created_at DESC
    LIMIT 1;
  END IF;

  -- Busca direta também nas colunas do próprio curso (`public.courses`)
  IF v_course_id IS NULL AND array_length(p_product_identifiers, 1) > 0 THEN
    SELECT c.id, c.title
    INTO v_course_id, v_course_title
    FROM public.courses c
    WHERE
      (c.hotmart_product_id IS NOT NULL AND LOWER(TRIM(c.hotmart_product_id)) = ANY (
        SELECT LOWER(TRIM(x)) FROM unnest(p_product_identifiers) AS x WHERE x IS NOT NULL AND TRIM(x) <> ''
      ))
      OR
      (c.hotmart_offer_id IS NOT NULL AND LOWER(TRIM(c.hotmart_offer_id)) = ANY (
        SELECT LOWER(TRIM(x)) FROM unnest(p_product_identifiers) AS x WHERE x IS NOT NULL AND TRIM(x) <> ''
      ))
      OR
      (c.hotmart_link IS NOT NULL AND LOWER(COALESCE(public.extract_hotmart_code_from_link(c.hotmart_link), '')) = ANY (
        SELECT LOWER(TRIM(x)) FROM unnest(p_product_identifiers) AS x WHERE x IS NOT NULL AND TRIM(x) <> ''
      ))
    ORDER BY c.updated_at DESC NULLS LAST
    LIMIT 1;
  END IF;

  -- Fallback para o curso ativo já vinculado em hotmart_product_mapping
  IF v_course_id IS NULL THEN
    SELECT m.course_id, c.title
    INTO v_course_id, v_course_title
    FROM public.hotmart_product_mapping m
    JOIN public.courses c ON c.id = m.course_id
    WHERE m.active = true
    ORDER BY m.created_at DESC
    LIMIT 1;
  END IF;

  IF v_course_id IS NULL THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Nenhum curso ativo vinculado encontrado na tabela hotmart_product_mapping.'
    );
  END IF;

  -- B) Localizar ou criar usuário no Supabase Auth com Senha Segura
  SELECT id, raw_user_meta_data
  INTO v_user_id, v_existing_meta
  FROM auth.users
  WHERE LOWER(TRIM(email)) = v_email
  LIMIT 1;

  IF v_user_id IS NULL THEN
    v_is_new_user := true;
    v_user_id := gen_random_uuid();
    v_plain_password := COALESCE(NULLIF(TRIM(p_password_override), ''), public.generate_academy_password());

    INSERT INTO auth.users (
      instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
      raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
      confirmation_token, email_change, email_change_token_new, recovery_token,
      is_sso_user, is_anonymous
    ) VALUES (
      '00000000-0000-0000-0000-000000000000',
      v_user_id,
      'authenticated',
      'authenticated',
      v_email,
      crypt(v_plain_password, gen_salt('bf')),
      timezone('utc'::text, now()),
      '{"provider":"email","providers":["email"]}'::jsonb,
      jsonb_build_object(
        'role', 'STUDENT',
        'full_name', v_name,
        'phone', v_phone,
        'origin', 'hotmart'
      ),
      timezone('utc'::text, now()),
      timezone('utc'::text, now()),
      '', '', '', '',
      false, false
    );

    INSERT INTO auth.identities (
      id, user_id, provider_id, identity_data, provider, last_sign_in_at, created_at, updated_at
    ) VALUES (
      gen_random_uuid(),
      v_user_id,
      v_user_id::text,
      jsonb_build_object(
        'sub', v_user_id::text,
        'email', v_email,
        'email_verified', true,
        'phone_verified', false
      ),
      'email',
      timezone('utc'::text, now()),
      timezone('utc'::text, now()),
      timezone('utc'::text, now())
    );
  ELSE
    v_existing_role := LOWER(COALESCE(v_existing_meta->>'role', ''));
    IF v_existing_role NOT IN ('admin', 'studio_admin', 'academy_admin', 'loja_admin') THEN
      UPDATE auth.users
      SET
        raw_user_meta_data = COALESCE(raw_user_meta_data, '{}'::jsonb) || jsonb_build_object(
          'role', 'STUDENT',
          'full_name', COALESCE(NULLIF(raw_user_meta_data->>'full_name', ''), v_name)
        ),
        email_confirmed_at = COALESCE(email_confirmed_at, timezone('utc'::text, now())),
        updated_at = timezone('utc'::text, now())
      WHERE id = v_user_id;
    END IF;
  END IF;

  -- C) Garantir perfil de aluno em public.profiles
  INSERT INTO public.profiles (id, email, full_name, phone, role)
  VALUES (v_user_id, v_email, v_name, v_phone, 'STUDENT')
  ON CONFLICT (id) DO UPDATE SET
    email = EXCLUDED.email,
    full_name = COALESCE(NULLIF(public.profiles.full_name, ''), EXCLUDED.full_name),
    phone = COALESCE(public.profiles.phone, EXCLUDED.phone),
    role = CASE
      WHEN UPPER(public.profiles.role::text) IN ('ADMIN', 'STUDIO_ADMIN', 'ACADEMY_ADMIN', 'LOJA_ADMIN')
        THEN public.profiles.role
      ELSE 'STUDENT'::public.user_role
    END,
    is_blocked = false,
    updated_at = timezone('utc'::text, now());

  -- D) Liberar matrícula do curso na Academy (course_enrollments)
  INSERT INTO public.course_enrollments (user_id, course_id, enrolled_at)
  VALUES (v_user_id, v_course_id, timezone('utc'::text, now()))
  ON CONFLICT (user_id, course_id) DO NOTHING;

  -- E) Registrar pagamento em payment_records
  IF EXISTS (SELECT 1 FROM public.payment_records WHERE provider_payment_id = v_tx_id) THEN
    UPDATE public.payment_records
    SET
      user_id = v_user_id,
      course_id = v_course_id,
      status = 'paid',
      amount_brl = COALESCE(p_amount_brl, amount_brl, 0),
      paid_at = COALESCE(paid_at, timezone('utc'::text, now())),
      updated_at = timezone('utc'::text, now())
    WHERE provider_payment_id = v_tx_id;
  ELSE
    INSERT INTO public.payment_records (
      user_id, course_id, provider, provider_payment_id, amount_brl, currency, status, paid_at, metadata
    ) VALUES (
      v_user_id, v_course_id, 'hotmart', v_tx_id, COALESCE(p_amount_brl, 0), 'BRL', 'paid',
      timezone('utc'::text, now()),
      jsonb_build_object(
        'hotmart_event', p_event_type,
        'buyer_name', v_name,
        'buyer_email', v_email,
        'buyer_phone', v_phone
      )
    );
  END IF;

  -- F) Disparar e-mail com Login, Senha Segura e link p/ trocar senha via Resend (`email_fwd_config`)
  IF NOT COALESCE(p_skip_email, false) AND NOT COALESCE(v_already_sent_email, false) THEN
    v_resend_req_id := public.send_academy_access_email(
      p_to_email           := v_email,
      p_buyer_name         := v_name,
      p_course_title       := v_course_title,
      p_generated_password := v_plain_password
    );
    v_email_sent := (v_resend_req_id IS NOT NULL);
  ELSE
    v_email_sent := COALESCE(v_already_sent_email, false);
  END IF;

  -- G) Salvar credenciais e status de envio em hotmart_student_credentials
  INSERT INTO public.hotmart_student_credentials (
    transaction_id, user_id, course_id, buyer_name, login_email, buyer_phone,
    generated_password, is_new_user, access_status, email_sent, resend_request_id
  ) VALUES (
    v_tx_id, v_user_id, v_course_id, v_name, v_email, v_phone,
    v_plain_password, v_is_new_user, 'active', v_email_sent, v_resend_req_id
  )
  ON CONFLICT (transaction_id) DO UPDATE SET
    user_id = EXCLUDED.user_id,
    course_id = EXCLUDED.course_id,
    buyer_name = EXCLUDED.buyer_name,
    login_email = EXCLUDED.login_email,
    buyer_phone = COALESCE(EXCLUDED.buyer_phone, public.hotmart_student_credentials.buyer_phone),
    generated_password = COALESCE(public.hotmart_student_credentials.generated_password, EXCLUDED.generated_password),
    access_status = 'active',
    email_sent = (public.hotmart_student_credentials.email_sent OR EXCLUDED.email_sent),
    resend_request_id = COALESCE(EXCLUDED.resend_request_id, public.hotmart_student_credentials.resend_request_id),
    updated_at = timezone('utc'::text, now());

  -- H) Log do evento no webhook
  INSERT INTO public.hotmart_webhook_events (
    transaction_id, event_type, buyer_email, product_id, user_id, course_id, status
  ) VALUES (
    v_tx_id, p_event_type, v_email, COALESCE(p_product_identifiers[1], 'hotmart_mapped'), v_user_id, v_course_id, 'approved'
  )
  ON CONFLICT (transaction_id) DO UPDATE SET
    event_type = EXCLUDED.event_type,
    buyer_email = EXCLUDED.buyer_email,
    user_id = EXCLUDED.user_id,
    course_id = EXCLUDED.course_id,
    status = 'approved';

  RETURN jsonb_build_object(
    'success', true,
    'is_new_user', v_is_new_user,
    'user_id', v_user_id,
    'course_id', v_course_id,
    'course_title', v_course_title,
    'login_email', v_email,
    'generated_password', v_plain_password,
    'email_sent', v_email_sent,
    'resend_request_id', v_resend_req_id,
    'login_url', 'https://academy.agnaldogomes.com/login',
    'change_password_url', 'https://academy.agnaldogomes.com/aluno/perfil#alterar-senha'
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions;

-- ==============================================================================
-- 12. FUNÇÃO DE REEMBOLSO / CANCELAMENTO HOTMART
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.revoke_hotmart_purchase(
  p_transaction_id TEXT,
  p_event_type TEXT DEFAULT 'PURCHASE_REFUNDED'
)
RETURNS JSONB AS $$
DECLARE
  v_user_id UUID;
  v_course_id UUID;
  v_new_status TEXT := CASE WHEN UPPER(p_event_type) LIKE '%REFUND%' THEN 'refunded' ELSE 'cancelled' END;
BEGIN
  UPDATE public.payment_records
  SET status = v_new_status, updated_at = timezone('utc'::text, now())
  WHERE provider_payment_id = p_transaction_id
  RETURNING user_id, course_id INTO v_user_id, v_course_id;

  IF v_user_id IS NULL THEN
    SELECT user_id, course_id INTO v_user_id, v_course_id
    FROM public.hotmart_student_credentials
    WHERE transaction_id = p_transaction_id;
  END IF;

  IF v_user_id IS NOT NULL AND v_course_id IS NOT NULL THEN
    DELETE FROM public.course_enrollments
    WHERE user_id = v_user_id AND course_id = v_course_id;
  END IF;

  UPDATE public.hotmart_student_credentials
  SET access_status = 'revoked', updated_at = timezone('utc'::text, now())
  WHERE transaction_id = p_transaction_id;

  UPDATE public.hotmart_webhook_events
  SET event_type = p_event_type, status = v_new_status
  WHERE transaction_id = p_transaction_id;

  RETURN jsonb_build_object(
    'success', true,
    'status', v_new_status,
    'user_id', v_user_id,
    'course_id', v_course_id
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- Remover assinatura antiga de 9 parâmetros se existir e restringir permissões
DROP FUNCTION IF EXISTS public.process_hotmart_purchase(TEXT, TEXT, TEXT, TEXT, TEXT[], UUID, NUMERIC, TEXT, TEXT);

REVOKE ALL ON FUNCTION public.send_academy_access_email(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.send_academy_access_email(TEXT, TEXT, TEXT, TEXT) TO postgres, service_role;

REVOKE ALL ON FUNCTION public.process_hotmart_purchase(TEXT, TEXT, TEXT, TEXT, TEXT[], UUID, NUMERIC, TEXT, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_hotmart_purchase(TEXT, TEXT, TEXT, TEXT, TEXT[], UUID, NUMERIC, TEXT, TEXT, BOOLEAN) TO postgres, service_role;

REVOKE ALL ON FUNCTION public.revoke_hotmart_purchase(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.revoke_hotmart_purchase(TEXT, TEXT) TO postgres, service_role;
