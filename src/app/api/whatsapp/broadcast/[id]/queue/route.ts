// POST /api/whatsapp/broadcast/[id]/queue  { paused?: boolean }
//
// Contas por QR code: entrega a campanha para a fila do servidor (com
// intervalo e limite diário) em vez de enviar pelo navegador. Responde
// { queued: false } para contas da API oficial, que seguem o fluxo antigo.
// Com { paused } pausa ou retoma uma campanha já na fila.
import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { isEvolutionNumber } from '@/lib/whatsapp/evolution-api'

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { supabase, accountId } = await requireRole('agent')
    const { id } = await params
    const body = (await request.json().catch(() => ({}))) as { paused?: unknown }

    const { data: config } = await supabase
      .from('whatsapp_config')
      .select('phone_number_id, status')
      .eq('account_id', accountId)
      .maybeSingle()
    if (!config || !isEvolutionNumber(config.phone_number_id)) {
      return NextResponse.json({ queued: false })
    }

    const update: Record<string, unknown> = { updated_at: new Date().toISOString() }
    if (typeof body.paused === 'boolean') {
      update.paused = body.paused
    } else {
      update.send_mode = 'queued'
      update.status = 'sending'
      update.paused = false
    }
    const { data, error } = await supabase
      .from('broadcasts')
      .update(update)
      .eq('id', id)
      .eq('account_id', accountId)
      .select('id, paused')
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    if (!data || data.length === 0) {
      return NextResponse.json({ error: 'Campanha não encontrada' }, { status: 404 })
    }
    return NextResponse.json({ queued: true, paused: data[0].paused, whatsapp_connected: config.status === 'connected' })
  } catch (error) {
    return toErrorResponse(error)
  }
}
