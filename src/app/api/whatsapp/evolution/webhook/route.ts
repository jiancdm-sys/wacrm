// POST /api/whatsapp/evolution/webhook?secret=...
//
// Recebe os eventos do Evolution API (WhatsApp por QR code) e os passa
// pelo MESMO pipeline da Cloud API (lib/whatsapp/inbound.ts): contato,
// conversa, fluxos, automações, IA e webhooks públicos.
//
// Autenticação: `secret` na URL (EVOLUTION_WEBHOOK_SECRET) + o nome da
// instância precisa bater com uma conta, e o `apikey` que o Evolution
// manda no corpo precisa ser o token daquela instância.

import { NextResponse, after } from 'next/server'
import { timingSafeEqual } from 'node:crypto'

import { decrypt } from '@/lib/whatsapp/encryption'
import {
  supabaseAdmin,
  processMessage,
  handleStatusUpdate,
  type ParsedMessageContent,
} from '@/lib/whatsapp/inbound'
import {
  normalizeEvent,
  translateUpsert,
  translateStatusUpdates,
  isOptOutText,
  OPT_OUT_TAG,
  phoneFromKey,
  type EvoWebhookBody,
  type EvoMessageData,
  type TranslatedInbound,
} from '@/lib/whatsapp/evolution-inbound'
import {
  evolutionPhoneNumberId,
  evoGetMediaBase64,
  matchNumberedMenuReply,
  type MenuOption,
} from '@/lib/whatsapp/evolution-api'
import { mirrorInboundMedia } from '@/lib/whatsapp/mirror-inbound-media'
import { findExistingContact } from '@/lib/contacts/dedupe'
import { resolveImportTagIds } from '@/lib/contacts/resolve-import-tags'
import { addContactTagIfAbsent } from '@/lib/contacts/tag-write'
import { sendOpsAlert } from '@/lib/alerts'
import { attachInstagramLead, instagramHandleFromText } from '@/lib/leads/intake'
import type { InteractiveMessagePayload } from '@/lib/whatsapp/interactive'

export const maxDuration = 300


function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ConfigRow = any

async function loadConfig(instance: string): Promise<ConfigRow | null> {
  const { data, error } = await supabaseAdmin()
    .from('whatsapp_config')
    .select('*')
    .eq('phone_number_id', evolutionPhoneNumberId(instance))
    .maybeSingle()
  if (error) {
    console.error('[evolution-webhook] erro ao carregar config:', error.message)
    return null
  }
  return data
}

export async function POST(request: Request) {
  const expected = process.env.EVOLUTION_WEBHOOK_SECRET
  const given = new URL(request.url).searchParams.get('secret') ?? ''
  if (!expected || !safeEqual(given, expected)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }

  let body: EvoWebhookBody
  try {
    body = (await request.json()) as EvoWebhookBody
  } catch {
    return NextResponse.json({ error: 'invalid json' }, { status: 400 })
  }

  const instance = body.instance
  if (!instance) return NextResponse.json({ status: 'ignored' })

  const config = await loadConfig(instance)
  if (!config) {
    console.warn('[evolution-webhook] instância sem conta:', instance)
    return NextResponse.json({ status: 'ignored' })
  }

  let instanceToken: string
  try {
    instanceToken = decrypt(config.access_token)
  } catch {
    return NextResponse.json({ error: 'config' }, { status: 500 })
  }
  // O Evolution manda o token da instância no corpo. Se vier e não bater,
  // é alguém que conhece o secret mas não a instância: recusa.
  if (body.apikey && !safeEqual(body.apikey, instanceToken)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }

  after(async () => {
    try {
      await handleEvent(body, config, instance, instanceToken)
    } catch (err) {
      console.error('[evolution-webhook] erro processando evento:', err)
    }
  })

  return NextResponse.json({ status: 'received' })
}

async function handleEvent(body: EvoWebhookBody, config: ConfigRow, instance: string, token: string) {
  const event = normalizeEvent(body.event)

  if (event === 'connection.update') {
    await handleConnectionUpdate(body.data, config, instance)
    return
  }

  if (event === 'messages.update') {
    for (const upd of translateStatusUpdates(body.data)) {
      await handleStatusUpdate({
        id: upd.messageId,
        status: upd.status,
        timestamp: String(Math.floor(Date.now() / 1000)),
        recipient_id: upd.phone ?? '',
      })
    }
    return
  }

  if (event === 'messages.upsert') {
    const rows = Array.isArray(body.data) ? body.data : [body.data]
    for (const row of rows) {
      const data = row as EvoMessageData
      if (data?.key?.fromMe) {
        await recordOwnPhoneMessage(data, config)
        continue
      }
      const translated = translateUpsert(data)
      if (!translated) continue
      await processInbound(translated, config, instance, token)
    }
  }
}

