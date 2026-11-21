/**
 * Evolution API (WhatsApp por QR code) — transporte alternativo à Cloud
 * API da Meta.
 *
 * Uma conta conectada por QR guarda em `whatsapp_config`:
 *   - phone_number_id = `evo:<instanceName>`  (marca o provedor)
 *   - access_token    = token da instância (criptografado, como o da Meta)
 *
 * As funções de envio em `meta-api.ts` olham o prefixo `evo:` e desviam
 * para cá. Assim inbox, fluxos, automações, IA e disparos funcionam sem
 * conhecer o provedor.
 *
 * Variáveis de ambiente:
 *   EVOLUTION_API_URL  — ex.: https://evo.exemplo.com (sem barra no fim)
 *   EVOLUTION_API_KEY  — chave global (AUTHENTICATION_API_KEY do servidor)
 */

export const EVOLUTION_PREFIX = 'evo:'

export function isEvolutionNumber(phoneNumberId: string | null | undefined): boolean {
  return typeof phoneNumberId === 'string' && phoneNumberId.startsWith(EVOLUTION_PREFIX)
}

export function evolutionInstanceName(phoneNumberId: string): string {
  return phoneNumberId.slice(EVOLUTION_PREFIX.length)
}

export function evolutionPhoneNumberId(instanceName: string): string {
  return `${EVOLUTION_PREFIX}${instanceName}`
}

export function evolutionBaseUrl(): string {
  const url = process.env.EVOLUTION_API_URL
  if (!url) throw new Error('EVOLUTION_API_URL não configurada no servidor.')
  return url.replace(/\/+$/, '')
}

function globalApiKey(): string {
  const key = process.env.EVOLUTION_API_KEY
  if (!key) throw new Error('EVOLUTION_API_KEY não configurada no servidor.')
  return key
}

export function isEvolutionConfigured(): boolean {
  return Boolean(process.env.EVOLUTION_API_URL && process.env.EVOLUTION_API_KEY)
}

