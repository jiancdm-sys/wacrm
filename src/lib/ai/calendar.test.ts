import { describe, expect, it } from 'vitest'
import { calendarContext, brazilHolidays } from './calendar'

describe('calendário da IA', () => {
  it('sexta, 20/11/2026 às 22h50 (feriado) aponta para segunda 23/11', () => {
    const txt = calendarContext(new Date('2026-11-21T01:50:00Z'))
    expect(txt).toContain('sexta-feira, 20/11/2026, 22:50')
    expect(txt).toContain('feriado nacional (Dia da Consciência Negra)')
    expect(txt).toContain('não é horário de reunião')
    expect(txt).toContain('Próximos dias úteis: segunda-feira 23/11, terça-feira 24/11, quarta-feira 25/11')
  })
  it('terça às 10h inclui hoje', () => {
    const txt = calendarContext(new Date('2026-11-24T13:00:00Z'))
    expect(txt).toContain('terça-feira 24/11 (hoje)')
    expect(txt).toContain('agora é horário de reunião')
  })
  it('calcula Carnaval e Sexta-feira Santa', () => {
    const h = brazilHolidays(2027)
    expect(h.get('2027-02-09')).toBe('Carnaval')
    expect(h.get('2027-03-26')).toBe('Sexta-feira Santa')
  })
})
