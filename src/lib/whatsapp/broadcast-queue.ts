// ============================================================
// Fila de disparos no servidor (contas por QR code / Evolution API).
//
// Por QR code, mandar 200 mensagens seguidas é o jeito mais rápido de
// ter o chip banido. Aqui cada conta tem um "relógio" (queue_next_send_at):
// um envio por vez, com intervalo aleatório, só dentro da janela de
// horário e até o limite diário. O cron chama `runQueueTick` a cada
// minuto; cada chamada envia o que couber em ~50 s.
//
// Cada mensagem enviada vira uma mensagem na conversa do contato (via
// sendMessageToConversation), então quando o lead responde a IA e o
// agente já veem o que foi mandado.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

import { isEvolutionNumber, evolutionInstanceName, evoConnectionState } from './evolution-api'
import { sendOpsAlert } from '@/lib/alerts'
import { finalizeBroadcastStatus } from './broadcast-core'
import { resolveConversationByPhone } from './resolve-conversation'
import { sendMessageToConversation } from './send-message'
import { sanitizePhoneForMeta, isValidE164 } from './phone-utils'
import { OPT_OUT_TAG } from './evolution-inbound'

/** Fuso usado na janela de horário. */
export const QUEUE_TIMEZONE = 'America/Sao_Paulo'

const LOCK_STALE_MS = 3 * 60 * 1000

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = any

export interface QueueConfig {
  queue_window_start: number
  queue_window_end: number
  queue_daily_cap: number
  queue_min_interval_seconds: number
  queue_max_interval_seconds: number
}

/** Hora (0-23) e início do dia (UTC) no fuso de São Paulo. */
export function localClock(now: Date): { hour: number; dayStartUtc: Date } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: QUEUE_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now)
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0)
  const hour = get('hour')
  const secondsIntoDay = hour * 3600 + get('minute') * 60 + get('second')
  const dayStartUtc = new Date(now.getTime() - secondsIntoDay * 1000 - now.getMilliseconds())
  return { hour, dayStartUtc }
}

export function insideWindow(cfg: QueueConfig, now: Date): boolean {
  const { hour } = localClock(now)
  return hour >= cfg.queue_window_start && hour < cfg.queue_window_end
}

export function nextInterval(cfg: QueueConfig, rand: () => number = Math.random): number {
  const min = Math.max(10, cfg.queue_min_interval_seconds)
  const max = Math.max(min, cfg.queue_max_interval_seconds)
  return Math.round((min + rand() * (max - min)) * 1000)
}

async function sentToday(db: SupabaseClient, accountId: string, dayStartUtc: Date): Promise<number> {
  const { count } = await db
    .from('broadcast_recipients')
    .select('id, broadcasts!inner(account_id, send_mode)', { count: 'exact', head: true })
    .eq('broadcasts.account_id', accountId)
    .eq('broadcasts.send_mode', 'queued')
    .gte('sent_at', dayStartUtc.toISOString())
  return count ?? 0
}

async function claimQueue(db: SupabaseClient, configId: string, now: Date): Promise<boolean> {
  const stale = new Date(now.getTime() - LOCK_STALE_MS).toISOString()
  const { data } = await db
    .from('whatsapp_config')
    .update({ queue_locked_at: now.toISOString() })
    .eq('id', configId)
    .or(`queue_locked_at.is.null,queue_locked_at.lt.${stale}`)
    .select('id')
  return Array.isArray(data) && data.length > 0
}

async function releaseQueue(db: SupabaseClient, configId: string) {
  await db.from('whatsapp_config').update({ queue_locked_at: null }).eq('id', configId)
}

interface NextRecipient {
  id: string
  broadcast_id: string
  template_params: unknown
  contact: { id: string; phone: string | null; name: string | null } | null
  broadcast: { id: string; template_name: string; template_language: string }
}

