-- ==============================================================================
-- MIGRATION FASE 6: MENSAGENS/CRON — opt-out e anti-duplicação atômica
--
-- Como aplicar: SQL Editor do Supabase. Faça backup/snapshot antes.
-- O código da fase 6 funciona SEM esta migration (opt-out em
-- salon_system_settings.marketing_optouts; cooldown/teto lidos dos logs
-- diários legados marketing_disparos_*), mas só COM ela valem:
--   1. Reserva atômica anti-concorrência: UNIQUE em chave_unica impede
--      duas execuções simultâneas do cron de enviarem a mesma mensagem
--      (antes era check-then-send no JSON de settings, com corrida).
--   2. Opt-out estruturado por telefone/cliente (consulta indexada).
-- Aplique ANTES de considerar a duplicação em concorrência fechada.
--
-- O que faz:
--   1. salon_marketing_optouts: quem respondeu PARAR/SAIR/STOP no
--      WhatsApp. phone normalizado (55+DDD+número), UNIQUE.
--   2. salon_marketing_dispatches: reserva/log de cada disparo.
--      chave_unica UNIQUE, ex.: feedback:<agendamento_id>,
--      reativacao:<cliente_id>:<YYYY-MM-DD>, aniversario:<cliente_id>:<ano>,
--      confirmacao:<agendamento_id>, lembrete:<agendamento_id>,
--      mkt_rule:<regra_id>:<agendamento_id>.
--      status RESERVED (reservado antes do envio) -> SENT; falha de envio
--      apaga a reserva no código para permitir nova tentativa.
--   3. RLS habilitado SEM policies públicas: só service_role (crons e
--      webhook server-side) acessa. Nenhuma leitura pelo navegador.
-- ==============================================================================

BEGIN;

-- 1. Opt-out de marketing
CREATE TABLE IF NOT EXISTS salon_marketing_optouts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone TEXT NOT NULL,
  customer_id UUID REFERENCES salon_customers(id) ON DELETE SET NULL,
  origem TEXT NOT NULL DEFAULT 'whatsapp',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_salon_marketing_optouts_phone
  ON salon_marketing_optouts (phone);
CREATE INDEX IF NOT EXISTS idx_salon_marketing_optouts_customer
  ON salon_marketing_optouts (customer_id)
  WHERE customer_id IS NOT NULL;

COMMENT ON TABLE salon_marketing_optouts IS
  'Opt-out de mensagens de marketing (PARAR/SAIR/STOP no WhatsApp, fase 6). phone normalizado 55+DDD+numero. Bloqueia reativacao, regra, feedback e aniversario; confirmacao/lembrete de agendamento sao transacionais e nao bloqueiam.';

-- 2. Reserva/log de disparos (anti-duplicação em concorrência)
CREATE TABLE IF NOT EXISTS salon_marketing_dispatches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  chave_unica TEXT NOT NULL,
  tipo TEXT NOT NULL,
  customer_id UUID REFERENCES salon_customers(id) ON DELETE SET NULL,
  phone TEXT,
  status TEXT NOT NULL DEFAULT 'RESERVED'
    CHECK (status IN ('RESERVED', 'SENT')),
  reserved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_salon_marketing_dispatches_chave
  ON salon_marketing_dispatches (chave_unica);
CREATE INDEX IF NOT EXISTS idx_salon_marketing_dispatches_cliente_tipo
  ON salon_marketing_dispatches (customer_id, tipo, sent_at)
  WHERE customer_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_salon_marketing_dispatches_created
  ON salon_marketing_dispatches (created_at);

COMMENT ON TABLE salon_marketing_dispatches IS
  'Reserva antes do envio + log de disparos dos crons (fase 6). UNIQUE em chave_unica = anti-duplicacao segura em concorrencia. RESERVED velho (>2h) pode ser retomado pelo codigo.';

-- 3. RLS: sem policies = só service_role. Telefone de cliente não vai
-- para o navegador por estas tabelas.
ALTER TABLE salon_marketing_optouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE salon_marketing_dispatches ENABLE ROW LEVEL SECURITY;

COMMIT;
