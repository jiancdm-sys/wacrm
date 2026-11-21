// Tradução dos eventos de webhook do Evolution API (Baileys) para o
// formato que `processMessage` (lib/whatsapp/inbound.ts) já entende.
// Funções puras: testáveis sem banco nem rede.

import type { WhatsAppMessage } from './inbound'

export interface EvoKey {
  remoteJid?: string
  remoteJidAlt?: string
  senderPn?: string
  participant?: string
  fromMe?: boolean
  id?: string
}

export interface EvoMessageData {
  key?: EvoKey
  pushName?: string
  message?: Record<string, unknown> | null
  messageType?: string
  messageTimestamp?: number | string | { low?: number }
  contextInfo?: { stanzaId?: string } | null
}

export interface EvoWebhookBody {
  event?: string
  instance?: string
  data?: unknown
  apikey?: string
  sender?: string
}

/** "messages.upsert" e "MESSAGES_UPSERT" → "messages.upsert" */
export function normalizeEvent(event: string | undefined): string {
  return (event ?? '').toLowerCase().replace(/_/g, '.')
}

/**
 * Número de telefone (só dígitos) de quem conversa com a gente.
 * Ignora grupos, status e canais. Contas novas do WhatsApp usam "@lid"
 * (id anônimo); nesse caso o número real vem em senderPn/remoteJidAlt.
 */
export function phoneFromKey(key: EvoKey | undefined): string | null {
  if (!key?.remoteJid) return null
  const jid = key.remoteJid
  if (jid.endsWith('@g.us') || jid === 'status@broadcast' || jid.endsWith('@newsletter') || jid.endsWith('@broadcast')) {
    return null
  }
  let phoneJid: string | undefined = jid
  if (jid.endsWith('@lid')) {
    phoneJid = [key.senderPn, key.remoteJidAlt].find((j) => typeof j === 'string' && j.includes('@s.whatsapp.net'))
  }
  if (!phoneJid) return null
  const digits = phoneJid.split('@')[0].split(':')[0].replace(/\D/g, '')
  return digits.length >= 8 ? digits : null
}

function epochSeconds(ts: EvoMessageData['messageTimestamp']): string {
  if (typeof ts === 'number') return String(ts)
  if (typeof ts === 'string' && /^\d+$/.test(ts)) return ts
  if (ts && typeof ts === 'object' && typeof ts.low === 'number') return String(ts.low)
  return String(Math.floor(Date.now() / 1000))
}

type Msg = Record<string, unknown>
function obj(v: unknown): Msg | null {
  return v && typeof v === 'object' ? (v as Msg) : null
}
function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined
}

/** Desembrulha mensagens temporárias / "ver uma vez" / documento com legenda. */
function unwrap(message: Msg | null): Msg | null {
  let m = message
  for (let i = 0; i < 4 && m; i++) {
    const inner =
      obj(m.ephemeralMessage)?.message ??
      obj(m.viewOnceMessage)?.message ??
      obj(m.viewOnceMessageV2)?.message ??
      obj(m.viewOnceMessageV2Extension)?.message ??
      obj(m.documentWithCaptionMessage)?.message ??
      obj(m.editedMessage)?.message
    if (!inner) break
    m = obj(inner)
  }
  return m
}

export interface TranslatedInbound {
  message: WhatsAppMessage
  contactName: string
  phone: string
  /** Tipo de mídia que precisa ser baixada pelo Evolution, se houver. */
  mediaKind: 'image' | 'video' | 'document' | 'audio' | 'sticker' | null
  mediaMime: string | null
  mediaFileName: string | null
}

/**
 * Converte `data` de um evento messages.upsert. Null para o que não deve
 * virar mensagem no CRM (grupos, status, protocolo, mensagens nossas).
 */