async function nextRecipient(db: SupabaseClient, accountId: string): Promise<NextRecipient | null> {
  const { data: broadcasts } = await db
    .from('broadcasts')
    .select('id, template_name, template_language')
    .eq('account_id', accountId)
    .eq('send_mode', 'queued')
    .eq('status', 'sending')
    .eq('paused', false)
    .order('created_at', { ascending: true })
    .limit(20)
  for (const b of (broadcasts ?? []) as Row[]) {
    const { data: rec } = await db
      .from('broadcast_recipients')
      .select('id, broadcast_id, template_params, contact:contacts(id, phone, name)')
      .eq('broadcast_id', b.id)
      .eq('status', 'pending')
      .order('created_at', { ascending: true })
      .limit(1)
    const row = Array.isArray(rec) ? (rec[0] as Row) : null
    if (row) {
      const contact = Array.isArray(row.contact) ? row.contact[0] : row.contact
      return { ...row, contact: contact ?? null, broadcast: b }
    }
    // Campanha sem ninguém pendente: fecha o status.
    await finalizeBroadcastStatus(db, b.id)
  }
  return null
}

async function hasOptOutTag(db: SupabaseClient, accountId: string, contactId: string): Promise<boolean> {
  const { data } = await db
    .from('contact_tags')
    .select('tag:tags!inner(name, account_id)')
    .eq('contact_id', contactId)
    .eq('tag.account_id', accountId)
    .ilike('tag.name', OPT_OUT_TAG)
    .limit(1)
  return Array.isArray(data) && data.length > 0
}

