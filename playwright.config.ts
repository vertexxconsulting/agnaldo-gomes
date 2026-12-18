import { defineConfig, devices } from '@playwright/test';

/**
 * E2E (Playwright). O gerenciador do projeto é o npm (package-lock.json);
 * nada de pnpm aqui.
 *
 * - Sem E2E_BASE_URL: sobe `npm run dev` local e testa contra ele.
 * - Com E2E_BASE_URL: testa o ambiente apontado (ex.: preview), sem subir
 *   servidor. Nunca aponte para produção: os fluxos criam dados e disparam
 *   webhooks. Sem as envs E2E_* de cada cenário, os testes são pulados
 *   (ver tests/critical-flows.spec.ts).
 * - testMatch só *.spec.ts: os unitários em tests/unit/*.test.mjs são do
 *   node:test e NÃO devem ser coletados pelo Playwright.
 */
const baseURL = process.env.E2E_BASE_URL || 'http://localhost:3000';

export default defineConfig({
  testDir: './tests',
  testMatch: '**/*.spec.ts',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: 'html',
  use: {
    baseURL,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: process.env.E2E_BASE_URL
    ? undefined
    : {
        command: 'npm run dev',
        url: 'http://localhost:3000',
        reuseExistingServer: !process.env.CI,
        timeout: 120000,
      },
});
