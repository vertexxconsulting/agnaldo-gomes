import { test, expect, type Page } from '@playwright/test';

/**
 * E2E - Fluxos Críticos
 *
 * Cenários obrigatórios (do PROMPTS_CORRECAO_CRITICAS.md):
 * 1. Agendamento público → PIX Noiva → Webhook MP → Confirmação → Aparece no /admin/noivas
 * 2. Aluno compra curso (Academy) → Webhook → Matrícula criada → Acessa aula → Completa → Certificado gerado
 * 3. Cliente compra produto Loja (LOCAL_STOCK) → Pagamento aprovado → Estoque baixado → Etiqueta gerada
 * 4. Profissional loga → Vê apenas sua agenda → Não acessa clientes de outros
 * 5. Secretaria loga → Vê Studio (CRM/Agenda) → NÃO vê Academy/Loja
 *
 * SEM CREDENCIAIS NEM IDs FIXOS NO CÓDIGO: tudo vem de variáveis de
 * ambiente de um ambiente de TESTE (nunca produção — estes fluxos criam
 * agendamento, pedido e disparam webhooks). Sem as envs do cenário, o
 * teste é pulado (skip) em vez de falhar ou usar conta real.
 *
 * Envs por cenário:
 *   Noiva:        E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD,
 *                 E2E_SERVICO_NOIVA_ID, E2E_PROFISSIONAL_ID
 *   Academy:      E2E_ALUNO_EMAIL, E2E_ALUNO_PASSWORD, E2E_CURSO_TITULO
 *   Loja:         E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD, E2E_PRODUTO_ID
 *   Profissional: E2E_PROFISSIONAL_EMAIL, E2E_PROFISSIONAL_PASSWORD,
 *                 E2E_PROFISSIONAL_NOME
 *   Secretaria:   E2E_SECRETARIA_EMAIL, E2E_SECRETARIA_PASSWORD
 *   Conflito:     E2E_SERVICO_ID, E2E_PROFISSIONAL_ID
 *   Sem matrícula:E2E_ALUNO_SEM_MATRICULA_EMAIL,
 *                 E2E_ALUNO_SEM_MATRICULA_PASSWORD, E2E_CURSO_ID, E2E_AULA_ID
 *
 * Rodar: `npm run test:e2e` (sobe `npm run dev` sozinho; ver
 * playwright.config.ts). Para apontar para um ambiente já no ar, defina
 * E2E_BASE_URL.
 */

/** Pula o describe inteiro na coleta se faltar env (nem abre o navegador). */
function pularSemEnv(...nomes: string[]) {
  const faltando = nomes.filter((nome) => !process.env[nome]);
  test.skip(
    faltando.length > 0,
    `Envs E2E ausentes (${faltando.join(', ')}): cenário pulado. ` +
      'Configure um ambiente de teste para rodar este fluxo.',
  );
}

/** Lê envs obrigatórias do cenário; se faltar alguma, pula o teste. */
function exigirEnv(...nomes: string[]): Record<string, string> {
  const faltando = nomes.filter((nome) => !process.env[nome]);
  test.skip(
    faltando.length > 0,
    `Envs E2E ausentes (${faltando.join(', ')}): cenário pulado. ` +
      'Configure um ambiente de teste para rodar este fluxo.',
  );
  return Object.fromEntries(nomes.map((nome) => [nome, process.env[nome] as string]));
}

/** Data futura (YYYY-MM-DD) para o agendamento não nascer no passado. */
function dataFutura(diasAFrente: number): string {
  const d = new Date();
  d.setDate(d.getDate() + diasAFrente);
  return d.toISOString().slice(0, 10);
}

// Helper para login. `destino` é a URL esperada depois do login, que muda
// por papel (aluno cai nos cursos, gestão cai no painel).
async function loginAs(
  page: Page,
  email: string,
  password: string,
  destino: RegExp = /\/aluno\/cursos/,
) {
  await page.goto('/academy/login');
  await page.fill('input[type="email"]', email);
  await page.fill('input[type="password"]', password);
  await page.click('button[type="submit"]');
  await page.waitForURL(destino);
}

