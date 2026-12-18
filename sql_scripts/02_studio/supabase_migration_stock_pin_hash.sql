-- ==============================================================================
-- MIGRATION: PIN DE ESTOQUE HASHEADO (auditoria fase 4)
-- NÃO aplicar sem o Anderson aprovar; o código já funciona sem ela.
--
-- O PIN passou a ser validado no servidor (POST /api/admin/estoque/pin) e
-- gravado como hash scrypt (formato scrypt$v1$N$r$p$salt$hash) na coluna
-- stock_pin (TEXT, comporta o hash) e em weekly_schedule._meta.stock_pin.
-- PIN legado em texto puro que confere é migrado para hash na primeira
-- validação; PIN padrão antigo ('1234' etc.) não valida mais e precisa ser
-- redefinido pela gestão (PUT /api/admin/estoque/pin).
--
-- Esta migration só remove o DEFAULT '1234' da coluna, para profissional
-- novo sem PIN definido não nascer com a senha padrão conhecida. O código
-- já grava NULL explícito na criação, então ela é cinto e suspensório.
-- Não apaga PINs existentes: quem ainda está no padrão é bloqueado pelo
-- código até a gestão redefinir, sem perder o registro de quem falta.
-- ==============================================================================

ALTER TABLE salon_professionals
    ALTER COLUMN stock_pin DROP DEFAULT;

COMMENT ON COLUMN salon_professionals.stock_pin IS 'Hash scrypt do PIN de estoque do profissional (validado no servidor; nunca exibir). NULL = PIN não definido.';

-- ==============================================================================
-- FIM DA MIGRATION
-- ==============================================================================
