# Documentação de Banco de Dados (Supabase)

Todos os scripts SQL do projeto estão centralizados e organizados por **módulos do sistema** (camadas) dentro desta pasta `sql_scripts/`, sem duplicidades.

## Camadas

### 📁 `01_core` — Base Global, Auth, RLS, Webhooks e Cron
Scripts fundamentais compartilhados entre os módulos:
- `supabase_schema_full.sql`: Schema principal completo da aplicação (`profiles`, `courses`, `products`, `orders`, `salon_*`).
- `supabase_schema.sql`: Schema inicial legado.
- `setup_storage.sql`: Configuração de buckets do Supabase Storage (`academy-assets`).
- `add_blocked_column.sql`: Coluna `is_blocked` na tabela `profiles`.
- `supabase_migration_add_permissions.sql`: Coluna `permissions` (JSONB) em `profiles`.
- `fix_rls_recursion.sql`: Função `get_user_role()` (`SECURITY DEFINER`) e políticas RLS sem recursão.
- `fix_rls_studio_admin.sql`: Políticas RLS completas para acesso de `studio_admin` e secretaria.
- `fix_rls_salon_marketing_rules.sql`: Políticas RLS para `salon_marketing_rules`.
- `supabase_migration_marketing_rules.sql`: Tabela de regras de automação de marketing.
- `008_setup_pg_cron_dispatcher.sql`: Agendamento automático via `pg_cron` + `pg_net` para disparo de lembretes e marketing.
- `supabase_migration_audit.sql`: Logs de auditoria (`salon_appointment_logs`) e triggers automáticos.
- `supabase_migration_notifications.sql`: Sistema global de notificações.
- `supabase_migration_email_fwd_config.sql`: Configuração protegida do Resend (`public.email_fwd_config` com `resend_api_key`, `from_addr = contato@agnaldogomes.com` e `forward_to = agnaldogom@icloud.com`).
- `supabase_migration_settings.sql`: Configurações gerais (`salon_system_settings`).
- `supabase_migration_financial_reports.sql`: View materializada `mv_financeiro_diario` e relatórios unificados.
- `supabase_migration_bolten_idempotency.sql`: Idempotência de webhooks Bolten (`bolten_webhook_events`).
- `supabase_migration_mp_webhook.sql`: Logs de webhooks Mercado Pago (`mp_webhook_logs`).
- `supabase_migration_stripe_webhook.sql`: Idempotência de webhooks Stripe (`stripe_webhook_events`).
- `supabase_migration_importacao_fox.sql`: Campos auxiliares para importação de dados do sistema legado Fox.

### 📁 `02_studio` — Salão de Beleza, Agenda, Caixa e Comissões
Tabelas e alterações exclusivas da operação do Studio:
- `setup_finance_tables.sql`: Tabelas de caixa diário (`caixa_diario`) e movimentações (`financial_transactions`).
- `supabase_migration_agendamento_ativo.sql`: Flag global `agendamento_ativo` em `loja_settings`.
- `add_agendamento_direto.sql`: Flag `agendamento_direto` em `loja_settings`.
- `supabase_migration_allow_overlap.sql`: Suporte a encaixes / sobreposição de horários (`allow_overlap`).
- `supabase_migration_clientes_fixos.sql`: Recorrência de agendamentos para clientes fixos.
- `supabase_migration_codigo_cliente.sql`: Código sequencial (`codigo`), migração do campo `notes` e índice em `salon_customers`.
- `supabase_migration_comanda.sql`: Itens de comanda por atendimento (`salon_appointment_items`).
- `supabase_migration_sub_services.sql`: Sub-serviços em agendamentos (`sub_services`).
- `add_is_addon.sql`: Flag de serviço adicional (`is_addon`) em `salon_services`.
- `supabase_migration_variable_price.sql`: Suporte a serviços com preço variável ("a partir de").
- `supabase_migration_auxiliares_insumos.sql`: Auxiliares e desconto de insumos em atendimentos.
- `supabase_migration_comissoes.sql`: Regras de comissão por profissional/serviço (`salon_commission_rules`).
- `supabase_migration_default_commission.sql`: Percentual de comissão padrão em serviços.
- `supabase_migration_fechamento_gestao.sql`: Status financeiro e fechamento de atendimentos.
- `supabase_migration_estoque_senhas_logs.sql`: PIN de retirada de estoque (`stock_pin`) e logs para profissionais.
- `supabase_migration_secretaria_profissionais.sql`: Permissões RLS da secretaria sobre profissionais.
- `supabase_migration_noivas.sql`: Pacotes, agenda e pagamentos de Noivas (`salon_bride_*`).

