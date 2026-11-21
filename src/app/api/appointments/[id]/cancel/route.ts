// POST /api/appointments/[id]/cancel { notify } — cancela (Google Agenda +
// CRM) e, se notify, avisa o lead no WhatsApp.
import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { cancelAppointment } from '@/lib/appointments/schedule'

export const maxDuration = 60

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { accountId } = await requireRole('agent')
    const { id } = await params
    const body = (await request.json().catch(() => ({}))) as { notify?: boolean }
    const result = await cancelAppointment(supabaseAdmin(), { accountId, appointmentId: id, notify: body.notify === true })
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: 404 })
    return NextResponse.json(result)
  } catch (error) {
    return toErrorResponse(error)
  }
}
