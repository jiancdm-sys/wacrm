// ============================================================
// Agendamentos: quando a IA (ou o time) fecha dia e hora com um lead.
//
//   1. grava o compromisso (tabela appointments)
//   2. cria o evento no Google Agenda da Pyros, com Google Meet e
//      convidados (Apps Script na conta Google — ver infra/google-agenda)
//   3. move o card do lead para "Diagnóstico agendado"
//   4. manda ao lead a confirmação com o link do Meet e o link
//      "Adicionar à minha agenda"
//   5. avisa o time no Telegram
//
// Lembretes (véspera 18h e 1h antes) saem do cron — ver reminders.ts.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

import { engineSendText } from '@/lib/flows/meta-send'
import { sendOpsAlert } from '@/lib/alerts'
import { ensureDeal } from '@/lib/leads/intake'
import { resolveAuditUserId } from '@/lib/api/v1/contacts'

/** Brasília não tem horário de verão desde 2019: UTC-3 fixo. */
const BRT_OFFSET = '-03:00'
const WEEKDAYS = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado']

export const APPOINTMENT_STAGE_NAME = 'Diagnóstico agendado'

const CODE_CHARS = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'
/** Código curto e difícil de adivinhar para o link da agenda. */
export function randomCode(len = 7): string {
  const bytes = crypto.getRandomValues(new Uint8Array(len))
  return Array.from(bytes, (b) => CODE_CHARS[b % CODE_CHARS.length]).join('')
}

/** "2026-11-23 14:00" (Brasília) → Date. Null se inválido. */
export function parseBrasiliaDateTime(local: string): Date | null {
  const m = local.trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/)
  if (!m) return null
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4].padStart(2, '0')}:${m[5]}:00${BRT_OFFSET}`
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? null : d
}

/** "segunda, 23/11, às 14h" / "às 14h30" (horário de Brasília). */
export function formatBrasilia(d: Date): string {
  const local = new Date(d.getTime() - 3 * 3600 * 1000)
  const dd = String(local.getUTCDate()).padStart(2, '0')
  const mm = String(local.getUTCMonth() + 1).padStart(2, '0')
  const h = local.getUTCHours()
  const min = local.getUTCMinutes()
  return `${WEEKDAYS[local.getUTCDay()]}, ${dd}/${mm}, às ${h}h${min ? String(min).padStart(2, '0') : ''}`
}

const gcalStamp = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')

/** Link "Adicionar ao Google Agenda" (funciona sem login para salvar). */
export function addToCalendarLink(args: { title: string; start: Date; end: Date; details: string; location?: string }): string {
  const p = new URLSearchParams({
    action: 'TEMPLATE',
    text: args.title,
    dates: `${gcalStamp(args.start)}/${gcalStamp(args.end)}`,
    details: args.details,
    ctz: 'America/Sao_Paulo',
  })
  if (args.location) p.set('location', args.location)
  return `https://calendar.google.com/calendar/render?${p.toString()}`
}

interface CalendarResult {
  eventId: string | null
  meetUrl: string | null
  error: string | null
}

/** Chama o Apps Script que cria/cancela eventos no Google Agenda da Pyros. */
export async function callCalendarScript(payload: Record<string, unknown>): Promise<CalendarResult & { raw?: unknown }> {
  const url = process.env.GOOGLE_CALENDAR_SCRIPT_URL
  const secret = process.env.GOOGLE_CALENDAR_SECRET
  if (!url || !secret) return { eventId: null, meetUrl: null, error: 'Google Agenda não configurado (GOOGLE_CALENDAR_SCRIPT_URL)' }
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ ...payload, secret }),
      redirect: 'follow',
      signal: AbortSignal.timeout(25_000),
    })
    const text = await res.text()
    let data: { ok?: boolean; eventId?: string; meetUrl?: string; error?: string } = {}
    try {
      data = JSON.parse(text)
    } catch {
      return { eventId: null, meetUrl: null, error: `resposta inválida do Google Agenda (${res.status})` }
    }
    if (!data.ok) return { eventId: null, meetUrl: null, error: data.error || 'falha no Google Agenda' }
    return { eventId: data.eventId ?? null, meetUrl: data.meetUrl ?? null, error: null }
  } catch (err) {
    return { eventId: null, meetUrl: null, error: err instanceof Error ? err.message : String(err) }
  }
}

