/**
 * Detecção de auxiliar (lib/profissional-auxiliar.ts): quem não tem
 * cadeira própria fica fora da vitrine pública do agendamento.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { ehProfissionalAuxiliar } from '../../lib/profissional-auxiliar.ts';

describe('ehProfissionalAuxiliar', () => {
  test('categoria de auxiliar é auxiliar', () => {
    assert.equal(ehProfissionalAuxiliar({ categoria: 'Auxiliar / Cabeleireira' }), true);
    assert.equal(ehProfissionalAuxiliar({ categoria: 'Auxiliar (Cabelo)' }), true);
  });

  test('categoria de cadeira própria não é auxiliar', () => {
    assert.equal(ehProfissionalAuxiliar({ categoria: 'Cabeleireira / Colorista' }), false);
    assert.equal(ehProfissionalAuxiliar({ categoria: 'Manicure / Pedicure' }), false);
    assert.equal(ehProfissionalAuxiliar({ categoria: 'Unhas' }), false);
  });

  test('categoria explícita vence flag legada', () => {
    assert.equal(ehProfissionalAuxiliar({
      categoria: 'Unhas',
      specialties: ['Auxiliar'],
      weekly_schedule: { _meta: { is_auxiliar: true } },
    }), false);
  });

  test('sem categoria, flag/cargo/especialidade decidem', () => {
    assert.equal(ehProfissionalAuxiliar({ weekly_schedule: { _meta: { is_auxiliar: true } } }), true);
    assert.equal(ehProfissionalAuxiliar({ role_title: 'Auxiliar (Cabelo)' }), true);
    assert.equal(ehProfissionalAuxiliar({ specialties: ['Escova', 'Auxiliar'] }), true);
    assert.equal(ehProfissionalAuxiliar({ categoria: 'Cabelo', specialties: ['Cortes'] }), false);
    assert.equal(ehProfissionalAuxiliar({}), false);
    assert.equal(ehProfissionalAuxiliar(null), false);
  });
});