async function evoFetch<T = unknown>(
  path: string,
  init: { method?: string; body?: unknown; apiKey?: string; timeoutMs?: number } = {},
): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), init.timeoutMs ?? 25_000)
  try {
    const res = await fetch(`${evolutionBaseUrl()}${path}`, {
      method: init.method ?? (init.body ? 'POST' : 'GET'),
      headers: {
        'Content-Type': 'application/json',
        apikey: init.apiKey || globalApiKey(),
      },
      body: init.body ? JSON.stringify(init.body) : undefined,
      signal: controller.signal,
      cache: 'no-store',
    })
    const text = await res.text()
    let data: unknown = null
    try {
      data = text ? JSON.parse(text) : null
    } catch {
      data = text
    }
    if (!res.ok) {
      throw new Error(`Evolution API ${res.status}: ${extractEvoError(data) ?? text.slice(0, 300)}`)
    }
    return data as T
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('Evolution API não respondeu a tempo (timeout).')
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

function extractEvoError(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null
  const d = data as { response?: { message?: unknown }; message?: unknown; error?: unknown }
  const msg = d.response?.message ?? d.message ?? d.error
  if (Array.isArray(msg)) return msg.map((m) => (typeof m === 'string' ? m : JSON.stringify(m))).join('; ')
  if (typeof msg === 'string') return msg
  return msg ? JSON.stringify(msg) : null
}

/** Só dígitos — o Evolution aceita o número com DDI, sem "+". */
export function evolutionNumber(to: string): string {
  return to.replace(/\D/g, '')
}

interface EvoSendResponse {
  key?: { id?: string; remoteJid?: string; fromMe?: boolean }
}

function messageIdFrom(data: EvoSendResponse): string {
  const id = data?.key?.id
  if (!id) throw new Error('Evolution API não devolveu o id da mensagem.')
  return id
}

/** Erro do Evolution que indica número sem WhatsApp. */
export function isNotOnWhatsAppError(message: string): boolean {
  return /exists["']?\s*:\s*false|not.*whatsapp|não.*whatsapp/i.test(message)
}

// ============================================================
// Envio
// ============================================================

export async function evoSendText(args: {
  instance: string
  apiKey: string
  to: string
  text: string
  quotedId?: string
}): Promise<{ messageId: string }> {
  const body: Record<string, unknown> = {
    number: evolutionNumber(args.to),
    text: args.text,
    // Mostra "digitando..." por um instante: deixa o envio mais humano.
    delay: Math.min(4000, 800 + args.text.length * 15),
    linkPreview: true,
  }
  if (args.quotedId) body.quoted = { key: { id: args.quotedId } }
  const data = await evoFetch<EvoSendResponse>(`/message/sendText/${encodeURIComponent(args.instance)}`, {
    body,
    apiKey: args.apiKey,
  })
  return { messageId: messageIdFrom(data) }
}

export async function evoSendMedia(args: {
  instance: string
  apiKey: string
  to: string
  kind: 'image' | 'video' | 'document' | 'audio'
  link: string
  caption?: string
  filename?: string
  quotedId?: string
}): Promise<{ messageId: string }> {
  const number = evolutionNumber(args.to)
  const quoted = args.quotedId ? { quoted: { key: { id: args.quotedId } } } : {}
  if (args.kind === 'audio') {
    const data = await evoFetch<EvoSendResponse>(
      `/message/sendWhatsAppAudio/${encodeURIComponent(args.instance)}`,
      { body: { number, audio: args.link, ...quoted }, apiKey: args.apiKey, timeoutMs: 60_000 },
    )
    return { messageId: messageIdFrom(data) }
  }
  const body: Record<string, unknown> = {
    number,
    mediatype: args.kind,
    media: args.link,
    ...quoted,
  }
  if (args.caption) body.caption = args.caption
  if (args.kind === 'document') body.fileName = args.filename || 'arquivo'
  const data = await evoFetch<EvoSendResponse>(`/message/sendMedia/${encodeURIComponent(args.instance)}`, {
    body,
    apiKey: args.apiKey,
    timeoutMs: 60_000,
  })
  return { messageId: messageIdFrom(data) }
}

export async function evoSendReaction(args: {
  instance: string
  apiKey: string
  to: string
  targetMessageId: string
  emoji: string
  targetFromMe: boolean
}): Promise<{ messageId: string }> {
  const data = await evoFetch<EvoSendResponse>(`/message/sendReaction/${encodeURIComponent(args.instance)}`, {
    body: {
      key: {
        remoteJid: `${evolutionNumber(args.to)}@s.whatsapp.net`,
        fromMe: args.targetFromMe,
        id: args.targetMessageId,
      },
      reaction: args.emoji,
    },
    apiKey: args.apiKey,
  })
  return { messageId: data?.key?.id ?? args.targetMessageId }
}

// ============================================================
// Botões e listas → menu numerado
// ============================================================
//
// Botões nativos não funcionam de forma confiável em contas conectadas
// por QR. Mandamos um menu numerado ("1 - Opção") e o webhook de
// entrada converte a resposta ("1", "opção") no id do botão — veja
// `matchNumberedMenuReply`.

export interface MenuOption {
  id: string
  title: string
  description?: string
}

export function renderNumberedMenu(args: {
  bodyText: string
  headerText?: string
  footerText?: string
  options: MenuOption[]
}): string {
  const parts: string[] = []
  if (args.headerText) parts.push(`*${args.headerText}*`)
  parts.push(args.bodyText)
  parts.push(
    args.options
      .map((o, i) => `*${i + 1}* - ${o.title}${o.description ? ` (${o.description})` : ''}`)
      .join('\n'),
  )
  parts.push('_Responda com o número da opção._')
  if (args.footerText) parts.push(`_${args.footerText}_`)
  return parts.join('\n\n')
}

function normalizeForMatch(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N} ]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Converte a resposta de texto a um menu numerado no id da opção.
 * Aceita "1", "1.", "opção 1", ou o título da opção. Null se não bater.
 */
export function matchNumberedMenuReply(text: string, options: MenuOption[]): MenuOption | null {
  const raw = text.trim()
  if (!raw || options.length === 0) return null
  const num = raw.match(/^\D{0,10}?(\d{1,2})\s*[.)\-]?\s*$/)
  if (num) {
    const idx = Number(num[1]) - 1
    if (idx >= 0 && idx < options.length) return options[idx]
  }
  const norm = normalizeForMatch(raw)
  if (!norm) return null
  const exact = options.find((o) => normalizeForMatch(o.title) === norm)
  if (exact) return exact
  // Começo do título ("quero agendar" → "Quero agendar uma call"), só se único.
  const partial = options.filter(
    (o) => norm.length >= 4 && normalizeForMatch(o.title).startsWith(norm),
  )
  return partial.length === 1 ? partial[0] : null
}

// ============================================================
// Instância / conexão
// ============================================================

export type EvoConnectionState = 'open' | 'connecting' | 'close' | 'unknown'

export interface EvoInstanceCreated {
  instanceName: string
  token: string
  qrBase64: string | null
}

const WEBHOOK_EVENTS = [
  'MESSAGES_UPSERT',
  'MESSAGES_UPDATE',
  'CONNECTION_UPDATE',
  'QRCODE_UPDATED',
]

