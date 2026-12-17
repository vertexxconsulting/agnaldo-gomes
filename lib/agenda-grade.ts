/**
 * Grade única de horários da agenda do Studio: blocos de 15 em 15 minutos
 * para TODOS os profissionais (antes: Agnaldo de 20 em 20, demais de 30 em 30).
 *
 * Vale para a grade visual da agenda, para a lista de horários do modal de
 * agendamento e para o agendamento público — os três leem daqui para nunca
 * divergirem.
 *
 * A grade é só a referência dos blocos: o horário exato de início continua
 * livre (campo "Horário exato de início (fora da grade)" no modal, ex.: 10:10)
 * e o encaixe/sobreposição continua permitido (allow_overlap), sem depender
 * deste intervalo.
 */
export const GRADE_AGENDA_MINUTOS = 15;