async function processInbound(t: TranslatedInbound, config: ConfigRow, instance: string, token: string) {
  const mirrorMedia = config.mirror_inbound_media !== false

  const preParsed = async (ctx: { conversationId: string }): Promise<ParsedMessageContent> => {
    const m = t.message
    const empty: ParsedMessageContent = { contentText: null, mediaUrl: null, mediaType: null, interactiveReplyId: null }

    if (m.type === 'text') {
      const text = m.text?.body ?? null
      // Resposta a um menu numerado que o robô mandou? Vira clique de botão.
      if (text) {
        const options = await lastMenuOptions(ctx.conversationId)
        const hit = options ? matchNumberedMenuReply(text, options) : null
        if (hit) return { ...empty, contentText: hit.title, interactiveReplyId: hit.id }
      }
      return { ...empty, contentText: text }
    }
    if (m.type === 'interactive') {
      const reply = m.interactive?.button_reply ?? m.interactive?.list_reply
      return { ...empty, contentText: reply?.title || reply?.id || null, interactiveReplyId: reply?.id || null }
    }
    if (m.type === 'location' && m.location) {
      const l = m.location
      return { ...empty, contentText: [l.name, l.address, `${l.latitude},${l.longitude}`].filter(Boolean).join(' - ') }
    }
    if (m.type === 'reaction') {
      return { ...empty, contentText: m.reaction?.emoji || null }
    }

    // Mídia: baixa pelo Evolution e guarda no bucket chat-media.
    const caption = m.image?.caption ?? m.video?.caption ?? m.document?.caption ?? m.document?.filename ?? null
    let mediaUrl: string | null = null
    if (t.mediaKind && mirrorMedia) {
      try {
        const media = await evoGetMediaBase64({ instance, apiKey: token, messageId: m.id })
        if (media) {
          const buffer = Buffer.from(media.base64, 'base64')
          mediaUrl = await mirrorInboundMedia({
            storage: supabaseAdmin().storage,
            accountId: config.account_id,
            mediaId: m.id.replace(/[^A-Za-z0-9]/g, ''),
            downloadUrl: '',
            accessToken: '',
            mimeType: media.mimetype ?? t.mediaMime,
            fileSize: buffer.byteLength,
            fileName: t.mediaFileName ?? media.fileName,
            messageTimestamp: m.timestamp,
            download: async () => ({ buffer, contentType: media.mimetype ?? t.mediaMime ?? 'application/octet-stream' }),
          })
        }
      } catch (err) {
        console.warn('[evolution-webhook] falha ao baixar mídia:', err instanceof Error ? err.message : err)
      }
    }
    return {
      ...empty,
      contentText: caption ?? (mediaUrl ? null : `[${t.mediaKind ?? m.type} recebido]`),
      mediaUrl,
      mediaType: t.mediaMime,
    }
  }

  await processMessage(
    t.message,
    { profile: { name: t.contactName }, wa_id: t.phone },
    config.account_id,
    config.user_id,
    '',
    mirrorMedia,
    preParsed,
  )

  // Veio do link de WhatsApp da DM do Instagram: liga ao lead do comentário.
  if (t.message.type === 'text' && instagramHandleFromText(t.message.text?.body)) {
    try {
      const contact = await findExistingContact(supabaseAdmin(), config.account_id, t.phone)
      if (contact) await attachInstagramLead(supabaseAdmin(), config.account_id, contact.id, t.message.text?.body)
    } catch (err) {
      console.error('[evolution-webhook] falha ao ligar lead do Instagram:', err)
    }
  }

  // "SAIR", "PARAR"… tira o contato dos próximos disparos.
  if (t.message.type === 'text' && isOptOutText(t.message.text?.body)) {
    await tagOptOut(config, t.phone)
  }
}

/** Opções do último menu numerado que mandamos nesta conversa, se ele foi a última mensagem nossa. */
async function lastMenuOptions(conversationId: string): Promise<MenuOption[] | null> {
  const { data } = await supabaseAdmin()
    .from('messages')
    .select('content_type, interactive_payload, sender_type, created_at')
    .eq('conversation_id', conversationId)
    .in('sender_type', ['bot', 'agent'])
    .order('created_at', { ascending: false })
    .limit(1)
  const last = Array.isArray(data) ? data[0] : null
  if (!last || last.content_type !== 'interactive' || !last.interactive_payload) return null
  const p = last.interactive_payload as InteractiveMessagePayload
  if (p.kind === 'buttons') return p.buttons
  if (p.kind === 'list') return p.sections.flatMap((s) => s.rows)
  return null
}