function guestList(): string[] {
  return (process.env.APPOINTMENT_GUESTS || '')
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter((s) => /.+@.+\..+/.test(s))
}

async function moveDealToStage(db: SupabaseClient, dealId: string | null, stageName: string) {
  if (!dealId) return
  const { data: deal } = await db.from('deals').select('pipeline_id').eq('id', dealId).maybeSingle()
  if (!deal) return
  const { data: stage } = await db
    .from('pipeline_stages')
    .select('id')
    .eq('pipeline_id', deal.pipeline_id)
    .ilike('name', stageName)
    .limit(1)
    .maybeSingle()
  if (stage) await db.from('deals').update({ stage_id: stage.id, updated_at: new Date().toISOString() }).eq('id', dealId)
}

export interface ScheduleArgs {
  accountId: string
  contactId: string
  conversationId: string
  configOwnerUserId: string
  /** "AAAA-MM-DD HH:MM" em horário de Brasília. */
  localDateTime: string
  createdBy?: 'ai' | 'agent'
  /** Manda a confirmação no WhatsApp (padrão: sim). */
  notify?: boolean
}

export interface ScheduleResult {
  ok: boolean
  error?: string
  id?: string
  meetUrl?: string | null
  calendarError?: string | null
}

export async function scheduleAppointment(db: SupabaseClient, args: ScheduleArgs): Promise<ScheduleResult> {
  const byAgent = args.createdBy === 'agent'
  const fail = async (msg: string): Promise<ScheduleResult> => {
    // Pela Agenda, o erro volta para a tela; pela IA, vira alerta.
    if (!byAgent) await sendOpsAlert(`A IA tentou agendar mas não deu certo: ${msg}. Confira a conversa.`)
    return { ok: false, error: msg }
  }
  const start = parseBrasiliaDateTime(args.localDateTime)
  if (!start) return fail(`data inválida ("${args.localDateTime}")`)
  const now = Date.now()
  if (start.getTime() < now + (byAgent ? 0 : 15 * 60 * 1000)) return fail('o horário já passou')
  if (start.getTime() > now + 180 * 24 * 3600 * 1000) return fail('data muito distante (mais de 6 meses)')
  const duration = Number(process.env.APPOINTMENT_DURATION_MINUTES) || 30
  const end = new Date(start.getTime() + duration * 60 * 1000)

  const { data: contact } = await db.from('contacts').select('name, phone, company').eq('id', args.contactId).maybeSingle()
  const who = contact?.name || contact?.company || contact?.phone || 'Lead'

  // Mesmo horário já agendado para este contato: nada a fazer.
  const { data: existing } = await db
    .from('appointments')
    .select('id, starts_at, calendar_event_id')
    .eq('account_id', args.accountId)
    .eq('contact_id', args.contactId)
    .eq('status', 'scheduled')
  for (const ap of existing ?? []) {
    if (new Date(ap.starts_at).getTime() === start.getTime()) return { ok: true, id: ap.id }
  }
  // Outro horário futuro: é remarcação. Cancela o anterior.
  for (const ap of existing ?? []) {
    if (new Date(ap.starts_at).getTime() > now) {
      await db.from('appointments').update({ status: 'rescheduled', updated_at: new Date().toISOString() }).eq('id', ap.id)
      if (ap.calendar_event_id) await callCalendarScript({ action: 'cancel', eventId: ap.calendar_event_id })
    }
  }

  const userId = await resolveAuditUserId(db, args.accountId)
  const dealId = await ensureDeal(db, args.accountId, userId, args.contactId, `${who} · Diagnóstico`)

  const title = `Diagnóstico Pyros · ${who}`
  const site = (process.env.NEXT_PUBLIC_SITE_URL || '').replace(/\/+$/, '')
  const description = [
    `Diagnóstico gratuito com ${who}.`,
    contact?.phone ? `WhatsApp: +${String(contact.phone).replace(/\D/g, '')}` : '',
    site ? `Conversa no CRM: ${site}/inbox?c=${args.conversationId}` : '',
    'Agendado pelo atendimento do Pyros CRM.',
  ]
    .filter(Boolean)
    .join('\n')

  const cal = await callCalendarScript({
    action: 'create',
    title,
    start: start.toISOString(),
    end: end.toISOString(),
    description,
    guests: guestList(),
  })

  const shortCode = randomCode()
  const { data: row } = await db
    .from('appointments')
    .insert({
      short_code: shortCode,
      account_id: args.accountId,
      contact_id: args.contactId,
      conversation_id: args.conversationId,
      deal_id: dealId,
      title,
      starts_at: start.toISOString(),
      duration_minutes: duration,
      meet_url: cal.meetUrl,
      calendar_event_id: cal.eventId,
      calendar_error: cal.error,
      created_by: args.createdBy ?? 'ai',
    })
    .select('id')
    .single()
  if (!row?.id) {
    if (cal.eventId) await callCalendarScript({ action: 'cancel', eventId: cal.eventId })
    return fail('não consegui salvar o agendamento no CRM')
  }

  await moveDealToStage(db, dealId, APPOINTMENT_STAGE_NAME)

  // Confirmação para o lead, com o link da reunião e o "adicionar à agenda".
  const when = formatBrasilia(start)
  // Link curto (/a/<código>) que redireciona para o Google Agenda.
  const calLink =
    site && row?.id
      ? `${site}/a/${shortCode}`
      : addToCalendarLink({
          title: 'Diagnóstico com a Pyros',
          start,
          end,
          details: cal.meetUrl ? `Link da reunião: ${cal.meetUrl}` : 'Reunião online com a Pyros.',
          location: cal.meetUrl ?? undefined,
        })
  const lines = [
    `📅 *Diagnóstico confirmado:* ${when} (horário de Brasília).`,
    cal.meetUrl ? `Link da reunião (Google Meet): ${cal.meetUrl}` : '',
    `Salvar na sua agenda: ${calLink}`,
    'Um dia antes eu te mando um lembrete por aqui. 😉',
  ].filter(Boolean)
  if (args.notify !== false) {
    try {
      await engineSendText({
        accountId: args.accountId,
        userId: args.configOwnerUserId,
        conversationId: args.conversationId,
        contactId: args.contactId,
        text: lines.join('\n\n'),
        aiGenerated: !byAgent,
      })
    } catch (err) {
      console.error('[agendamento] falha ao enviar confirmação:', err)
    }
  }

  await sendOpsAlert(
    `📅 Novo diagnóstico agendado: ${who}, ${when}.` +
      (cal.meetUrl ? `\nMeet: ${cal.meetUrl}` : '') +
      (cal.error ? `\n⚠️ Não entrou no Google Agenda: ${cal.error}` : '') +
      (site ? `\nConversa: ${site}/inbox?c=${args.conversationId}` : '') +
      (byAgent ? '\n(marcado pela Agenda do CRM)' : ''),
  )
  return { ok: true, id: row.id, meetUrl: cal.meetUrl, calendarError: cal.error }
}