export function translateUpsert(data: EvoMessageData): TranslatedInbound | null {
  const key = data.key
  if (!key?.id || key.fromMe) return null
  const phone = phoneFromKey(key)
  if (!phone) return null

  const m = unwrap(obj(data.message))
  if (!m) return null
  // Mensagens de protocolo (apagar, sincronização, chaves) não são conversa.
  if (m.protocolMessage || m.senderKeyDistributionMessage && Object.keys(m).length === 1) return null

  const base: WhatsAppMessage = {
    id: key.id,
    from: phone,
    timestamp: epochSeconds(data.messageTimestamp),
    type: 'text',
  }
  const contextId =
    str(data.contextInfo?.stanzaId) ??
    str(obj(obj(m.extendedTextMessage)?.contextInfo)?.stanzaId)
  if (contextId) base.context = { id: contextId }

  const out = (message: WhatsAppMessage, extra: Partial<TranslatedInbound> = {}): TranslatedInbound => ({
    message,
    contactName: data.pushName || phone,
    phone,
    mediaKind: null,
    mediaMime: null,
    mediaFileName: null,
    ...extra,
  })

  const text = str(m.conversation) ?? str(obj(m.extendedTextMessage)?.text)
  if (text) return out({ ...base, type: 'text', text: { body: text } })

  const image = obj(m.imageMessage)
  if (image) {
    return out(
      { ...base, type: 'image', image: { id: key.id, mime_type: str(image.mimetype) ?? 'image/jpeg', caption: str(image.caption) } },
      { mediaKind: 'image', mediaMime: str(image.mimetype) ?? 'image/jpeg' },
    )
  }
  const video = obj(m.videoMessage)
  if (video) {
    return out(
      { ...base, type: 'video', video: { id: key.id, mime_type: str(video.mimetype) ?? 'video/mp4', caption: str(video.caption) } },
      { mediaKind: 'video', mediaMime: str(video.mimetype) ?? 'video/mp4' },
    )
  }
  const audio = obj(m.audioMessage)
  if (audio) {
    return out(
      { ...base, type: 'audio', audio: { id: key.id, mime_type: str(audio.mimetype) ?? 'audio/ogg' } },
      { mediaKind: 'audio', mediaMime: str(audio.mimetype) ?? 'audio/ogg' },
    )
  }
  const doc = obj(m.documentMessage)
  if (doc) {
    return out(
      {
        ...base,
        type: 'document',
        document: { id: key.id, mime_type: str(doc.mimetype) ?? 'application/octet-stream', filename: str(doc.fileName), caption: str(doc.caption) },
      },
      { mediaKind: 'document', mediaMime: str(doc.mimetype) ?? 'application/octet-stream', mediaFileName: str(doc.fileName) ?? null },
    )
  }
  const sticker = obj(m.stickerMessage)
  if (sticker) {
    return out(
      { ...base, type: 'sticker', sticker: { id: key.id, mime_type: str(sticker.mimetype) ?? 'image/webp' } },
      { mediaKind: 'sticker', mediaMime: str(sticker.mimetype) ?? 'image/webp' },
    )
  }
  const loc = obj(m.locationMessage) ?? obj(m.liveLocationMessage)
  if (loc) {
    return out({
      ...base,
      type: 'location',
      location: {
        latitude: Number(loc.degreesLatitude ?? 0),
        longitude: Number(loc.degreesLongitude ?? 0),
        name: str(loc.name),
        address: str(loc.address),
      },
    })
  }
  const reaction = obj(m.reactionMessage)
  if (reaction) {
    const target = str(obj(reaction.key)?.id)
    if (!target) return null
    return out({ ...base, type: 'reaction', reaction: { message_id: target, emoji: str(reaction.text) ?? '' } })
  }
  // Respostas a botões/listas nativos (raro por QR, mas o WhatsApp Business ainda manda).
  const btn = obj(m.buttonsResponseMessage)
  if (btn) {
    const id = str(btn.selectedButtonId)
    const title = str(btn.selectedDisplayText) ?? id
    return out({ ...base, type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: id ?? title ?? '', title: title ?? '' } } })
  }
  const list = obj(m.listResponseMessage)
  if (list) {
    const id = str(obj(list.singleSelectReply)?.selectedRowId)
    const title = str(list.title) ?? id
    return out({ ...base, type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: id ?? title ?? '', title: title ?? '' } } })
  }
  const contact = obj(m.contactMessage)
  if (contact) {
    return out({ ...base, type: 'text', text: { body: `[Contato] ${str(contact.displayName) ?? ''}`.trim() } })
  }
  return out({ ...base, type: 'text', text: { body: `[Mensagem não suportada: ${data.messageType ?? Object.keys(m)[0] ?? '?'}]` } })
}

/** Status do Baileys → status do CRM (mesma escada da Meta). */
export function mapEvoStatus(status: unknown): 'sent' | 'delivered' | 'read' | 'failed' | null {
  const s = String(status ?? '').toUpperCase()
  if (s === 'SERVER_ACK' || s === '2') return 'sent'
  if (s === 'DELIVERY_ACK' || s === '3') return 'delivered'
  if (s === 'READ' || s === 'PLAYED' || s === '4' || s === '5') return 'read'
  if (s === 'ERROR' || s === '0') return 'failed'
  return null
}

export interface EvoStatusUpdate {
  messageId: string
  status: 'sent' | 'delivered' | 'read' | 'failed'
  phone: string | null
}

export function translateStatusUpdates(data: unknown): EvoStatusUpdate[] {
  const rows = Array.isArray(data) ? data : [data]
  const out: EvoStatusUpdate[] = []
  for (const r of rows) {
    const row = obj(r)
    if (!row) continue
    const key = obj(row.key) as EvoKey | null
    const fromMe = row.fromMe ?? key?.fromMe
    if (fromMe === false) continue // só nos interessam as mensagens que enviamos
    const messageId = str(row.keyId) ?? str(key?.id) ?? str(row.messageId)
    const status = mapEvoStatus(row.status ?? obj(row.update)?.status)
    if (!messageId || !status) continue
    out.push({
      messageId,
      status,
      phone: phoneFromKey({ remoteJid: str(row.remoteJid) ?? key?.remoteJid }),
    })
  }
  return out
}

/** Palavras que tiram o contato das listas de disparo. */
export function isOptOutText(text: string | null | undefined): boolean {
  if (!text) return false
  const t = text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[!.]+$/, '')
  return /^(sair|parar|pare|stop|cancelar|descadastrar|remover|nao quero mais|nao tenho interesse|me tira da lista)$/.test(t)
}

/** Etiqueta que tira o contato dos disparos. */
export const OPT_OUT_TAG = 'Não perturbe'
