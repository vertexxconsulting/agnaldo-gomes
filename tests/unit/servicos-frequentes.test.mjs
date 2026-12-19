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
