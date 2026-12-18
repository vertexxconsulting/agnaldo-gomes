/**
 * Grade de 15 min + regras puras da agenda (lib/agenda-grade.ts e
 * lib/agenda-regras.ts). Import direto do .ts via strip-types do Node 22+.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { GRADE_AGENDA_MINUTOS } from '../../lib/agenda-grade.ts';
import {
  calcularHoraFim,
  conflitosDeHorario,
  ehSolicitacaoPublica,
  horaParaMinutos,
  minutosParaHora,
  ocupaHorario,
  sobrepoe,
  statusParaDb,
  transicaoValida,
  validarHorarioPublico,
} from '../../lib/agenda-regras.ts';

describe('grade da agenda (15 em 15 para todos)', () => {
  test('a grade é de 15 minutos', () => {
    assert.equal(GRADE_AGENDA_MINUTOS, 15);
  });

  test('gera os slots de um dia 09:00–19:00 de 15 em 15', () => {
    const inicio = horaParaMinutos('09:00');
    const fim = horaParaMinutos('19:00');
    const slots = [];
    for (let m = inicio; m < fim; m += GRADE_AGENDA_MINUTOS) slots.push(minutosParaHora(m));

    assert.equal(slots.length, 40); // 10h × 4 slots/hora
    assert.equal(slots[0], '09:00');
    assert.equal(slots[1], '09:15');
    assert.equal(slots.at(-1), '18:45');
    for (const slot of slots) {
      assert.equal(horaParaMinutos(slot) % 15, 0, `${slot} fora da grade de 15`);
    }
  });

  test('horário exato fora da grade continua livre (encaixe 10:10)', () => {
    // A grade é referência visual; o início exato não é arredondado.
    const fim = calcularHoraFim({ horaInicio: '10:10', duracaoServicoMin: 50 });
    assert.deepEqual(fim, { horaFim: '11:00', duracaoMin: 50, viraMeiaNoite: false });
  });
});

describe('calcularHoraFim', () => {
  test('duração explícita da gestão vence a do serviço', () => {
    const fim = calcularHoraFim({
      horaInicio: '10:00',
      duracaoServicoMin: 60,
      duracaoInformadaMin: 90,
    });
    assert.equal(fim.horaFim, '11:30');
    assert.equal(fim.duracaoMin, 90);
  });

  test('virada de meia-noite limita em 23:59 e sinaliza', () => {
    const fim = calcularHoraFim({ horaInicio: '23:30', duracaoServicoMin: 60 });
    assert.equal(fim.horaFim, '23:59');
    assert.equal(fim.viraMeiaNoite, true);
    assert.equal(fim.duracaoMin, 60); // duração real preservada
  });

  test('hora inválida retorna null', () => {
    assert.equal(calcularHoraFim({ horaInicio: '25:00', duracaoServicoMin: 60 }), null);
    assert.equal(horaParaMinutos('10:60'), null);
    assert.equal(horaParaMinutos(''), null);
  });
});

describe('sobreposição e ocupação', () => {
  test('encaixe sobreposto é detectado; encostado não é conflito', () => {
    assert.equal(sobrepoe('10:10', '10:40', '10:30', '11:00'), true);
    assert.equal(sobrepoe('10:00', '10:30', '10:30', '11:00'), false);
    assert.equal(sobrepoe('10:00', '10:30', '11:00', '11:30'), false);
  });

  test('só PENDING/CONFIRMED/IN_PROGRESS ocupam; solicitação sem horário não ocupa', () => {
    assert.equal(ocupaHorario({ status: 'PENDING' }), true);
    assert.equal(ocupaHorario({ status: 'CONFIRMED' }), true);
    assert.equal(ocupaHorario({ status: 'IN_PROGRESS' }), true);
    assert.equal(ocupaHorario({ status: 'REQUESTED' }), false);
    assert.equal(ocupaHorario({ status: 'CANCELLED' }), false);
    assert.equal(ocupaHorario({ status: 'COMPLETED' }), false);
    assert.equal(ocupaHorario({ status: 'NO_SHOW' }), false);
    // Legado pré-migration: PENDING com _meta de solicitação também não ocupa
    // (formato real gravado em app/api/agendamento/route.ts).
    assert.equal(
      ocupaHorario({
        status: 'PENDING',
        sub_services: [{ _meta: true, solicitacao_sem_horario: true, origem: 'publico' }],
      }),
      false,
    );
  });

  test('conflito só com o mesmo profissional, mesma data e horário sobreposto', () => {
    const existentes = [
      { id: 'a1', date: '2026-12-22', start_time: '10:00', end_time: '11:00', status: 'CONFIRMED', professional_id: 'p1' },
      { id: 'a2', date: '2026-12-22', start_time: '10:00', end_time: '11:00', status: 'CANCELLED', professional_id: 'p1' },
      { id: 'a3', date: '2026-12-22', start_time: '10:00', end_time: '11:00', status: 'CONFIRMED', professional_id: 'p2' },
    ];
    const conflitos = conflitosDeHorario(
      { data: '2026-12-22', horaInicio: '10:30', horaFim: '11:30', profissionaisIds: ['p1'] },
      existentes,
    );
    assert.deepEqual(conflitos.map((c) => c.id), ['a1']);
    // Reagendar o próprio agendamento não conflita consigo mesmo.
    assert.equal(
      conflitosDeHorario(
        { data: '2026-12-22', horaInicio: '10:30', horaFim: '11:30', profissionaisIds: ['p1'], ignorarId: 'a1' },
        existentes,
      ).length,
      0,
    );
  });
});

describe('transições de status', () => {
  test('CANCELLED e COMPLETED são terminais', () => {
    assert.equal(transicaoValida('COMPLETED', 'CONFIRMED'), false);
    assert.equal(transicaoValida('CANCELLED', 'PENDING'), false);
  });

  test('NO_SHOW pode voltar (cliente chegou atrasado); mesmo status é no-op', () => {
    assert.equal(transicaoValida('NO_SHOW', 'CONFIRMED'), true);
    assert.equal(transicaoValida('CONFIRMED', 'CONFIRMED'), true);
    assert.equal(transicaoValida('REQUESTED', 'CONFIRMED'), true);
    assert.equal(transicaoValida('REQUESTED', 'COMPLETED'), false);
  });

  test('statusParaDb normaliza pt/en e rejeita desconhecido', () => {
    assert.equal(statusParaDb('confirmado'), 'CONFIRMED');
    assert.equal(statusParaDb('em_atendimento'), 'IN_PROGRESS');
    assert.equal(statusParaDb('cancelado'), 'CANCELLED');
    assert.equal(statusParaDb('qualquer-coisa'), null);
  });
});

describe('validação pública de horário', () => {
  // Terça 22/12/2026, 08:00 BRT = 11:00 UTC. Salão abre ter–sex 09–19.
  const agora = new Date('2026-12-22T11:00:00Z');

  test('dentro da jornada passa; fora e passado são recusados', () => {
    assert.equal(validarHorarioPublico({ data: '2026-12-22', horaInicio: '10:00', agora }), null);
    assert.equal(validarHorarioPublico({ data: '2026-12-22', horaInicio: '08:30', agora }), 'fora_da_jornada');
    assert.equal(validarHorarioPublico({ data: '2026-12-22', horaInicio: '19:00', agora }), 'fora_da_jornada');
    assert.equal(validarHorarioPublico({ data: '2026-12-21', horaInicio: '10:00', agora }), 'no_passado');
  });

  test('domingo/segunda são dia fechado no padrão do salão', () => {
    // 27/12/2026 é domingo; 28/12 é segunda (ambos depois do "agora" do teste).
    assert.equal(validarHorarioPublico({ data: '2026-12-27', horaInicio: '10:00', agora }), 'dia_fechado');
    assert.equal(validarHorarioPublico({ data: '2026-12-28', horaInicio: '10:00', agora }), 'dia_fechado');
  });

  test('solicitação pública sem horário: sem data/hora ou o fictício 00:00', () => {
    assert.equal(ehSolicitacaoPublica(null, null), true);
    assert.equal(ehSolicitacaoPublica('2026-12-22', '00:00'), true);
    assert.equal(ehSolicitacaoPublica('2026-12-22', '10:00'), false);
  });
});