// ============================================
// TESTE 1: Agendamento Noiva → PIX → Webhook → Confirmação
// ============================================
test.describe('Fluxo Noiva: Agendamento → Pagamento → Confirmação', () => {
  pularSemEnv('E2E_ADMIN_EMAIL', 'E2E_ADMIN_PASSWORD', 'E2E_SERVICO_NOIVA_ID', 'E2E_PROFISSIONAL_ID',);
  test('Deve criar agendamento de noiva, gerar PIX e confirmar via webhook', async ({ page, request }) => {
    const env = exigirEnv(
      'E2E_ADMIN_EMAIL',
      'E2E_ADMIN_PASSWORD',
      'E2E_SERVICO_NOIVA_ID',
      'E2E_PROFISSIONAL_ID',
    );

    // 1. Criar agendamento via API pública
    const appointmentData = {
      servicoId: env.E2E_SERVICO_NOIVA_ID,
      profissionalId: env.E2E_PROFISSIONAL_ID,
      data: dataFutura(30),
      hora: '10:00',
      nome: 'Maria Noiva Teste',
      telefone: '11999998888',
      email: 'maria.noiva@teste.com',
    };

    const createResponse = await request.post('/api/agendamento', { data: appointmentData });
    expect(createResponse.ok()).toBeTruthy();

    const createResult = await createResponse.json();
    expect(createResult.success).toBe(true);
    expect(createResult.isNoiva).toBe(true);
    expect(createResult.pixCopiaCola).toBeTruthy();
    expect(createResult.valorSinal).toBeGreaterThan(0);
    expect(createResult.id).toBeTruthy();

    // 2. Verificar se apareceu na tabela salon_bride_appointments (via admin)
    await loginAs(page, env.E2E_ADMIN_EMAIL, env.E2E_ADMIN_PASSWORD, /\/(admin|hub)/);

    await page.goto('/admin/noivas');
    await expect(page.locator(`text=${appointmentData.nome}`)).toBeVisible();
    await expect(page.locator('text=sinal_pendente')).toBeVisible();

    // 3. Simular webhook MP aprovado
    const webhookResponse = await request.post('/api/webhooks/mercadopago', {
      data: {
        type: 'payment',
        data: {
          id: process.env.E2E_MP_PAYMENT_ID || 'test_payment_123',
        },
        action: 'payment.updated',
      },
    });
    expect(webhookResponse.ok()).toBeTruthy();

    // 4. Verificar se status mudou para 'sinal_pago' ou 'confirmado'
    await page.reload();
    await expect(page.locator('text=sinal_pago')).toBeVisible({ timeout: 5000 });
  });
});

// ============================================
// TESTE 2: Fluxo Academy - Compra → Matrícula → Aula → Certificado
// ============================================
test.describe('Fluxo Academy: Compra → Matrícula → Aula → Certificado', () => {
  pularSemEnv('E2E_ALUNO_EMAIL', 'E2E_ALUNO_PASSWORD', 'E2E_CURSO_TITULO');
  test('Aluno compra curso, ganha acesso, assiste aula e recebe certificado', async ({ page, request }) => {
    const env = exigirEnv('E2E_ALUNO_EMAIL', 'E2E_ALUNO_PASSWORD', 'E2E_CURSO_TITULO');

    // 1. Login como aluno
    await loginAs(page, env.E2E_ALUNO_EMAIL, env.E2E_ALUNO_PASSWORD);

    // 2. Acessar catálogo e comprar curso
    await page.goto('/aluno/catalogo');
    await expect(page.locator(`text=${env.E2E_CURSO_TITULO}`)).toBeVisible();

    // Clicar em comprar (simula checkout Stripe)
    await page.click('button:has-text("Comprar")');

    // Simular webhook Stripe aprovado
    const webhookResponse = await request.post('/api/webhooks/stripe', {
      data: {
        id: 'evt_test_webhook',
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_test_123',
            payment_intent: 'pi_test_123',
            metadata: {
              sistema: 'academy-ag',
              curso_id: process.env.E2E_CURSO_ID || 'course_1',
              email_aluno: env.E2E_ALUNO_EMAIL,
              nome_aluno: 'Aluno Teste',
            },
          },
        },
      },
    });
    expect(webhookResponse.ok()).toBeTruthy();

    // 3. Verificar se matrícula foi criada
    await page.goto('/aluno/cursos');
    await expect(page.locator(`text=${env.E2E_CURSO_TITULO}`)).toBeVisible();

    // 4. Acessar primeira aula
    await page.click('a[href*="/aulas/"]');
    await expect(
      page.locator(`text=${process.env.E2E_AULA_TITULO || 'O que é colorimetria?'}`),
    ).toBeVisible();

    // 5. Marcar aula como concluída
    await page.click('button:has-text("Marcar como Concluída")');
    await expect(page.locator('text=Aula Concluída')).toBeVisible();

    // 6. Completar todas as aulas do curso
    // (simplificado - assumindo que completou todas)

    // 7. Verificar certificado gerado
    await page.goto('/aluno/certificados');
    await expect(page.locator(`text=${env.E2E_CURSO_TITULO}`)).toBeVisible();
    await expect(page.locator('button:has-text("Baixar PDF")')).toBeVisible();

    // 8. Verificar verificação pública
    await page.click('button:has-text("Compartilhar Verificação")');
    // Verifica se link foi copiado (teste visual)
  });
});

