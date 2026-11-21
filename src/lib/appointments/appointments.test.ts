import { describe, expect, it } from 'vitest'
import { parseBrasiliaDateTime, formatBrasilia, addToCalendarLink } from './schedule'
import { eveReminderAt } from './reminders'
import { parseGeneration } from '@/lib/ai/generate'

describe('agendamentos', () => {
  it('converte horário de Brasília', () => {
    const d = parseBrasiliaDateTime('2026-11-23 14:00')!
    expect(d.toISOString()).toBe('2026-11-23T17:00:00.000Z')
    expect(formatBrasilia(d)).toBe('segunda, 23/11, às 14h')
    expect(formatBrasilia(parseBrasiliaDateTime('2026-11-24 9:30')!)).toBe('terça, 24/11, às 9h30')
    expect(parseBrasiliaDateTime('amanhã')).toBeNull()
  })
  it('lembrete da véspera às 18h', () => {
    expect(eveReminderAt(new Date('2026-11-23T17:00:00Z')).toISOString()).toBe('2026-11-22T21:00:00.000Z')
  })
  it('link de agenda', () => {
    const s = parseBrasiliaDateTime('2026-11-23 14:00')!
    const link = addToCalendarLink({ title: 'Diagnóstico', start: s, end: new Date(s.getTime() + 1800000), details: 'x' })
    expect(link).toContain('dates=20261123T170000Z%2F20261123T173000Z')
  })
  it('IA: marca de agendamento é lida e removida do texto', () => {
    const r = parseGeneration('Fechado, segunda (23/11) às 14h!\n[[AGENDAR 2026-11-23 14:00]]')
    expect(r.booking).toBe('2026-11-23 14:00')
    expect(r.text).toBe('Fechado, segunda (23/11) às 14h!')
    expect(parseGeneration('Oi!').booking).toBeNull()
  })
})

describe('cancelamento pela IA', () => {
  it('lê e remove a marca de cancelamento', () => {
    const r = parseGeneration('Pronto, cancelei! Quer marcar outro dia?\n[[CANCELAR_AGENDAMENTO]]')
    expect(r.cancelBooking).toBe(true)
    expect(r.text).toBe('Pronto, cancelei! Quer marcar outro dia?')
    expect(parseGeneration('Oi').cancelBooking).toBe(false)
  })
})