export async function evoCreateInstance(args: {
  instanceName: string
  webhookUrl: string
}): Promise<EvoInstanceCreated> {
  const data = await evoFetch<{
    instance?: { instanceName?: string }
    hash?: string | { apikey?: string }
    qrcode?: { base64?: string }
  }>('/instance/create', {
    body: {
      instanceName: args.instanceName,
      integration: 'WHATSAPP-BAILEYS',
      qrcode: true,
      // Não sincroniza o histórico antigo do celular nem entra em grupos:
      // menos tráfego e menos dados guardados.
      groupsIgnore: true,
      alwaysOnline: false,
      readMessages: false,
      syncFullHistory: false,
      rejectCall: false,
      webhook: {
        url: args.webhookUrl,
        byEvents: false,
        base64: false,
        events: WEBHOOK_EVENTS,
      },
    },
    timeoutMs: 40_000,
  })
  const token = typeof data?.hash === 'string' ? data.hash : data?.hash?.apikey
  if (!token) throw new Error('Evolution API não devolveu o token da instância.')
  return {
    instanceName: data?.instance?.instanceName ?? args.instanceName,
    token,
    qrBase64: data?.qrcode?.base64 ?? null,
  }
}

export async function evoSetWebhook(args: { instance: string; webhookUrl: string }): Promise<void> {
  await evoFetch(`/webhook/set/${encodeURIComponent(args.instance)}`, {
    body: {
      webhook: {
        enabled: true,
        url: args.webhookUrl,
        byEvents: false,
        base64: false,
        events: WEBHOOK_EVENTS,
      },
    },
  })
}

/** Pede um QR code novo (ou devolve null se já está conectado). */
export async function evoConnect(instance: string): Promise<{ qrBase64: string | null; pairingCode: string | null }> {
  const data = await evoFetch<{ base64?: string; pairingCode?: string | null }>(
    `/instance/connect/${encodeURIComponent(instance)}`,
  )
  return { qrBase64: data?.base64 ?? null, pairingCode: data?.pairingCode ?? null }
}

export async function evoConnectionState(instance: string): Promise<EvoConnectionState> {
  const data = await evoFetch<{ instance?: { state?: string }; state?: string }>(
    `/instance/connectionState/${encodeURIComponent(instance)}`,
  )
  const state = data?.instance?.state ?? data?.state
  return state === 'open' || state === 'connecting' || state === 'close' ? state : 'unknown'
}

/** Número conectado na instância (dono), se disponível. */
export async function evoInstanceOwner(instance: string): Promise<string | null> {
  try {
    const data = await evoFetch<Array<{ name?: string; ownerJid?: string; owner?: string }>>(
      `/instance/fetchInstances?instanceName=${encodeURIComponent(instance)}`,
    )
    const row = Array.isArray(data) ? data[0] : null
    const jid = row?.ownerJid ?? row?.owner ?? null
    return jid ? jid.split('@')[0].split(':')[0] : null
  } catch {
    return null
  }
}

export async function evoLogout(instance: string): Promise<void> {
  await evoFetch(`/instance/logout/${encodeURIComponent(instance)}`, { method: 'DELETE' })
}

export async function evoDeleteInstance(instance: string): Promise<void> {
  await evoFetch(`/instance/delete/${encodeURIComponent(instance)}`, { method: 'DELETE' })
}

/** Confere quais números têm WhatsApp. Devolve o mapa número → existe. */
export async function evoCheckNumbers(args: {
  instance: string
  apiKey: string
  numbers: string[]
}): Promise<Map<string, boolean>> {
  const data = await evoFetch<Array<{ exists?: boolean; number?: string; jid?: string }>>(
    `/chat/whatsappNumbers/${encodeURIComponent(args.instance)}`,
    { body: { numbers: args.numbers.map(evolutionNumber) }, apiKey: args.apiKey },
  )
  const out = new Map<string, boolean>()
  for (const row of Array.isArray(data) ? data : []) {
    if (row.number) out.set(evolutionNumber(row.number), Boolean(row.exists))
  }
  return out
}

/** Baixa a mídia de uma mensagem recebida (base64). */
export async function evoGetMediaBase64(args: {
  instance: string
  apiKey: string
  messageId: string
}): Promise<{ base64: string; mimetype: string | null; fileName: string | null } | null> {
  const data = await evoFetch<{ base64?: string; mimetype?: string; fileName?: string }>(
    `/chat/getBase64FromMediaMessage/${encodeURIComponent(args.instance)}`,
    {
      body: { message: { key: { id: args.messageId } }, convertToMp4: false },
      apiKey: args.apiKey,
      timeoutMs: 45_000,
    },
  )
  if (!data?.base64) return null
  return { base64: data.base64, mimetype: data.mimetype ?? null, fileName: data.fileName ?? null }
}
