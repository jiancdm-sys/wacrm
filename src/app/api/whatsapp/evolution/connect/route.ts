// /api/whatsapp/evolution/connect — conectar o WhatsApp por QR code.
//
//   GET    → estado atual (conectado? número? servidor configurado?)
//   POST   → cria a instância (se preciso) e devolve o QR code
//   DELETE → desconecta o número (logout); a conta continua configurada
//
// Só admin+ conecta/desconecta. Os limites da fila vêm junto no GET e
// são alterados por PATCH.

import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { encrypt, decrypt } from '@/lib/whatsapp/encryption'
import {
  isEvolutionConfigured,
  isEvolutionNumber,
  evolutionInstanceName,
  evolutionPhoneNumberId,
  evoCreateInstance,
  evoConnect,
  evoConnectionState,
  evoInstanceOwner,
  evoLogout,
  evoSetWebhook,
} from '@/lib/whatsapp/evolution-api'

export const maxDuration = 60

function webhookUrl(): string {
  const site = (process.env.NEXT_PUBLIC_SITE_URL || '').replace(/\/+$/, '')
  const secret = process.env.EVOLUTION_WEBHOOK_SECRET
  if (!site || !secret) {
    throw new Error('NEXT_PUBLIC_SITE_URL e EVOLUTION_WEBHOOK_SECRET precisam estar configuradas no servidor.')
  }
  return `${site}/api/whatsapp/evolution/webhook?secret=${encodeURIComponent(secret)}`
}

const QUEUE_FIELDS =
  'queue_window_start, queue_window_end, queue_daily_cap, queue_min_interval_seconds, queue_max_interval_seconds, queue_next_send_at'

async function loadConfig(accountId: string) {
  const { data } = await supabaseAdmin()
    .from('whatsapp_config')
    .select(`id, phone_number_id, access_token, status, connected_at, last_registration_error, ${QUEUE_FIELDS}`)
    .eq('account_id', accountId)
    .maybeSingle()
  return data
}

export async function GET() {
  try {
    const { accountId } = await requireRole('viewer')
    const config = await loadConfig(accountId)
    const base = { server_configured: isEvolutionConfigured() }
    if (!config) return NextResponse.json({ ...base, provider: null })
    if (!isEvolutionNumber(config.phone_number_id)) {
      return NextResponse.json({ ...base, provider: 'meta', status: config.status })
    }
    const instance = evolutionInstanceName(config.phone_number_id)
    let state = 'unknown'
    let owner: string | null = null
    try {
      state = await evoConnectionState(instance)
      if (state === 'open') owner = await evoInstanceOwner(instance)
    } catch (err) {
      state = 'unreachable'
      console.warn('[evolution-connect] estado indisponível:', err instanceof Error ? err.message : err)
    }
    // Mantém o status do banco em dia (o webhook também faz isso).
    const connected = state === 'open'
    if ((state === 'open' || state === 'close') && connected !== (config.status === 'connected')) {
      await supabaseAdmin()
        .from('whatsapp_config')
        .update({
          status: connected ? 'connected' : 'disconnected',
          ...(connected ? { connected_at: new Date().toISOString(), last_registration_error: null } : {}),
        })
        .eq('id', config.id)
    }
    return NextResponse.json({
      ...base,
      provider: 'evolution',
      instance,
      state,
      status: connected ? 'connected' : state === 'close' ? 'disconnected' : config.status,
      owner,
      last_error: config.last_registration_error,
      queue: {
        window_start: config.queue_window_start,
        window_end: config.queue_window_end,
        daily_cap: config.queue_daily_cap,
        min_interval_seconds: config.queue_min_interval_seconds,
        max_interval_seconds: config.queue_max_interval_seconds,
        next_send_at: config.queue_next_send_at,
      },
    })
  } catch (error) {
    return toErrorResponse(error)
  }
}

