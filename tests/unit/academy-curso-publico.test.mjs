import { test } from 'node:test';
import assert from 'node:assert/strict';
import { limparMarkdown, montarLinkHotmart, normalizarWhatsapp } from '../../lib/academy-curso-publico.ts';

test('limparMarkdown tira marcação e mantém texto', () => {
  assert.equal(limparMarkdown('## Título\n**Corte** e *escova*'), 'Título\nCorte e escova');
  assert.equal(limparMarkdown(null), '');
});

test('montarLinkHotmart adiciona sck do curso', () => {
  assert.equal(montarLinkHotmart('https://pay.hotmart.com/ABC', 'id-1'), 'https://pay.hotmart.com/ABC?sck=id-1');
  assert.equal(montarLinkHotmart('https://pay.hotmart.com/ABC?off=x', 'id-1'), 'https://pay.hotmart.com/ABC?off=x&sck=id-1');
  assert.equal(montarLinkHotmart('https://pay.hotmart.com/ABC?sck=outro', 'id-1'), 'https://pay.hotmart.com/ABC?sck=outro');
  assert.equal(montarLinkHotmart('', 'id-1'), null);
  assert.equal(montarLinkHotmart(null, 'id-1'), null);
});

test('normalizarWhatsapp aceita número real e rejeita placeholder', () => {
  assert.equal(normalizarWhatsapp('(42) 99129-5941'), '5542991295941');
  assert.equal(normalizarWhatsapp('5542998271222'), '5542998271222');
  assert.equal(normalizarWhatsapp('42 99999-9999'), null);
  assert.equal(normalizarWhatsapp(''), null);
  assert.equal(normalizarWhatsapp(null), null);
  assert.equal(normalizarWhatsapp('123'), null);
});