async function markRecipient(db: SupabaseClient, id: string, update: Record<string, unknown>) {
  await db.from('broadcast_recipients').update(update).eq('id', id)
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export interface TickResult {
  accountId: string
  sent: number
  failed: number
  skipped?: string
}

/**
 * Processa a fila de todas as contas por QR code até `deadline`.
 */
export async function runQueueTick(db: SupabaseClient, deadline: number): Promise<TickResult[]> {
  const { data: configs } = await db
    .from('whatsapp_config')
    .select('*')
    .like('phone_number_id', 'evo:%')
  const results: TickResult[] = []

  for (const cfg of (configs ?? []) as Row[]) {
    if (!isEvolutionNumber(cfg.phone_number_id)) continue
    const res: TickResult = { accountId: cfg.account_id, sent: 0, failed: 0 }
    results.push(res)

    // Monitor: confere o servidor do WhatsApp e avisa só na mudança de estado.
    cfg.status = await checkHealth(db, cfg)

    if (cfg.status !== 'connected') {
      res.skipped = 'whatsapp desconectado'
      continue
    }
    const now = new Date()
    if (!insideWindow(cfg, now)) {
      res.skipped = 'fora do horário'
      continue
    }
    if (!(await claimQueue(db, cfg.id, now))) {
      res.skipped = 'fila ocupada'
      continue
    }

    try {
      const { dayStartUtc } = localClock(now)
      let todayCount = await sentToday(db, cfg.account_id, dayStartUtc)
      let nextAt = cfg.queue_next_send_at ? new Date(cfg.queue_next_send_at).getTime() : 0

      while (Date.now() < deadline) {
        if (todayCount >= cfg.queue_daily_cap) {
          res.skipped = 'limite diário atingido'
          break
        }
        const wait = nextAt - Date.now()
        if (wait > 0) {
          // Só espera se o próximo envio cabe nesta execução.
          if (Date.now() + wait > deadline - 8_000) break
          await sleep(wait)
        }
        if (!insideWindow(cfg, new Date())) break

        const rec = await nextRecipient(db, cfg.account_id)
        if (!rec) break

        const phone = sanitizePhoneForMeta(rec.contact?.phone ?? '')
        if (!rec.contact || !isValidE164(phone)) {
          await markRecipient(db, rec.id, { status: 'failed', error_message: 'Contato sem telefone válido' })
          res.failed++
          continue
        }
        if (await hasOptOutTag(db, cfg.account_id, rec.contact.id)) {
          await markRecipient(db, rec.id, { status: 'failed', error_message: 'Contato pediu para não receber mensagens' })
          res.failed++
          continue
        }

        const params = Array.isArray(rec.template_params)
          ? (rec.template_params as unknown[]).filter((p): p is string => typeof p === 'string')
          : []
        try {
          const conv = await resolveConversationByPhone(db, cfg.account_id, phone, rec.contact.name)
          const sent = await sendMessageToConversation(db, cfg.account_id, {
            conversationId: conv.conversationId,
            messageType: 'template',
            templateName: rec.broadcast.template_name,
            templateLanguage: rec.broadcast.template_language,
            templateParams: params,
          })
          await markRecipient(db, rec.id, {
            status: 'sent',
            sent_at: new Date().toISOString(),
            whatsapp_message_id: sent.whatsappMessageId,
            error_message: null,
          })
          res.sent++
          todayCount++
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          const notOnWa = /exists["']?\s*:\s*false/i.test(msg)
          await markRecipient(db, rec.id, {
            status: 'failed',
            error_message: notOnWa ? 'Número não tem WhatsApp' : msg.slice(0, 500),
          })
          res.failed++
          // Erro de conexão/servidor: para esta conta e tenta no próximo minuto.
          if (!notOnWa && /timeout|ECONN|fetch failed|Evolution API 5\d\d|Connection Closed/i.test(msg)) {
            res.skipped = `erro de envio: ${msg.slice(0, 120)}`
            break
          }
        }

        nextAt = Date.now() + nextInterval(cfg)
        await db
          .from('whatsapp_config')
          .update({ queue_next_send_at: new Date(nextAt).toISOString(), queue_locked_at: new Date().toISOString() })
          .eq('id', cfg.id)
        await finalizeIfDone(db, rec.broadcast_id)
      }
    } finally {
      await releaseQueue(db, cfg.id)
    }
  }
  return results
}

async function finalizeIfDone(db: SupabaseClient, broadcastId: string) {
  const { count } = await db
    .from('broadcast_recipients')
    .select('id', { count: 'exact', head: true })
    .eq('broadcast_id', broadcastId)
    .eq('status', 'pending')
  if ((count ?? 0) === 0) await finalizeBroadcastStatus(db, broadcastId)
}

const UNREACHABLE = 'Servidor do WhatsApp fora do ar'

/** Atualiza o status da conexão e manda alerta quando cai ou volta. */
async function checkHealth(db: SupabaseClient, cfg: Row): Promise<string> {
  const instance = evolutionInstanceName(cfg.phone_number_id)
  let state: string
  try {
    state = await evoConnectionState(instance)
  } catch {
    state = 'unreachable'
  }
  const wasConnected = cfg.status === 'connected'
  if (state === 'open') {
    if (!wasConnected) {
      await db
        .from('whatsapp_config')
        .update({ status: 'connected', last_registration_error: null, connected_at: new Date().toISOString() })
        .eq('id', cfg.id)
      if (cfg.last_registration_error) await sendOpsAlert(`WhatsApp (${instance}) voltou a funcionar. Disparos retomados.`)
    }
    return 'connected'
  }
  if (state === 'unreachable' || state === 'close') {
    const reason = state === 'unreachable' ? UNREACHABLE : 'WhatsApp desconectado do celular'
    if (wasConnected || (cfg.last_registration_error ?? '') !== reason) {
      await db
        .from('whatsapp_config')
        .update({ status: 'disconnected', last_registration_error: reason })
        .eq('id', cfg.id)
      await sendOpsAlert(
        state === 'unreachable'
          ? `O servidor do WhatsApp (Evolution) não responde. Disparos e respostas automáticas estão parados até ele voltar.`
          : `O WhatsApp (${instance}) foi desconectado. Leia o QR code de novo em Configurações → WhatsApp.`,
      )
    }
    return 'disconnected'
  }
  // 'connecting' / desconhecido: mantém como está.
  return cfg.status
}