export async function POST() {
  try {
    const { accountId, userId } = await requireRole('admin')
    if (!isEvolutionConfigured()) {
      return NextResponse.json(
        { error: 'O servidor do WhatsApp (Evolution API) ainda não foi configurado no CRM.' },
        { status: 503 },
      )
    }
    const config = await loadConfig(accountId)

    if (config && !isEvolutionNumber(config.phone_number_id)) {
      return NextResponse.json(
        { error: 'Esta conta já usa a API oficial da Meta. Remova essa conexão antes de conectar por QR code.' },
        { status: 409 },
      )
    }

    if (config) {
      const instance = evolutionInstanceName(config.phone_number_id)
      // Garante o webhook certo (ex.: domínio do CRM mudou).
      await evoSetWebhook({ instance, webhookUrl: webhookUrl() }).catch((err) =>
        console.warn('[evolution-connect] webhook/set falhou:', err instanceof Error ? err.message : err),
      )
      const state = await evoConnectionState(instance).catch(() => 'unknown')
      if (state === 'open') return NextResponse.json({ connected: true, qr: null })
      const { qrBase64, pairingCode } = await evoConnect(instance)
      return NextResponse.json({ connected: false, qr: qrBase64, pairing_code: pairingCode })
    }

    // Primeira conexão: cria a instância.
    const instanceName = `pyros-${accountId.slice(0, 8)}`
    const created = await evoCreateInstance({ instanceName, webhookUrl: webhookUrl() })
    const { error } = await supabaseAdmin()
      .from('whatsapp_config')
      .insert({
        account_id: accountId,
        user_id: userId,
        phone_number_id: evolutionPhoneNumberId(created.instanceName),
        access_token: encrypt(created.token),
        status: 'disconnected',
      })
    if (error) {
      console.error('[evolution-connect] falha ao salvar config:', error.message)
      return NextResponse.json({ error: 'Falha ao salvar a conexão no banco.' }, { status: 500 })
    }
    let qr = created.qrBase64
    if (!qr) qr = (await evoConnect(created.instanceName)).qrBase64
    return NextResponse.json({ connected: false, qr })
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Evolution API')) {
      return NextResponse.json({ error: error.message }, { status: 502 })
    }
    return toErrorResponse(error)
  }
}

export async function DELETE() {
  try {
    const { accountId } = await requireRole('admin')
    const config = await loadConfig(accountId)
    if (!config || !isEvolutionNumber(config.phone_number_id)) {
      return NextResponse.json({ error: 'Nenhum WhatsApp por QR code conectado.' }, { status: 404 })
    }
    // Garante que o token ainda abre (config íntegra) antes do logout.
    decrypt(config.access_token)
    await evoLogout(evolutionInstanceName(config.phone_number_id)).catch((err) =>
      console.warn('[evolution-connect] logout falhou:', err instanceof Error ? err.message : err),
    )
    await supabaseAdmin().from('whatsapp_config').update({ status: 'disconnected' }).eq('id', config.id)
    return NextResponse.json({ ok: true })
  } catch (error) {
    return toErrorResponse(error)
  }
}

export async function PATCH(request: Request) {
  try {
    const { accountId } = await requireRole('admin')
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
    const num = (k: string) => (typeof body[k] === 'number' && Number.isFinite(body[k]) ? Math.round(body[k] as number) : undefined)
    const update: Record<string, number> = {}
    const map: Record<string, string> = {
      window_start: 'queue_window_start',
      window_end: 'queue_window_end',
      daily_cap: 'queue_daily_cap',
      min_interval_seconds: 'queue_min_interval_seconds',
      max_interval_seconds: 'queue_max_interval_seconds',
    }
    for (const [k, col] of Object.entries(map)) {
      const v = num(k)
      if (v !== undefined) update[col] = v
    }
    if (Object.keys(update).length === 0) {
      return NextResponse.json({ error: 'Nada para atualizar' }, { status: 400 })
    }
    const { error } = await supabaseAdmin().from('whatsapp_config').update(update).eq('account_id', accountId)
    if (error) {
      return NextResponse.json(
        { error: 'Valores inválidos: janela entre 0 e 24h, limite diário de 1 a 2000, intervalo mínimo de 10 s e máximo ≥ mínimo.' },
        { status: 400 },
      )
    }
    return NextResponse.json({ ok: true })
  } catch (error) {
    return toErrorResponse(error)
  }
}
