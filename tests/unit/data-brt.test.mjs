/**
 * Datas em America/Sao_Paulo (lib/data-brt.ts).
 * O bug que isto trava: `toISOString()` é UTC, então depois das 21h BRT o
 * "hoje" virava amanhã 3h antes da meia-noite local.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  dataBRTde,
  fimDoDiaBRT,
  formatarDataBR,
  formatarMoedaBRL,
  hojeBRT,
  inicioDoDiaBRT,
  mesBRT,
  mesBRTde,
  partesBRT,
  periodoMesBRT,
  somarDias,
} from '../../lib/data-brt.ts';

describe('hojeBRT não vira o dia às 21h', () => {
  test('21:30 BRT (00:30 UTC do dia seguinte) ainda é o dia BRT', () => {
    const instante = new Date('2026-12-18T00:30:00Z'); // 17/12 21:30 em São Paulo
    assert.equal(instante.toISOString().slice(0, 10), '2026-12-18'); // o bug antigo
    assert.equal(hojeBRT(instante), '2026-12-17');
    assert.equal(partesBRT(instante).horaHHMM, '21:30');
  });

  test('23:59 BRT ainda é hoje; 00:00 BRT vira', () => {
    assert.equal(hojeBRT(new Date('2026-12-18T02:59:00Z')), '2026-12-17');
    assert.equal(hojeBRT(new Date('2026-12-18T03:00:00Z')), '2026-12-18');
  });

  test('virada de mês/ano espera a meia-noite BRT', () => {
    const instante = new Date('2027-01-01T02:00:00Z'); // 31/12/2026 23:00 BRT
    assert.equal(hojeBRT(instante), '2026-12-31');
    assert.equal(mesBRT(instante), '2026-12');
    assert.equal(mesBRT(new Date('2027-01-01T03:00:00Z')), '2027-01');
  });
});

describe('dataBRTde / mesBRTde', () => {
  test('timestamp pertence ao dia BRT, não ao dia UTC', () => {
    assert.equal(dataBRTde('2026-12-18T01:00:00Z'), '2026-12-17');
    assert.equal(mesBRTde('2027-01-01T01:00:00Z'), '2026-12');
  });

  test('data de calendário passa intacta; inválido vira vazio', () => {
    assert.equal(dataBRTde('2026-12-17'), '2026-12-17');
    assert.equal(dataBRTde('não é data'), '');
    assert.equal(dataBRTde(null), '');
    assert.equal(dataBRTde(undefined), '');
  });
});

describe('aritmética de calendário', () => {
  test('somarDias cruza mês, ano e fevereiro bissexto', () => {
    assert.equal(somarDias('2026-12-31', 1), '2027-01-01');
    assert.equal(somarDias('2026-01-01', -1), '2025-12-31');
    assert.equal(somarDias('2024-02-28', 1), '2024-02-29');
    assert.equal(somarDias('2026-02-28', 1), '2026-03-01');
  });

  test('periodoMesBRT(-1) é o mês anterior fechado (relatório do dia 1)', () => {
    const periodo = periodoMesBRT(-1, new Date('2026-12-18T12:00:00Z'));
    assert.deepEqual(
      { inicio: periodo.inicio, fim: periodo.fim },
      { inicio: '2026-11-01', fim: '2026-11-30' },
    );
  });

  test('início/fim do dia BRT para filtros timestamptz', () => {
    assert.equal(inicioDoDiaBRT('2026-12-18').toISOString(), '2026-12-18T03:00:00.000Z');
    assert.equal(fimDoDiaBRT('2026-12-18').toISOString(), '2026-12-19T02:59:59.999Z');
  });
});

describe('formatação', () => {
  test('data e moeda em pt-BR', () => {
    assert.equal(formatarDataBR('2026-12-17'), '17/12/2026');
    assert.equal(formatarDataBR(null), '');
    assert.equal(formatarMoedaBRL(1234.5), 'R$ 1.234,50');
    assert.equal(formatarMoedaBRL(0), 'R$ 0,00');
  });
});