/** Cancela um agendamento: tira do Google Agenda e, se pedido, avisa o lead. */
export async function cancelAppointment(
  db: SupabaseClient,
  args: { accountId: string; appointmentId: string; notify: boolean },
): Promise<ScheduleResult> {
  const { data: ap } = await db
    .from('appointments')
    .select('id, status, starts_at, calendar_event_id, contact_id, conversation_id')
    .eq('id', args.appointmentId)
    .eq('account_id', args.accountId)
    .maybeSingle()
  if (!ap) return { ok: false, error: 'agendamento não encontrado' }
  if (ap.status !== 'scheduled') return { ok: true, id: ap.id }
  if (ap.calendar_event_id) await callCalendarScript({ action: 'cancel', eventId: ap.calendar_event_id })
  await db.from('appointments').update({ status: 'cancelled', updated_at: new Date().toISOString() }).eq('id', ap.id)
  if (args.notify && ap.contact_id && ap.conversation_id && new Date(ap.starts_at).getTime() > Date.now()) {
    const { data: cfg } = await db.from('whatsapp_config').select('user_id').eq('account_id', args.accountId).maybeSingle()
    try {
      await engineSendText({
        accountId: args.accountId,
        userId: cfg?.user_id,
        conversationId: ap.conversation_id,
        contactId: ap.contact_id,
        text: `Oi! Passando para avisar que precisamos cancelar o nosso diagnóstico de ${formatBrasilia(new Date(ap.starts_at))}. Quer marcar um novo horário? É só me dizer o melhor dia e hora. 🙏`,
      })
    } catch (err) {
      console.error('[agendamento] falha ao avisar cancelamento:', err)
    }
  }
  return { ok: true, id: ap.id }
}
