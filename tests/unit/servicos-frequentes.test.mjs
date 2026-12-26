/**
 * Acesso rápido de serviços (lib/servicos-frequentes.ts): contagem de
 * frequentes/combos, fallback corte/escova/mechas e busca agrupada.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  contarServicosFrequentes,
  ordenarAcessoRapido,
  agruparServicosPorCategoria,
} from '../../lib/servicos-frequentes.ts';

const SERVICOS = [
  { id: 'unha', nome: 'Manicure', categoria: 'Unhas' },
  { id: 'mechas', nome: 'Mechas', categoria: 'Cabelo' },
  { id: 'barba', nome: 'Barba', categoria: 'Barbearia' },
  { id: 'corte', nome: 'Corte Feminino', categoria: 'Cabelo' },
  { id: 'escova', nome: 'Escova', categoria: 'Cabelo' },
  { id: 'hidra', nome: 'Hidratação', categoria: 'Cabelo' },
];

describe('contarServicosFrequentes', () => {
  test('conta principais, ignora cancelado/no-show e monta combos', () => {
    const { frequentes, combos } = contarServicosFrequentes([
      { service_id: 'corte', sub_services: [{ id: 'escova' }], status: 'COMPLETED' },
      { service_id: 'corte', sub_services: [{ id: 'escova', is_free: false }, { _meta: { allow_overlap: true } }], status: 'CONFIRMED' },
      { service_id: 'corte', sub_services: ['hidra'], status: 'PENDING' },
      { service_id: 'mechas', sub_services: [], status: 'COMPLETED' },
      { service_id: 'barba', sub_services: [], status: 'CANCELLED' },
      { service_id: 'unha', sub_services: [], status: 'NO_SHOW' },
      { service_id: null, sub_services: [], status: 'COMPLETED' },
    ]);
    assert.deepEqual(frequentes, [
      { servico_id: 'corte', total: 3 },
      { servico_id: 'mechas', total: 1 },
    ]);
    assert.deepEqual(combos.corte, [
      { servico_id: 'escova', total: 2 },
      { servico_id: 'hidra', total: 1 },
    ]);
  });
});

describe('ordenarAcessoRapido', () => {
  test('frequentes primeiro, completa com fallback e ordem atual', () => {
    const ordem = ordenarAcessoRapido(SERVICOS, [
      { servico_id: 'hidra', total: 9 },
      { servico_id: 'corte', total: 5 },
    ], 4);
    assert.deepEqual(ordem.map(s => s.id), ['hidra', 'corte', 'escova', 'mechas']);
  });

  test('sem histórico: corte, escova e mechas na frente, nunca vazio', () => {
    const ordem = ordenarAcessoRapido(SERVICOS, [], 8);
    assert.deepEqual(ordem.map(s => s.id), ['corte', 'escova', 'mechas', 'unha', 'barba', 'hidra']);
    assert.deepEqual(ordenarAcessoRapido([], [], 8), []);
  });

  test('frequente fora da lista do profissional é ignorado', () => {
    const ordem = ordenarAcessoRapido(SERVICOS, [{ servico_id: 'fantasma', total: 99 }], 2);
    assert.deepEqual(ordem.map(s => s.id), ['corte', 'escova']);
  });

  test('nomeados pela secretária abrem o acesso rápido, antes dos frequentes, sem duplicar', () => {
    const servicos = [
      { id: 'escova-longa', nome: 'Escova Longa', categoria: 'Cabelo' },
      { id: 'hidra', nome: 'Hidratação', categoria: 'Cabelo' },
      { id: 'raiz', nome: 'Retoque de Raiz', categoria: 'Cabelo' },
      { id: 'corte-fem-longo', nome: 'Corte Feminino Longo', categoria: 'Cabelo' },
      { id: 'corte-masc', nome: 'Corte Masculino', categoria: 'Barbearia' },
      { id: 'mechas', nome: 'Mechas', categoria: 'Cabelo' },
    ];
    const ordem = ordenarAcessoRapido(servicos, [
      { servico_id: 'hidra', total: 50 },
      { servico_id: 'raiz', total: 40 },
    ], 8);
    assert.deepEqual(ordem.map(s => s.id), [
      'corte-masc', 'corte-fem-longo', 'raiz', 'escova-longa', 'hidra', 'mechas',
    ]);
  });

  test('nomeado que não existe na lista não é inventado; variações de nome casam', () => {
    const servicos = [
      { id: 'corte-masc', nome: 'CORTE MASC.', categoria: 'Barbearia' },
      { id: 'corte-fem-longo', nome: 'Corte Fem. Longa', categoria: 'Cabelo' },
      { id: 'raizes', nome: 'Raízes', categoria: 'Cabelo' },
      { id: 'unha', nome: 'Manicure', categoria: 'Unhas' },
    ];
    // Sem escova longa na lista: ela não aparece, o resto completa normal.
    const ordem = ordenarAcessoRapido(servicos, [], 8);
    assert.deepEqual(ordem.map(s => s.id), ['corte-masc', 'corte-fem-longo', 'raizes', 'unha']);
  });

  test('parecido não casa: corte feminino curto e escova curta ficam no fluxo normal', () => {
    const servicos = [
      { id: 'escova-curta', nome: 'Escova Curta', categoria: 'Cabelo' },
      { id: 'corte-fem-curto', nome: 'Corte Feminino Curto', categoria: 'Cabelo' },
      { id: 'hidra', nome: 'Hidratação', categoria: 'Cabelo' },
    ];
    const ordem = ordenarAcessoRapido(servicos, [{ servico_id: 'hidra', total: 9 }], 8);
    assert.deepEqual(ordem.map(s => s.id), ['hidra', 'corte-fem-curto', 'escova-curta']);
  });

  test('entre candidatos do mesmo nomeado, o nome mais curto vence o combo; limite é respeitado', () => {
    const servicos = [
      { id: 'combo', nome: 'Corte Masculino + Barba', categoria: 'Barbearia' },
      { id: 'corte-masc', nome: 'Corte Masculino', categoria: 'Barbearia' },
      { id: 'raiz', nome: 'Raiz', categoria: 'Cabelo' },
      { id: 'escova-longa', nome: 'Escova Longa', categoria: 'Cabelo' },
    ];
    assert.deepEqual(ordenarAcessoRapido(servicos, [], 2).map(s => s.id), ['corte-masc', 'raiz']);
    assert.deepEqual(
      ordenarAcessoRapido(servicos, [], 8).map(s => s.id),
      ['corte-masc', 'raiz', 'escova-longa', 'combo'],
    );
  });
});

describe('agruparServicosPorCategoria', () => {
  test('busca sem acento/caixa e agrupa por categoria', () => {
    const grupos = agruparServicosPorCategoria(SERVICOS, 'HIDRATACAO');
    assert.deepEqual(grupos.map(g => [g.categoria, g.servicos.map(s => s.id)]), [['Cabelo', ['hidra']]]);
  });

  test('sem busca lista tudo agrupado; busca sem match devolve vazio', () => {
    const grupos = agruparServicosPorCategoria(SERVICOS, '');
    assert.deepEqual(grupos.map(g => g.categoria), ['Unhas', 'Cabelo', 'Barbearia']);
    assert.deepEqual(agruparServicosPorCategoria(SERVICOS, 'xyz'), []);
  });
});
