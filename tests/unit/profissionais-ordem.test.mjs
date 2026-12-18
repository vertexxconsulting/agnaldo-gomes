/**
 * Ordem de exibição dos profissionais (lib/profissionais-ordem.ts):
 * Agnaldo → Edinaldo → Érica → Walyson → Naty → Isa → Elen → Gaby → Débora,
 * e quem não está na lista (ex.: Maria) vai para o fim, em ordem alfabética.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { ordenarProfissionais } from '../../lib/profissionais-ordem.ts';

const nomes = (lista) => ordenarProfissionais(lista.map((nome) => ({ nome }))).map((p) => p.nome);

describe('ordenarProfissionais', () => {
  test('ordem da agenda, com Maria (fora da lista) no fim', () => {
    const embaralhados = [
      'Maria',
      'Débora',
      'Gaby',
      'Elen',
      'Isa',
      'Naty',
      'Walyson',
      'Érica',
      'Edinaldo',
      'Agnaldo Gomes',
    ];
    assert.deepEqual(nomes(embaralhados), [
      'Agnaldo Gomes',
      'Edinaldo',
      'Érica',
      'Walyson',
      'Naty',
      'Isa',
      'Elen',
      'Gaby',
      'Débora',
      'Maria',
    ]);
  });

  test('Isa e Débora têm posição reservada mesmo recém-cadastradas', () => {
    // Isa entra depois da Naty e antes da Elen; Débora é a última da lista,
    // antes de qualquer nome fora dela.
    assert.deepEqual(nomes(['Elen', 'Isa', 'Naty']), ['Naty', 'Isa', 'Elen']);
    assert.deepEqual(nomes(['Maria', 'Débora', 'Gaby']), ['Gaby', 'Débora', 'Maria']);
  });

  test('apelidos e acentos caem na mesma posição', () => {
    assert.deepEqual(nomes(['Elen', 'Isabela', 'Natalia']), ['Natalia', 'Isabela', 'Elen']);
    assert.deepEqual(nomes(['Maria', 'Debora', 'Gabriela']), ['Gabriela', 'Debora', 'Maria']);
    assert.deepEqual(nomes(['Nathalia', 'Walison', 'Erica']), ['Erica', 'Walison', 'Nathalia']);
  });

  test('fora da lista: fim, em ordem alfabética, sem quebrar com nome vazio', () => {
    assert.deepEqual(nomes(['Zeca', 'Maria', 'Ana', 'Agnaldo']), ['Agnaldo', 'Ana', 'Maria', 'Zeca']);
    const comVazios = ordenarProfissionais([{ nome: null }, { nome: 'Agnaldo' }, {}]);
    assert.equal(comVazios[0].nome, 'Agnaldo');
    assert.equal(comVazios.length, 3);
  });

  test('não muta o array original', () => {
    const original = [{ nome: 'Maria' }, { nome: 'Agnaldo' }];
    ordenarProfissionais(original);
    assert.deepEqual(original.map((p) => p.nome), ['Maria', 'Agnaldo']);
  });
});