### 📁 `03_academy` — Plataforma EAD, Cursos Online e VIP
Tabelas da área do aluno e gestão de cursos:
- `supabase_migration_academy.sql`: Tabelas complementares da comunidade (`community_comments`) e anotações (`lesson_notes`).
- `supabase_migration_community.sql`: Posts, reações e comentários da comunidade Academy.
- `bunny_videos_schema.sql`: Catálogo de vídeos integrados ao BunnyCDN (`academy_videos`).
- `setup_academy_settings.sql`: Tabela `academy_settings` e políticas RLS.
- `supabase_migration_vip.sql`: Cursos presenciais VIP (`academy_vip_courses` e `academy_vip_schedules`).
- `scratch_make_nullable.sql`: Torna `course_id` opcional em `academy_vip_schedules`.
- `supabase_migration_academy_payments.sql`: Registro de pagamentos (`payment_records`) e matrícula automática pós-pagamento.
- `006_coupons_and_course_products.sql`: Produtos de curso (`course_products` Stripe/Hotmart), cupons e compras.
- `007_course_purchases.sql`: Índices e trigger de metadados em `course_purchases`.
- `add_stripe_link.sql`: Coluna `stripe_payment_link` na tabela `courses`.
- `supabase_migration_hotmart_webhook.sql`: Integração Hotmart → Academy (`hotmart_product_mapping`, geração de Login/Senha em `auth.users` + `hotmart_student_credentials`, matrícula automática via RPC `process_hotmart_purchase` e revogação em `revoke_hotmart_purchase`).
- `supabase_migration_certificates.sql`: Emissão e validação de certificados (`course_certificates`).
- `supabase_migration_certificate_bg.sql`: Coluna `certificate_bg_url` em `courses`.

### 📁 `04_loja` — E-commerce, Produtos, Estoque e Fidelidade
Tabelas da loja virtual e integração de estoque:
- `migrate-products-columns.sql`: Colunas `featured`, `tagline`, `rating` e `reviews` em `products`.
- `009_products_promo_price.sql`: Preço promocional (`original_price` e `discount_pct`) em `products`.
- `supabase_migration_products_images.sql`: Suporte a múltiplas imagens (`images` JSONB) em `products`.
- `supabase_migration_cart.sql`: Carrinho persistente server-side (`carts` e `cart_items`).
- `supabase_migration_checkout_stock.sql`: RPC transacional `create_order_with_stock_check`.
- `supabase_migration_coupons.sql`: Sistema unificado de cupons (`coupons` + RPC `validate_coupon`).
- `supabase_migration_envios.sql`: Dimensões de frete e configuração Melhor Envio / Motoboy (`shipping_config`).
- `supabase_migration_estoque.sql`: Controle de estoque interno (`salon_inventory`).
- `supabase_migration_integra_estoque.sql`: Vínculo entre produtos da Loja e `salon_inventory`.
- `supabase_migration_comissoes_produtos.sql`: Comissão de venda de produtos e taxas (`payment_fees`).
- `loyalty_migration.sql`: Saldo de pontos (`loyalty_points`) em `salon_customers`.
- `supabase_migration_fidelidade_ativa.sql`: Tabela `loja_settings` e flag `fidelidade_ativa`.
- `supabase_migration_fidelidade_produtos.sql`: Custo em pontos (`points_cost`) no inventário.
- `supabase_migration_fidelity_points.sql`: Recompensa e custo em pontos nos serviços.

### 📁 `05_seeds` — Dados Iniciais
Scripts para popular o banco de dados:
- `seed_servicos_agnaldo_gomes.sql`: Profissionais base, catálogo oficial de serviços e vínculos com UUIDs v4 válidos.

---
**Ordem recomendada para um banco novo**: `01_core` → `02_studio` / `03_academy` / `04_loja` → `05_seeds`.
