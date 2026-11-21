// Lembretes de agendamento pelo WhatsApp, chamados pelo cron a cada minuto:
//   - véspera às 18h (Brasília)
//   - 1 hora antes, com o link da reunião
// Cada lembrete sai uma vez só (reminder_*_sent_at).

import type { SupabaseClient } from '@supabase/supabase-js'

import { engineSendText } from '@/lib/flows/meta-send'
import { formatBrasilia } from './schedule'

const EVE_HOUR_BRT = 18

/** Véspera às 18h (Brasília) do compromisso, em UTC. */
export function eveReminderAt(start: Date): Date {
  const local = new Date(start.getTime() - 3 * 3600 * 1000) // relógio de Brasília
  const eve = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - 1, EVE_HOUR_BRT + 3, 0, 0)
  return new Date(eve)
}

function firstName(name: string | null | undefined): string {
  const n = (name ?? '').trim().split(/\s+/)[0] ?? ''
  return n && !/\d/.test(n) ? n.charAt(0).toUpperCase() + n.slice(1).toLowerCase() : ''
}

export async function runAppointmentReminders(db: SupabaseClient): Promise<{ eve: number; hour: number }> {
  const now = new Date()
  const horizon = new Date(now.getTime() + 2 * 24 * 3600 * 1000).toISOString()
  const { data: rows } = await db
    .from('appointments')
    .select('id, account_id, contact_id, conversation_id, starts_at, meet_url, reminder_eve_sent_at, reminder_hour_sent_at, created_at, contact:contacts(name)')
    .eq('status', 'scheduled')
    .gt('starts_at', now.toISOString())
    .lte('starts_at', horizon)
  let eve = 0
  let hour = 0
  for (const ap of (rows ?? []) as Array<Record<string, unknown>>) {
    const start = new Date(String(ap.starts_at))
    const createdAt = new Date(String(ap.created_at))
    const contact = (Array.isArray(ap.contact) ? ap.contact[0] : ap.contact) as { name?: string } | null
    const nome = firstName(contact?.name)
    if (!ap.contact_id || !ap.conversation_id) continue

    const { data: cfg } = await db.from('whatsapp_config').select('user_id, status').eq('account_id', ap.account_id).maybeSingle()
    if (!cfg || cfg.status !== 'connected') continue

    const send = async (text: string, field: 'reminder_eve_sent_at' | 'reminder_hour_sent_at') => {
      // Marca antes de enviar: na dúvida, não manda duas vezes.
      const { data: claimed } = await db
        .from('appointments')
        .update({ [field]: new Date().toISOString() })
        .eq('id', ap.id as string)
        .is(field, null)
        .select('id')
      if (!claimed || claimed.length === 0) return false
      try {
        await engineSendText({
          accountId: ap.account_id as string,
          userId: cfg.user_id,
          conversationId: ap.conversation_id as string,
          contactId: ap.contact_id as string,
          text,
        })
        return true
      } catch (err) {
        console.error('[lembretes] falha ao enviar:', err)
        await db.from('appointments').update({ [field]: null }).eq('id', ap.id as string)
        return false
      }
    }

    const eveAt = eveReminderAt(start)
    const minutesLeft = (start.getTime() - now.getTime()) / 60000
    // Véspera: só se o agendamento foi feito antes desse horário.
    if (!ap.reminder_eve_sent_at && now >= eveAt && createdAt < eveAt && minutesLeft > 90) {
      const ok = await send(
        `Oi${nome ? `, ${nome}` : ''}! Passando para lembrar do nosso diagnóstico amanhã, ${formatBrasilia(start).replace(/^\w+, /, '')}. 😊\n\nEstá tudo certo para você?`,
        'reminder_eve_sent_at',
      )
      if (ok) eve++
    }
    // 1 hora antes (com o link).
    if (!ap.reminder_hour_sent_at && minutesLeft <= 60 && minutesLeft > 5) {
      const ok = await send(
        `${nome ? `${nome}, ` : ''}daqui a pouco, às ${formatBrasilia(start).split('às ')[1]}, é o nosso diagnóstico! 🔥` +
          (ap.meet_url ? `\n\nLink da reunião: ${ap.meet_url}` : ''),
        'reminder_hour_sent_at',
      )
      if (ok) hour++
    }
  }
  return { eve, hour }
}