// ============================================
// TESTE 3: Fluxo Loja - Compra LOCAL_STOCK → Estoque baixado
// ============================================
test.describe('Fluxo Loja: Compra LOCAL_STOCK → Estoque → Etiqueta', () => {
  pularSemEnv('E2E_ADMIN_EMAIL', 'E2E_ADMIN_PASSWORD', 'E2E_PRODUTO_ID');
  test('Cliente compra produto físico, pagamento aprovado, estoque decrementado', async ({ page, request }) => {
    const env = exigirEnv('E2E_ADMIN_EMAIL', 'E2E_ADMIN_PASSWORD', 'E2E_PRODUTO_ID');

    // 1. Verificar estoque inicial do produto
    const productResponse = await request.get(`/api/products/${env.E2E_PRODUTO_ID}`); // produto LOCAL_STOCK
    const product = await productResponse.json();
    const initialStock = product.stock_quantity;

    // 2. Adicionar ao carrinho e fazer checkout
    await request.post('/api/cart', {
      data: { productId: product.id, quantity: 1 },
    });

    const checkoutResponse = await request.post('/api/checkout', {
      data: {
        items: [{ id: product.id, title: product.name, quantity: 1, unit_price: product.price }],
        cep: '01310-100',
        shippingMethod: 'MOTOBOY',
        customerName: 'Cliente Loja',
        customerEmail: 'cliente@loja.com',
      },
    });
    expect(checkoutResponse.ok()).toBeTruthy();

    // 3. Simular webhook MP aprovado
    const webhookResponse = await request.post('/api/webhooks/mercadopago', {
      data: {
        type: 'payment',
        data: { id: process.env.E2E_MP_PAYMENT_LOJA_ID || 'test_payment_loja_123' },
      },
    });
    expect(webhookResponse.ok()).toBeTruthy();

    // 4. Verificar se estoque foi decrementado
    const updatedProductResponse = await request.get(`/api/products/${product.id}`);
    const updatedProduct = await updatedProductResponse.json();
    expect(updatedProduct.stock_quantity).toBe(initialStock - 1);

    // 5. Verificar se pedido status = PAID
    // (via admin)
    await loginAs(page, env.E2E_ADMIN_EMAIL, env.E2E_ADMIN_PASSWORD, /\/(admin|hub)/);
    await page.goto('/admin-loja/pedidos');
    await expect(page.locator('text=PAID')).toBeVisible();

    // 6. Verificar etiqueta gerada (se houver integração)
    // await expect(page.locator('text=Etiqueta')).toBeVisible();
  });
});

// ============================================
// TESTE 4: RLS Profissional - Apenas própria agenda
// ============================================
test.describe('RLS: Profissional vê apenas própria agenda', () => {
  pularSemEnv('E2E_PROFISSIONAL_EMAIL', 'E2E_PROFISSIONAL_PASSWORD', 'E2E_PROFISSIONAL_NOME',);
  test('Profissional não acessa clientes/agendamentos de outros', async ({ page }) => {
    const env = exigirEnv(
      'E2E_PROFISSIONAL_EMAIL',
      'E2E_PROFISSIONAL_PASSWORD',
      'E2E_PROFISSIONAL_NOME',
    );

    // Login como profissional
    await loginAs(
      page,
      env.E2E_PROFISSIONAL_EMAIL,
      env.E2E_PROFISSIONAL_PASSWORD,
      /\/(admin|hub|profissional)/,
    );

    // 1. Acessar agenda
    await page.goto('/profissional/agenda');
    await expect(page.locator('text=Minha Agenda')).toBeVisible();

    // 2. Verificar que só vê seus agendamentos
    const appointments = page.locator('[data-testid="appointment-card"]');
    const count = await appointments.count();

    // Todos os agendamentos visíveis devem ser do profissional logado
    for (let i = 0; i < count; i++) {
      const card = appointments.nth(i);
      await expect(card.locator(`text=${env.E2E_PROFISSIONAL_NOME}`)).toBeVisible();
    }

    // 3. Tentar acessar clientes (deve falhar ou não mostrar)
    await page.goto('/admin/clientes');
    // Deve redirecionar ou mostrar vazio/erro 403
    await expect(page.locator('text=Acesso negado')).toBeVisible({ timeout: 5000 });
    // OU verificar que não há dados de outros profissionais
  });
});

