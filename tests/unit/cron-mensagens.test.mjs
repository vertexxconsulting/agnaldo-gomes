/**
 * Regras puras dos crons de mensagens (lib/cron-mensagens.ts):
 * cooldown de reativação, janela de envio, teto de marketing e opt-out.
 *
 * Este módulo importa `@/lib/supabase/server` (alias) e puxa Supabase/Next
 * transitivamente, então o import é dinâmico, depois de registrar o loader
 * de testes (tests/unit/loader.mjs), que resolve o alias e troca
 * Supabase/Next por stubs que lançam se chamados — regra pura não fala
 * com banco.
 */
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { before, describe, test } from 'node:test';

register('./loader.mjs', import.meta.url);

let regras;
before(async () => {
  regras = await import('../../lib/cron-mensagens.ts');
});

describe('cooldown de reativação (mínimo de 30 dias)', () => {
  test('dentro dos 30 dias o cooldown está ativo', () => {
    // Última reativação há 28 dias.
    assert.equal(regras.cooldownAtivo('2026-11-20', '2026-12-18', 30), true);
    // Ontem.
    assert.equal(regras.cooldownAtivo('2026-12-17', '2026-12-18', 30), true);
    // Hoje mesmo.
    assert.equal(regras.cooldownAtivo('2026-12-18', '2026-12-18', 30), true);
  });

  test('com 30 dias completos libera; sem histórico não bloqueia', () => {
    assert.equal(regras.cooldownAtivo('2026-11-18', '2026-12-18', 30), false); // exatos 30
    assert.equal(regras.cooldownAtivo('2026-10-01', '2026-12-18', 30), false);
    assert.equal(regras.cooldownAtivo(null, '2026-12-18', 30), false);
    assert.equal(regras.cooldownAtivo(undefined, '2026-12-18', 30), false);
  });

  test('aceita timestamp ISO na última data e respeita o parâmetro de dias', () => {
    assert.equal(regras.cooldownAtivo('2026-12-10T15:00:00Z', '2026-12-18', 30), true);
    assert.equal(regras.cooldownAtivo('2026-12-10', '2026-12-18', 7), false); // 8 dias > 7
  });
});

describe('janela de envio (nada de madrugada)', () => {
  test('padrão 08:00 inclusivo até 20:00 exclusivo, BRT', () => {
    assert.equal(regras.dentroJanelaEnvio('07:59'), false);
    assert.equal(regras.dentroJanelaEnvio('08:00'), true);
    assert.equal(regras.dentroJanelaEnvio('19:59'), true);
    assert.equal(regras.dentroJanelaEnvio('20:00'), false);
    assert.equal(regras.dentroJanelaEnvio('03:00'), false);
    assert.equal(regras.dentroJanelaEnvio('hora-errada'), false);
  });
});

describe('teto de marketing e configuração', () => {
  test('teto padrão é 4 mensagens no período', () => {
    assert.equal(regras.tetoAtingido(3), false);
    assert.equal(regras.tetoAtingido(4), true);
    assert.equal(regras.tetoAtingido(9), true);
  });

  test('config inválida cai no padrão seguro', () => {
    assert.deepEqual(regras.normalizarConfigFase6(null), regras.CONFIG_FASE6_PADRAO);
    assert.deepEqual(regras.normalizarConfigFase6('lixo'), regras.CONFIG_FASE6_PADRAO);
    // Janela invertida voltaria a liberar madrugada: volta ao padrão.
    const invertida = regras.normalizarConfigFase6({ janela_inicio: '20:00', janela_fim: '08:00' });
    assert.equal(invertida.janelaInicio, '08:00');
    assert.equal(invertida.janelaFim, '20:00');
    // Valores fora da faixa caem no padrão; válidos são respeitados.
    const cfg = regras.normalizarConfigFase6({
      reativacao_cooldown_dias: 45,
      teto_marketing_qtd: 0,
    });
    assert.equal(cfg.reativacaoCooldownDias, 45);
    assert.equal(cfg.tetoMarketingQtd, regras.CONFIG_FASE6_PADRAO.tetoMarketingQtd);
  });
});

describe('opt-out / opt-in', () => {
  test('só a mensagem inteira conta', () => {
    assert.equal(regras.detectarOptOut('PARAR'), 'opt_out');
    assert.equal(regras.detectarOptOut(' parar. '), 'opt_out');
    assert.equal(regras.detectarOptOut('não quero receber'), 'opt_out');
    assert.equal(regras.detectarOptOut('quero parar de remarcar, pode ser amanhã?'), null);
    assert.equal(regras.detectarOptOut('vou sair mais cedo hoje'), null);
    assert.equal(regras.detectarOptOut('voltar'), 'opt_in');
    assert.equal(regras.detectarOptOut(''), null);
    assert.equal(regras.detectarOptOut(null), null);
  });

  test('rodapé de saída entra uma vez só', () => {
    const comRodape = regras.comRodapeOptOut('Promoção da semana!');
    assert.match(comRodape, /PARAR/);
    assert.equal(regras.comRodapeOptOut(comRodape), comRodape);
  });
});

describe('aniversário', () => {
  test('quem nasceu em 29/02 recebe em 28/02 em ano não bissexto', () => {
    assert.equal(regras.ehAniversarioHoje('2000-02-29', '2026-02-28'), true); // 2026 não bissexto
    assert.equal(regras.ehAniversarioHoje('2000-02-29', '2028-02-28'), false); // 2028 bissexto: espera 29
    assert.equal(regras.ehAniversarioHoje('2000-02-29', '2028-02-29'), true);
    assert.equal(regras.ehAniversarioHoje('1990-12-18', '2026-12-18'), true);
    assert.equal(regras.ehAniversarioHoje('1990-12-18', '2026-12-19'), false);
    assert.equal(regras.ehAniversarioHoje(null, '2026-12-18'), false);
  });
});
