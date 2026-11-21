// GET /a/<código> — link curto "Salvar na sua agenda" enviado ao lead.
// Redireciona para o Google Agenda com o compromisso já preenchido.
import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { addToCalendarLink } from '@/lib/appointments/schedule'

export async function GET(request: Request, { params }: { params: Promise<{ code: string }> }) {
  const { code } = await params
  const home = new URL('/', request.url)
  if (!/^[A-Za-z0-9]{4,16}$/.test(code)) return NextResponse.redirect(home)
  const { data: ap } = await supabaseAdmin()
    .from('appointments')
    .select('starts_at, duration_minutes, meet_url, status')
    .eq('short_code', code)
    .maybeSingle()
  if (!ap || ap.status !== 'scheduled') return NextResponse.redirect(home)
  const start = new Date(ap.starts_at)
  const end = new Date(start.getTime() + (ap.duration_minutes || 30) * 60000)
  return NextResponse.redirect(
    addToCalendarLink({
      title: 'Diagnóstico com a Pyros',
      start,
      end,
      details: ap.meet_url ? `Link da reunião: ${ap.meet_url}` : 'Reunião online com a Pyros.',
      location: ap.meet_url ?? undefined,
    }),
    302,
  )
}
