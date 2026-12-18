/**
 * Token assinado de cancelamento público (lib/cancel-token.ts):
 * assina, valida, expira, e token adulterado/outro agendamento falha.
 * Sem CANCEL_TOKEN_SECRET é fail-closed (null / sem_segredo).
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';

import {
  buildCancelamentoClienteUrl,
  cancelTokenConfigurado,
  createCancelToken,
  instanteAgendamento,
  verifyCancelToken,
} from '../../lib/cancel-token.ts';

const SEGREDO_TESTE = 'segredo-de-teste-unitario-com-mais-de-32-caracteres';
const AGENDAMENTO = 'agendamento-de-teste-1';
const AGORA = new Date('2026-12-18T12:00:00Z');
const ATENDIMENTO = new Date('2026-12-20T13:00:00Z'); // 20/12 10:00 BRT

let segredoOriginal;
let siteUrlOriginal;

beforeEach(() => {
  segredoOriginal = process.env.CANCEL_TOKEN_SECRET;
  siteUrlOriginal = process.env.NEXT_PUBLIC_SITE_URL;
  process.env.CANCEL_TOKEN_SECRET = SEGREDO_TESTE;
});

afterEach(() => {
  if (segredoOriginal === undefined) delete process.env.CANCEL_TOKEN_SECRET;
  else process.env.CANCEL_TOKEN_SECRET = segredoOriginal;
  if (siteUrlOriginal === undefined) delete process.env.NEXT_PUBLIC_SITE_URL;
  else process.env.NEXT_PUBLIC_SITE_URL = siteUrlOriginal;
});

describe('createCancelToken / verifyCancelToken', () => {
  test('token recém-assinado valida para o próprio agendamento', () => {
    const token = createCancelToken(AGENDAMENTO, ATENDIMENTO, AGORA);
    assert.equal(typeof token, 'string');
    assert.deepEqual(verifyCancelToken(token, AGENDAMENTO, AGORA), { ok: true });
  });

  test('token de outro agendamento não cancela este', () => {
    const token = createCancelToken('outro-agendamento', ATENDIMENTO, AGORA);
    assert.deepEqual(verifyCancelToken(token, AGENDAMENTO, AGORA), {
      ok: false,
      motivo: 'agendamento',
    });
  });

  test('assinatura adulterada falha', () => {
    const token = createCancelToken(AGENDAMENTO, ATENDIMENTO, AGORA);
    const [payload, assinatura] = token.split('.');
    const assinaturaFalsa = (assinatura[0] === 'A' ? 'B' : 'A') + assinatura.slice(1);
    assert.deepEqual(verifyCancelToken(`${payload}.${assinaturaFalsa}`, AGENDAMENTO, AGORA), {
      ok: false,
      motivo: 'assinatura',
    });
  });

  test('payload adulterado (trocar o id mantendo a assinatura) falha', () => {
    const token = createCancelToken(AGENDAMENTO, ATENDIMENTO, AGORA);
    const assinatura = token.split('.')[1];
    const payloadFalso = Buffer.from(
      JSON.stringify({ agendamentoId: 'vitima', exp: 9999999999 }),
      'utf8',
    ).toString('base64url');
    assert.deepEqual(verifyCancelToken(`${payloadFalso}.${assinatura}`, 'vitima', AGORA), {
      ok: false,
      motivo: 'assinatura',
    });
  });

  test('formato inválido falha sem lançar', () => {
    for (const lixo of ['', 'sem-ponto', 'a.b.c', '.', null, undefined, 42]) {
      assert.equal(verifyCancelToken(lixo, AGENDAMENTO, AGORA).ok, false);
    }
  });

  test('expira no horário do atendimento', () => {
    const token = createCancelToken(AGENDAMENTO, ATENDIMENTO, AGORA);
    const depois = new Date(ATENDIMENTO.getTime() + 1000);
    assert.deepEqual(verifyCancelToken(token, AGENDAMENTO, depois), {
      ok: false,
      motivo: 'expirado',
    });
  });

  test('teto de 30 dias mesmo para atendimento distante', () => {
    const distante = new Date(AGORA.getTime() + 90 * 24 * 60 * 60 * 1000);
    const token = createCancelToken(AGENDAMENTO, distante, AGORA);
    const em29Dias = new Date(AGORA.getTime() + 29 * 24 * 60 * 60 * 1000);
    const em31Dias = new Date(AGORA.getTime() + 31 * 24 * 60 * 60 * 1000);
    assert.equal(verifyCancelToken(token, AGENDAMENTO, em29Dias).ok, true);
    assert.deepEqual(verifyCancelToken(token, AGENDAMENTO, em31Dias), {
      ok: false,
      motivo: 'expirado',
    });
  });
});

describe('fail-closed sem segredo', () => {
  test('sem CANCEL_TOKEN_SECRET: não gera, não valida, não está configurado', () => {
    delete process.env.CANCEL_TOKEN_SECRET;
    assert.equal(cancelTokenConfigurado(), false);
    assert.equal(createCancelToken(AGENDAMENTO, ATENDIMENTO, AGORA), null);
    assert.deepEqual(verifyCancelToken('qualquer.coisa', AGENDAMENTO, AGORA), {
      ok: false,
      motivo: 'sem_segredo',
    });
    assert.equal(buildCancelamentoClienteUrl(AGENDAMENTO, '2026-12-20', '10:00'), null);
  });

  test('segredo curto demais também é fail-closed', () => {
    process.env.CANCEL_TOKEN_SECRET = 'curto';
    assert.equal(cancelTokenConfigurado(), false);
    assert.equal(createCancelToken(AGENDAMENTO, ATENDIMENTO, AGORA), null);
  });
});

describe('instanteAgendamento e URL do cliente', () => {
  test('data + hora são interpretadas em America/Sao_Paulo', () => {
    assert.equal(
      instanteAgendamento('2026-12-20', '10:00').toISOString(),
      '2026-12-20T13:00:00.000Z',
    );
    assert.equal(instanteAgendamento('20/12/2026', '10:00'), null);
    assert.equal(instanteAgendamento('2026-12-20', 'dez'), null);
  });

  test('URL carrega id e token que valida', () => {
    process.env.NEXT_PUBLIC_SITE_URL = 'https://exemplo.test';
    const url = new URL(buildCancelamentoClienteUrl(AGENDAMENTO, '2099-12-20', '10:00'));
    assert.equal(url.origin, 'https://exemplo.test');
    assert.equal(url.pathname, '/cancelar-agendamento');
    assert.equal(url.searchParams.get('id'), AGENDAMENTO);
    assert.equal(verifyCancelToken(url.searchParams.get('token'), AGENDAMENTO).ok, true);
  });
});
