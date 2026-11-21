import { supabaseAdmin } from './admin-client'
import { loadAiConfig } from './config'
import { buildConversationContext } from './context'
import { retrieveKnowledge } from './knowledge'
import { generateReply } from './generate'
import { buildSystemPrompt } from './defaults'
import { buildHandoffSummary } from './handoff'
import { logAiUsage } from './usage'
import { latestUserMessage } from './query'
import { engineSendText } from '@/lib/flows/meta-send'
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit'
import { sendOpsAlert } from '@/lib/alerts'
import { scheduleAppointment, cancelAppointment, formatBrasilia } from '@/lib/appointments/schedule'

interface DispatchArgs {
  /** Tenancy key — drives config, contact, and whatsapp_config lookups. */
  accountId: string
  conversationId: string
  contactId: string
  /** The account's WhatsApp config owner, used for the outbound send's
   *  audit columns (mirrors how the flow runner passes it through). */
  configOwnerUserId: string
}

type Db = ReturnType<typeof supabaseAdmin>
type Config = NonNullable<Awaited<ReturnType<typeof loadAiConfig>>>

const siteUrl = () => (process.env.NEXT_PUBLIC_SITE_URL || '').replace(/\/+$/, '')

/**
 * AI auto-reply for a freshly-arrived inbound message.
 *
 * Invoked from the WhatsApp webhook's `after()` block, only when no
 * deterministic flow consumed the message (flows win). It owns its
 * try/catch and NEVER throws.
 *
 * Como funciona:
 *   1. espera curta (junta mensagens digitadas em sequência);
 *   2. trava a conversa: só um processo de IA por conversa de cada vez —
 *      quem chega depois desiste, porque o ativo vai considerar a mensagem;
 *   3. gera a resposta e, ANTES de enviar, confere se o cliente mandou algo
 *      novo. Se mandou, a IA relê a conversa e decide: mantém a resposta
 *      ([[MANTER]]) ou escreve outra considerando o novo contexto;
 *   4. se chegar mensagem nova durante o envio, faz outra rodada.
 *
 * Eligibility gates (any → silent no-op): AI off / auto-reply disabled,
 * a human agent is assigned, auto-reply disabled for this conversation,
 * per-conversation cap reached, nothing to reply to.
 */
