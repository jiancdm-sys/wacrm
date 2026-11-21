// Contexto de calendário para a IA: data/hora de Brasília, feriados
// nacionais e próximos dias úteis. Sem isso o modelo não sabe que dia é
// hoje e sugere "essa semana" numa sexta à noite ou num feriado — o tipo
// de erro que denuncia que é um robô.
//
// Horário comercial: AI_BUSINESS_HOURS (ex.: "9-18"), padrão 9h às 18h,
// segunda a sexta.

const TZ = 'America/Sao_Paulo'
const WEEKDAYS = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado']

interface LocalDate {
  y: number
  m: number // 1-12
  d: number
  hour: number
  minute: number
  weekday: number // 0 = domingo
}

export function localNow(now: Date): LocalDate {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  }).formatToParts(now)
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? ''
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'))
  return {
    y: Number(get('year')),
    m: Number(get('month')),
    d: Number(get('day')),
    hour: Number(get('hour')),
    minute: Number(get('minute')),
    weekday: wd,
  }
}

/** Domingo de Páscoa (algoritmo de Meeus/Jones/Butcher). */
function easter(y: number): Date {
  const a = y % 19
  const b = Math.floor(y / 100)
  const c = y % 100
  const d = Math.floor(b / 4)
  const e = b % 4
  const f = Math.floor((b + 8) / 25)
  const g = Math.floor((b - f + 1) / 3)
  const h = (19 * a + b - d - g + 15) % 30
  const i = Math.floor(c / 4)
  const k = c % 4
  const l = (32 + 2 * e + 2 * i - h - k) % 7
  const m = Math.floor((a + 11 * h + 22 * l) / 451)
  const month = Math.floor((h + l - 7 * m + 114) / 31)
  const day = ((h + l - 7 * m + 114) % 31) + 1
  return new Date(Date.UTC(y, month - 1, day))
}

const key = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`

/** Feriados nacionais (e Carnaval/Corpus Christi, em que quase ninguém trabalha). */
export function brazilHolidays(y: number): Map<string, string> {
  const map = new Map<string, string>([
    [key(y, 1, 1), 'Confraternização Universal'],
    [key(y, 4, 21), 'Tiradentes'],
    [key(y, 5, 1), 'Dia do Trabalho'],
    [key(y, 9, 7), 'Independência do Brasil'],
    [key(y, 10, 12), 'Nossa Senhora Aparecida'],
    [key(y, 11, 2), 'Finados'],
    [key(y, 11, 15), 'Proclamação da República'],
    [key(y, 11, 20), 'Dia da Consciência Negra'],
    [key(y, 12, 25), 'Natal'],
  ])
  const e = easter(y).getTime()
  const add = (days: number, name: string) => {
    const dt = new Date(e + days * 86400000)
    map.set(key(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate()), name)
  }
  add(-48, 'Carnaval')
  add(-47, 'Carnaval')
  add(-2, 'Sexta-feira Santa')
  add(60, 'Corpus Christi')
  return map
}

function businessHours(): { start: number; end: number } {
  const m = (process.env.AI_BUSINESS_HOURS || '').match(/^(\d{1,2})\s*-\s*(\d{1,2})$/)
  if (m) {
    const start = Number(m[1])
    const end = Number(m[2])
    if (start >= 0 && end <= 24 && start < end) return { start, end }
  }
  return { start: 9, end: 18 }
}

const fmt = (y: number, m: number, d: number) => `${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}/${y}`

/** Texto com o calendário, para entrar no prompt de sistema. */
export function calendarContext(now: Date = new Date()): string {
  const t = localNow(now)
  const { start, end } = businessHours()
  const holidays = (y: number) => brazilHolidays(y)
  const todayHoliday = holidays(t.y).get(key(t.y, t.m, t.d))

  // Próximos 3 dias úteis a partir de amanhã (ou de hoje, se ainda dá tempo).
  const base = Date.UTC(t.y, t.m - 1, t.d)
  const todayIsBusiness = t.weekday >= 1 && t.weekday <= 5 && !todayHoliday && t.hour < end - 1
  const nextDays: string[] = []
  for (let i = todayIsBusiness ? 0 : 1; nextDays.length < 3 && i < 20; i++) {
    const dt = new Date(base + i * 86400000)
    const y = dt.getUTCFullYear()
    const m = dt.getUTCMonth() + 1
    const d = dt.getUTCDate()
    const wd = dt.getUTCDay()
    if (wd === 0 || wd === 6 || holidays(y).has(key(y, m, d))) continue
    nextDays.push(`${WEEKDAYS[wd]} ${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}${i === 0 ? ' (hoje)' : ''}`)
  }

  const inHours = t.weekday >= 1 && t.weekday <= 5 && !todayHoliday && t.hour >= start && t.hour < end
  const lines = [
    `Data e hora agora (horário de Brasília): ${WEEKDAYS[t.weekday]}, ${fmt(t.y, t.m, t.d)}, ${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')}.`,
    todayHoliday ? `Hoje é feriado nacional (${todayHoliday}).` : '',
    `Horário das reuniões: segunda a sexta, das ${start}h às ${end}h, exceto feriados (agora ${inHours ? 'é' : 'não é'} horário de reunião).`,
    `Próximos dias úteis: ${nextDays.join(', ')}.`,
    'Regras de agenda: ao sugerir reunião, ofereça somente esses dias úteis e dentro do horário das reuniões, citando o dia da semana e a data (ex.: "segunda, 23/11"). Não use "hoje", "amanhã" ou "essa semana" quando não houver dia útil correspondente. Você faz parte do time e confirma o agendamento você mesma: não diga que "alguém do time vai confirmar" e não comente que é feriado, fim de semana ou fora do horário, a não ser que a pessoa pergunte.',
  ]
  return lines.filter(Boolean).join('\n')
}