async function tagOptOut(config: ConfigRow, phone: string) {
  try {
    const db = supabaseAdmin()
    const contact = await findExistingContact(db, config.account_id, phone)
    if (!contact) return
    const { tagIdByKey } = await resolveImportTagIds(db, {
      accountId: config.account_id,
      userId: config.user_id,
      tagNames: [OPT_OUT_TAG],
      canCreateTags: true,
      defaultColor: '#ef4444',
    })
    const tagId = tagIdByKey.get(OPT_OUT_TAG.toLowerCase())
    if (tagId) await addContactTagIfAbsent(db, { accountId: config.account_id, contactId: contact.id, tagId })
  } catch (err) {
    console.error('[evolution-webhook] falha ao marcar opt-out:', err)
  }
}

/**
 * Mensagem enviada pelo próprio celular do chip (alguém respondeu direto
 * no WhatsApp). Registra no histórico como resposta humana, se o CRM já
 * não a tiver registrado (mensagens enviadas pelo CRM também voltam aqui).
 */
async function recordOwnPhoneMessage(data: EvoMessageData, config: ConfigRow) {
  const id = data.key?.id
  const phone = phoneFromKey(data.key)
  if (!id || !phone) return
  // O CRM grava a mensagem que ele mesmo enviou logo depois do envio;
  // espera um pouco para não duplicar.
  await new Promise((r) => setTimeout(r, 8000))
  const db = supabaseAdmin()
  const { count } = await db.from('messages').select('id', { count: 'exact', head: true }).eq('message_id', id)
  if ((count ?? 0) > 0) return

  const t = translateUpsert({ ...data, key: { ...data.key, fromMe: false } })
  if (!t || t.message.type === 'reaction') return
  const contact = await findExistingContact(db, config.account_id, phone)
  if (!contact) return // conversa que não está no CRM: não cria contato a partir do celular
  const { data: conv } = await db
    .from('conversations')
    .select('id')
    .eq('account_id', config.account_id)
    .eq('contact_id', contact.id)
    .order('created_at', { ascending: true })
    .limit(1)
  const conversationId = Array.isArray(conv) ? conv[0]?.id : null
  if (!conversationId) return

  const text =
    t.message.text?.body ??
    t.message.image?.caption ??
    t.message.video?.caption ??
    t.message.document?.filename ??
    `[${t.message.type} enviado pelo celular]`
  const { error } = await db.from('messages').upsert(
    {
      conversation_id: conversationId,
      sender_type: 'agent',
      content_type: 'text',
      content_text: text,
      message_id: id,
      status: 'sent',
      created_at: new Date(Number(t.message.timestamp) * 1000).toISOString(),
    },
    { onConflict: 'conversation_id,message_id', ignoreDuplicates: true },
  )
  if (error) {
    console.error('[evolution-webhook] falha ao registrar mensagem do celular:', error.message)
    return
  }
  await db
    .from('conversations')
    .update({ last_message_text: text, last_message_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq('id', conversationId)
  // Humano respondeu pelo celular: pausa o fluxo ativo desse contato.
  await db
    .from('flow_runs')
    .update({ status: 'paused_by_agent', ended_at: new Date().toISOString(), end_reason: 'agent_replied' })
    .eq('account_id', config.account_id)
    .eq('contact_id', contact.id)
    .eq('status', 'active')
  // ...e a IA para de responder nessa conversa (volta com "Retomar IA").
  await db.from('conversations').update({ ai_autoreply_disabled: true }).eq('id', conversationId)
}

async function handleConnectionUpdate(data: unknown, config: ConfigRow, instance: string) {
  const d = (data ?? {}) as { state?: string; statusReason?: number }
  const state = d.state
  if (state !== 'open' && state !== 'close') return
  const connected = state === 'open'
  const wasConnected = config.status === 'connected'
  await supabaseAdmin()
    .from('whatsapp_config')
    .update({
      status: connected ? 'connected' : 'disconnected',
      ...(connected ? { connected_at: new Date().toISOString(), last_registration_error: null } : {}),
      ...(!connected ? { last_registration_error: 'WhatsApp desconectado do celular' } : {}),
      updated_at: new Date().toISOString(),
    })
    .eq('id', config.id)
  if (wasConnected && !connected) {
    await sendOpsAlert(
      `O WhatsApp (instância ${instance}) desconectou (código ${d.statusReason ?? '?'}). ` +
        'Abra Configurações → WhatsApp no CRM e leia o QR code de novo. Disparos ficam pausados até reconectar.',
    )
  }
}