export async function dispatchInboundToAiReply(args: DispatchArgs): Promise<void> {
  const { accountId, conversationId } = args
  const db = supabaseAdmin()
  let lock: LockState = 'none'

  try {
    const config = await loadAiConfig(db, accountId)
    if (!config || !config.autoReplyEnabled) return

    // Deterministic, user-configured responders win over the LLM. If the
    // account has an active message-level automation, stand down to avoid
    // double-texting the customer.
    const { data: autoResponders } = await db
      .from('automations')
      .select('id')
      .eq('account_id', accountId)
      .eq('is_active', true)
      .in('trigger_type', ['new_message_received', 'keyword_match'])
      .limit(1)
    if (autoResponders && autoResponders.length > 0) return

    const debounceMs = Number(process.env.AI_DEBOUNCE_MS ?? (process.env.NODE_ENV === 'test' ? 0 : 4000))
    if (debounceMs > 0) await sleep(debounceMs)

    lock = await claimLock(db, conversationId)
    if (lock === 'busy') return

    // Até 3 rodadas: se o cliente escrever durante o envio, responde de novo.
    for (let round = 0; round < 3; round++) {
      const outcome = await replyRound(db, config, args)
      if (outcome !== 'sent') break
      if (!(await customerWroteAfterLastReply(db, conversationId))) break
    }
  } catch (err) {
    console.error('[ai auto-reply] dispatch failed:', err)
    // Sem resposta da IA o lead fica no vácuo: avisa a equipe para assumir.
    await sendOpsAlert(
      `A IA não conseguiu responder uma conversa (${err instanceof Error ? err.message : String(err)}). ` +
        `Responda manualmente pela Caixa de entrada: ${siteUrl()}/inbox?c=${conversationId}`,
    )
  } finally {
    if (lock === 'held') await releaseLock(db, conversationId)
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const LOCK_MS = 5 * 60 * 1000

type LockState = 'held' | 'busy' | 'none'

/**
 * Trava da conversa (conversations.ai_lock_until), expira sozinha em 5 min.
 * 'busy' = outro processo está respondendo; 'none' = trava indisponível
 * (migração pendente), segue sem trava.
 */
async function claimLock(db: Db, conversationId: string): Promise<LockState> {
  const now = new Date()
  try {
    const { data, error } = await db
      .from('conversations')
      .update({ ai_lock_until: new Date(now.getTime() + LOCK_MS).toISOString() })
      .eq('id', conversationId)
      .or(`ai_lock_until.is.null,ai_lock_until.lt.${now.toISOString()}`)
      .select('id')
    // Sem a coluna (migração pendente) ou banco simulado: segue sem trava.
    if (error || !Array.isArray(data)) return 'none'
    return data.length > 0 ? 'held' : 'busy'
  } catch {
    return 'none'
  }
}

async function releaseLock(db: Db, conversationId: string): Promise<void> {
  try {
    await db.from('conversations').update({ ai_lock_until: null }).eq('id', conversationId)
  } catch {
    // a trava expira sozinha
  }
}

/** Id da mensagem mais recente do cliente (null se não houver / sem acesso). */
async function latestCustomerMessageId(db: Db, conversationId: string): Promise<string | null> {
  try {
    const { data } = await db
      .from('messages')
      .select('id')
      .eq('conversation_id', conversationId)
      .eq('sender_type', 'customer')
      .order('created_at', { ascending: false })
      .limit(1)
    return (Array.isArray(data) && data[0]?.id) || null
  } catch {
    return null
  }
}

/** A última mensagem da conversa é do cliente (escreveu depois da nossa)? */
async function customerWroteAfterLastReply(db: Db, conversationId: string): Promise<boolean> {
  try {
    const { data } = await db
      .from('messages')
      .select('sender_type')
      .eq('conversation_id', conversationId)
      .order('created_at', { ascending: false })
      .limit(1)
    return Array.isArray(data) && data[0]?.sender_type === 'customer'
  } catch {
    return false
  }
}

export const KEEP_SENTINEL = '[[MANTER]]'

/** Instrução extra quando a resposta precisa ser revista por mensagens novas. */
export function revisionInstruction(previousDraft: string): string {
  return (
    '\n\nYou had already written the reply below, but the customer sent new messages before it was sent. ' +
    `If it still makes complete sense to send it exactly as it is, given the customer's latest messages, output exactly ${KEEP_SENTINEL} and nothing else. ` +
    'Otherwise, write a new reply that takes everything into account (same rules and markers as above).\n\n' +
    `Draft not sent yet:\n<<<\n${previousDraft}\n>>>`
  )
}

type Round = 'sent' | 'skipped'

async function replyRound(db: Db, config: Config, ids: DispatchArgs): Promise<Round> {
  const { accountId, conversationId, contactId, configOwnerUserId } = ids

  const { data: conv, error: convErr } = await db
    .from('conversations')
    .select('assigned_agent_id, ai_autoreply_disabled, ai_reply_count')
    .eq('id', conversationId)
    .maybeSingle()
  if (convErr || !conv) return 'skipped'
  if (conv.assigned_agent_id) return 'skipped' // a human owns this thread
  if (conv.ai_autoreply_disabled) return 'skipped' // handed off / turned off here
  // 0 = sem limite de respostas por conversa.
  if (config.autoReplyMaxPerConversation > 0 && conv.ai_reply_count >= config.autoReplyMaxPerConversation) {
    return 'skipped'
  }

  // Account-wide throttle on the shared BYO key.
  const acctLimit = checkRateLimit(`ai-autoreply:${accountId}`, RATE_LIMITS.aiAutoReplyAccount)
  if (!acctLimit.success) {
    console.warn(`[ai auto-reply] account ${accountId} hit the per-account rate limit — skipping this inbound.`)
    return 'skipped'
  }

  // Agendamentos deste contato: a IA precisa saber o que existe de fato.
  const { context: appointmentsContext, activeId } = await appointmentsForAi(db, accountId, contactId)

  const generate = async (previousDraft?: string) => {
    const messages = await buildConversationContext(db, conversationId)
    if (messages.length === 0) return null
    const knowledge = await retrieveKnowledge(db, accountId, config, latestUserMessage(messages))
    let systemPrompt = buildSystemPrompt({
      userPrompt: config.systemPrompt,
      mode: 'auto_reply',
      knowledge,
      appointmentsContext,
    })
    if (previousDraft) systemPrompt += revisionInstruction(previousDraft)
    const result = await generateReply({ config, systemPrompt, messages })
    // Fire-and-forget: never adds latency; logAiUsage swallows its errors.
    void logAiUsage(db, {
      accountId,
      conversationId,
      mode: 'auto_reply',
      provider: config.provider,
      model: config.model,
      usage: result.usage,
    })
    return { result, messages }
  }

  // 1ª versão, lembrando qual mensagem do cliente ela considerou.
  let considered = await latestCustomerMessageId(db, conversationId)
  let gen = await generate()
  if (!gen) return 'skipped'
  let draft = gen.result

  // Antes de enviar: o cliente mandou algo novo? Revisa (até 3 vezes).
  for (let i = 0; i < 3; i++) {
    const latest = await latestCustomerMessageId(db, conversationId)
    if (!latest || latest === considered) break
    considered = latest
    const revised = await generate(draft.text)
    if (!revised) break
    gen = revised
    const keep = revised.result.text.includes(KEEP_SENTINEL)
    if (!keep) draft = revised.result
  }

  const { text, handoff, booking, cancelBooking } = draft

  if (handoff || !text) {
    // The model can't (or shouldn't) answer — pause the bot here, route to
    // the handoff agent (if configured) and leave an internal note.
    const summary = buildHandoffSummary({ messages: gen.messages, replyCount: conv.ai_reply_count ?? 0 })
    const update: Record<string, unknown> = { ai_autoreply_disabled: true, ai_handoff_summary: summary }
    if (config.handoffAgentId && !conv.assigned_agent_id) update.assigned_agent_id = config.handoffAgentId
    await db.from('conversations').update(update).eq('id', conversationId)
    return 'skipped'
  }

  // Atomically claim a reply slot (cap check + increment in one UPDATE).
  const { data: claimed, error: claimErr } = await db.rpc('claim_ai_reply_slot', {
    conversation_id: conversationId,
    max_replies: config.autoReplyMaxPerConversation,
  })
  if (claimErr) {
    // Almost always a deploy issue (RPC not executable / migration missing).
    console.error('[ai auto-reply] claim_ai_reply_slot failed:', claimErr)
    return 'skipped'
  }
  if (claimed !== true) return 'skipped' // lost the per-conversation cap race

  await engineSendText({
    accountId,
    userId: configOwnerUserId,
    conversationId,
    contactId,
    text,
    aiGenerated: true,
  })

  // A IA confirmou o cancelamento pedido pelo lead.
  if (cancelBooking && activeId && !booking) {
    const r = await cancelAppointment(db, { accountId, appointmentId: activeId, notify: false })
    await sendOpsAlert(
      r.ok
        ? `❌ Diagnóstico cancelado a pedido do lead (pela IA). Conversa: ${siteUrl()}/inbox?c=${conversationId}`
        : `A IA tentou cancelar um diagnóstico mas falhou: ${r.error}`,
    )
  }

  // A IA fechou dia e hora: agenda, cria o Meet e manda a confirmação.
  if (booking) {
    await scheduleAppointment(db, { accountId, contactId, conversationId, configOwnerUserId, localDateTime: booking })
  }
  return 'sent'
}

/** Texto com os agendamentos do contato (ativos e cancelados recentes) para a IA. */
async function appointmentsForAi(
  db: Db,
  accountId: string,
  contactId: string,
): Promise<{ context: string; activeId: string | null }> {
  try {
    return await loadAppointmentsForAi(db, accountId, contactId)
  } catch (err) {
    // Sem a lista de agendamentos a IA ainda responde; só não sabe da agenda.
    console.warn('[ai auto-reply] agendamentos indisponíveis:', err instanceof Error ? err.message : err)
    return { context: '', activeId: null }
  }
}

async function loadAppointmentsForAi(
  db: Db,
  accountId: string,
  contactId: string,
): Promise<{ context: string; activeId: string | null }> {
  const since = new Date(Date.now() - 14 * 24 * 3600 * 1000).toISOString()
  const { data } = await db
    .from('appointments')
    .select('id, starts_at, status')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .gte('starts_at', since)
    .order('starts_at', { ascending: true })
  const rows = (data ?? []) as { id: string; starts_at: string; status: string }[]
  const now = Date.now()
  const active = rows.find((r) => r.status === 'scheduled' && new Date(r.starts_at).getTime() > now) ?? null
  const label: Record<string, string> = {
    scheduled: 'ATIVO',
    cancelled: 'cancelado',
    rescheduled: 'remarcado (substituído)',
    done: 'realizado',
  }
  const lines = rows.map((r) => `- ${formatBrasilia(new Date(r.starts_at))}: ${label[r.status] ?? r.status}`)
  const context = lines.length
    ? [
        ...lines,
        active
          ? `Agendamento ativo agora: ${formatBrasilia(new Date(active.starts_at))}.`
          : 'Não há nenhum agendamento ativo agora.',
      ].join('\n')
    : 'Nenhum agendamento com este contato. Não há nenhum agendamento ativo agora.'
  return { context, activeId: active?.id ?? null }
}