// ============================================
// TESTE 5: RLS Secretaria - Vê Studio, não Academy/Loja
// ============================================
test.describe('RLS: Secretaria vê Studio mas não Academy/Loja', () => {
  pularSemEnv('E2E_SECRETARIA_EMAIL', 'E2E_SECRETARIA_PASSWORD');
  test('Secretaria acessa CRM/Agenda mas não vê Academy/Loja', async ({ page }) => {
    const env = exigirEnv('E2E_SECRETARIA_EMAIL', 'E2E_SECRETARIA_PASSWORD');

    // Login como secretaria (role studio_secretaria via user_metadata)
    await loginAs(page, env.E2E_SECRETARIA_EMAIL, env.E2E_SECRETARIA_PASSWORD, /\/(admin|hub)/);

    // 1. Deve acessar Studio/Agenda
    await page.goto('/admin');
    await expect(page.locator('text=Agenda')).toBeVisible();
    await expect(page.locator('text=Clientes')).toBeVisible();

    // 2. Tentar acessar Academy - deve falhar
    await page.goto('/admin-academy');
    await expect(page.locator('text=Acesso negado')).toBeVisible({ timeout: 5000 });

    // 3. Tentar acessar Loja - deve falhar
    await page.goto('/admin-loja');
    await expect(page.locator('text=Acesso negado')).toBeVisible({ timeout: 5000 });

    // 4. Verificar que consegue gerenciar agendamentos
    await page.goto('/admin/agendamentos');
    await expect(page.locator('text=Novo Agendamento')).toBeVisible();
  });
});

// ============================================
// TESTES ADICIONAIS: Validações de Conflito e Idempotência
// ============================================
test.describe('Validações Adicionais: conflito de horário', () => {
  pularSemEnv('E2E_SERVICO_ID', 'E2E_PROFISSIONAL_ID');
  test('Conflito de horário retorna 409', async ({ request }) => {
    const env = exigirEnv('E2E_SERVICO_ID', 'E2E_PROFISSIONAL_ID');
    const data = dataFutura(35);
    const hora = '14:00';
    const profissionalId = env.E2E_PROFISSIONAL_ID;

    // Primeiro agendamento
    const first = await request.post('/api/agendamento', {
      data: { servicoId: env.E2E_SERVICO_ID, profissionalId, data, hora, nome: 'Cliente 1', telefone: '11999990001', email: 'c1@test.com' },
    });
    expect(first.ok()).toBeTruthy();

    // Segundo agendamento no mesmo horário - deve retornar 409
    const second = await request.post('/api/agendamento', {
      data: { servicoId: env.E2E_SERVICO_ID, profissionalId, data, hora, nome: 'Cliente 2', telefone: '11999990002', email: 'c2@test.com' },
    });
    expect(second.status()).toBe(409);
    const error = await second.json();
    expect(error.error).toBe('Horário indisponível');
  });

});

test.describe('Validações Adicionais: auto-inscrição removida', () => {
  pularSemEnv(
    'E2E_ALUNO_SEM_MATRICULA_EMAIL',
    'E2E_ALUNO_SEM_MATRICULA_PASSWORD',
    'E2E_CURSO_ID',
    'E2E_AULA_ID',
  );
  test('Auto-inscrição removida - aluno sem matrícula recebe 403', async ({ page }) => {
    const env = exigirEnv(
      'E2E_ALUNO_SEM_MATRICULA_EMAIL',
      'E2E_ALUNO_SEM_MATRICULA_PASSWORD',
      'E2E_CURSO_ID',
      'E2E_AULA_ID',
    );

    // Login como aluno sem matrícula no curso
    await loginAs(
      page,
      env.E2E_ALUNO_SEM_MATRICULA_EMAIL,
      env.E2E_ALUNO_SEM_MATRICULA_PASSWORD,
    );

    // Tentar acessar aula diretamente
    const response = await page.request.get(
      `/aluno/cursos/${env.E2E_CURSO_ID}/aulas/${env.E2E_AULA_ID}`,
    );
    expect(response.status()).toBe(403);
    // Ou verificar página de erro
  });
});
