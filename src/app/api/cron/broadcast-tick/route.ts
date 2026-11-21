import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { runQueueTick } from '@/lib/whatsapp/broadcast-queue'
import { runAppointmentReminders } from '@/lib/appointments/reminders'

// Chamado a cada minuto pelo pg_cron do Supabase (mesmo segredo dos
// outros crons: header x-cron-secret = AUTOMATION_CRON_SECRET).
export const maxDuration = 60

export async function GET(request: Request) {
  const expected = process.env.AUTOMATION_CRON_SECRET
  if (!expected) {
    return NextResponse.json({ error: 'cron not configured' }, { status: 503 })
  }
  const supplied = Buffer.from(request.headers.get('x-cron-secret') ?? '')
  const exp = Buffer.from(expected)
  if (supplied.length !== exp.length || !timingSafeEqual(supplied, exp)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  // Deixa folga para responder antes do limite da função.
  const deadline = Date.now() + 48_000
  // Lembretes de agendamento primeiro (rápidos), depois a fila de disparos.
  let reminders: unknown = null
  try {
    reminders = await runAppointmentReminders(supabaseAdmin())
  } catch (err) {
    console.error('[cron] lembretes falharam:', err)
  }
  const results = await runQueueTick(supabaseAdmin(), deadline)
  return NextResponse.json({ ok: true, reminders, results })
}
