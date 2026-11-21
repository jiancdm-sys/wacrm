// GET  /api/appointments?from=ISO&to=ISO — agendamentos do período (Agenda)
// POST /api/appointments { contact_id, date: 'AAAA-MM-DD', time: 'HH:MM', notify }
//      — marca um diagnóstico pela Agenda: Google Agenda + Meet + funil +
//        confirmação no WhatsApp (se notify) + Telegram. Remarca se o
//        contato já tiver outro horário futuro.
import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { scheduleAppointment } from '@/lib/appointments/schedule'
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation'

export const maxDuration = 60

export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('viewer')
    const url = new URL(request.url)
    const from = url.searchParams.get('from')
    const to = url.searchParams.get('to')
    let q = supabase
      .from('appointments')
      .select('id, title, starts_at, duration_minutes, status, meet_url, conversation_id, contact_id, created_by, calendar_error, contact:contacts(name, phone, company)')
      .eq('account_id', accountId)
      .in('status', ['scheduled', 'done'])
      .order('starts_at', { ascending: true })
      .limit(500)
    if (from) q = q.gte('starts_at', from)
    if (to) q = q.lt('starts_at', to)
    const { data, error } = await q
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ appointments: data ?? [] })
  } catch (error) {
    return toErrorResponse(error)
  }
}

export async function POST(request: Request) {
  try {
    const { accountId } = await requireRole('agent')
    const body = (await request.json().catch(() => ({}))) as {
      contact_id?: string
      date?: string
      time?: string
      notify?: boolean
    }
    if (!body.contact_id || !/^\d{4}-\d{2}-\d{2}$/.test(body.date ?? '') || !/^\d{1,2}:\d{2}$/.test(body.time ?? '')) {
      return NextResponse.json({ error: 'Escolha o contato, a data e o horário.' }, { status: 400 })
    }
    const db = supabaseAdmin()
    const { data: contact } = await db
      .from('contacts')
      .select('id, name, phone')
      .eq('id', body.contact_id)
      .eq('account_id', accountId)
      .maybeSingle()
    if (!contact?.phone) return NextResponse.json({ error: 'Contato sem telefone.' }, { status: 400 })
    const { data: cfg } = await db.from('whatsapp_config').select('user_id').eq('account_id', accountId).maybeSingle()
    if (!cfg) return NextResponse.json({ error: 'WhatsApp não configurado.' }, { status: 400 })
    const conv = await resolveConversationByPhone(db, accountId, contact.phone, contact.name)
    const result = await scheduleAppointment(db, {
      accountId,
      contactId: contact.id,
      conversationId: conv.conversationId,
      configOwnerUserId: cfg.user_id,
      localDateTime: `${body.date} ${body.time}`,
      createdBy: 'agent',
      notify: body.notify !== false,
    })
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: 400 })
    return NextResponse.json(result)
  } catch (error) {
    return toErrorResponse(error)
  }
}
