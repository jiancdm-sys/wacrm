// ============================================================
// Entrada de leads — um só caminho para formulário do Meta, landing
// page, comentário no Instagram e API.
//
//   1. registra o lead (tabela leads, sem duplicar por external_id)
//   2. com telefone: acha/cria o contato, completa nome/e-mail/empresa
//   3. etiquetas: "Lead" + origem + campanha (dispara automações de
//      "etiqueta adicionada")
//   4. cria o card no funil (1ª etapa do funil de leads), se ainda
//      não houver card aberto para o contato
//   5. manda a 1ª mensagem pelo WhatsApp usando um modelo salvo:
//      `primeira_mensagem_<origem>` ou, se não existir, `primeira_mensagem`.
//      {{1}} = primeiro nome. Quando o lead responde, a IA assume.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

import { findOrCreateContact, resolveAuditUserId } from '@/lib/api/v1/contacts'
import { resolveImportTagIds } from '@/lib/contacts/resolve-import-tags'
import { addContactTagAndDispatch } from '@/lib/contacts/tag-events'
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation'
import { sendMessageToConversation } from '@/lib/whatsapp/send-message'
import { sanitizePhoneForMeta, isValidE164 } from '@/lib/whatsapp/phone-utils'

export const LEAD_SOURCES = {
  meta_form: 'Formulário Meta',
  landing_page: 'Landing page',
  instagram_comment: 'Comentário Instagram',
  prospeccao: 'Prospecção',
  api: 'API',
} as const

export type LeadSource = keyof typeof LEAD_SOURCES | string

export interface LeadInput {
  source: LeadSource
  campaign?: string | null
  name?: string | null
  phone?: string | null
  email?: string | null
  company?: string | null
  instagram?: string | null
  /** Id externo (lead do Meta, comentário…) — evita duplicar. */
  externalId?: string | null
  tags?: string[]
  /** Modelo da 1ª mensagem; senão usa primeira_mensagem_<origem> / primeira_mensagem. */
  firstMessageTemplate?: string | null
  /** false = não manda a 1ª mensagem. */
  sendFirstMessage?: boolean
  payload?: unknown
}

export interface LeadResult {
  leadId: string
  duplicate: boolean
  contactId: string | null
  dealId: string | null
  firstMessage: 'sent' | 'skipped' | 'failed'
  firstMessageDetail?: string
}

export class LeadError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message)
    this.name = 'LeadError'
  }
}

function clean(v: unknown, max = 200): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim()
  return s ? s.slice(0, max) : null
}

/**
 * Telefone brasileiro em E.164. Aceita "(47) 99999-9999", "47999999999",
 * "+55 47 9...". Sem DDI e com 10–11 dígitos, assume Brasil (+55).
 */
export function normalizeBrazilPhone(raw: string | null | undefined): string | null {
  if (!raw) return null
  let d = raw.replace(/\D/g, '')
  if (!d) return null
  if (d.startsWith('00')) d = d.slice(2)
  if (d.length === 10 || d.length === 11) {
    if (d.startsWith('0')) d = d.slice(1)
    d = `55${d}`
  } else if (d.length === 12 && d.startsWith('0')) {
    d = `55${d.slice(1)}`
  }
  const e164 = sanitizePhoneForMeta(`+${d}`)
  return isValidE164(e164) ? e164 : null
}

export function firstName(name: string | null | undefined): string {
  const n = (name ?? '').trim().split(/\s+/)[0] ?? ''
  if (!n || /\d/.test(n)) return ''
  return n.charAt(0).toUpperCase() + n.slice(1).toLowerCase()
}

function sourceLabel(source: string): string {
  return (LEAD_SOURCES as Record<string, string>)[source] ?? source
}

export async function addTags(db: SupabaseClient, accountId: string, userId: string, contactId: string, names: string[]) {
  const wanted = [...new Set(names.map((n) => n.trim()).filter(Boolean))]
  if (wanted.length === 0) return
  const { tagIdByKey } = await resolveImportTagIds(db, { accountId, userId, tagNames: wanted, canCreateTags: true })
  for (const name of wanted) {
    const tagId = tagIdByKey.get(name.toLowerCase())
    if (!tagId) continue
    try {
      await addContactTagAndDispatch({ db, accountId, contactId, tagId })
    } catch (err) {
      console.error('[leads] falha ao etiquetar:', err)
    }
  }
}

/** Funil de leads: LEADS_PIPELINE_NAME, senão "Leads", senão o funil mais antigo. */
export async function ensureDeal(
  db: SupabaseClient,
  accountId: string,
  userId: string,
  contactId: string,
  title: string,
): Promise<string | null> {
  const { data: pipelines } = await db
    .from('pipelines')
    .select('id, name, created_at')
    .eq('account_id', accountId)
    .order('created_at', { ascending: true })
  const list = (pipelines ?? []) as { id: string; name: string }[]
  if (list.length === 0) return null
  const wanted = (process.env.LEADS_PIPELINE_NAME || 'Leads').toLowerCase()
  const pipeline = list.find((p) => p.name.trim().toLowerCase() === wanted) ?? list[0]

  const { data: open } = await db
    .from('deals')
    .select('id')
    .eq('account_id', accountId)
    .eq('pipeline_id', pipeline.id)
    .eq('contact_id', contactId)
    .eq('status', 'open')
    .limit(1)
  if (open && open.length > 0) return open[0].id as string

  const { data: stage } = await db
    .from('pipeline_stages')
    .select('id')
    .eq('pipeline_id', pipeline.id)
    .order('position', { ascending: true })
    .limit(1)
    .maybeSingle()
  if (!stage) return null

  const { data: currencyRow } = await db.from('accounts').select('default_currency').eq('id', accountId).maybeSingle()

  const { data: deal, error } = await db
    .from('deals')
    .insert({
      account_id: accountId,
      user_id: userId,
      pipeline_id: pipeline.id,
      stage_id: stage.id,
      contact_id: contactId,
      title: title.slice(0, 200),
      value: 0,
      currency: (currencyRow?.default_currency as string | undefined) ?? 'BRL',
      status: 'open',
    })
    .select('id')
    .single()
  if (error) {
    console.error('[leads] falha ao criar card no funil:', error.message)
    return null
  }
  return deal.id as string
}

async function pickTemplate(db: SupabaseClient, accountId: string, source: string, explicit?: string | null) {
  const names = explicit ? [explicit] : [`primeira_mensagem_${source}`, 'primeira_mensagem']
  for (const name of names) {
    const { data } = await db
      .from('message_templates')
      .select('name, language, status')
      .eq('account_id', accountId)
      .eq('name', name)
      .limit(1)
    const row = data?.[0]
    if (row && row.status === 'APPROVED') return row as { name: string; language: string }
  }
  return null
}

export async function intakeLead(db: SupabaseClient, accountId: string, input: LeadInput): Promise<LeadResult> {
  const source = clean(input.source, 40)
  if (!source) throw new LeadError("'source' é obrigatório")
  const name = clean(input.name)
  const email = clean(input.email)?.toLowerCase() ?? null
  const company = clean(input.company)
  const instagram = clean(input.instagram, 60)?.replace(/^@/, '') ?? null
  const campaign = clean(input.campaign, 120)
  const externalId = clean(input.externalId, 200)
  const phone = normalizeBrazilPhone(input.phone ?? null)

  if (!phone && !email && !instagram) {
    throw new LeadError('O lead precisa de telefone, e-mail ou @ do Instagram')
  }

  // 1. Dedupe por id externo.
  if (externalId) {
    const { data: existing } = await db
      .from('leads')
      .select('id, contact_id, deal_id, first_message_status')
      .eq('account_id', accountId)
      .eq('source', source)
      .eq('external_id', externalId)
      .maybeSingle()
    if (existing) {
      return {
        leadId: existing.id,
        duplicate: true,
        contactId: existing.contact_id,
        dealId: existing.deal_id,
        firstMessage: 'skipped',
        firstMessageDetail: 'lead já recebido antes',
      }
    }
  }

  const userId = await resolveAuditUserId(db, accountId)

  // 2. Contato (só com telefone: contacts.phone é obrigatório).
  let contactId: string | null = null
  let contactCreated = false
  if (phone) {
    const c = await findOrCreateContact(db, accountId, userId, { phone, name, email, company })
    contactId = c.id
    contactCreated = c.created
    if (!c.created) {
      // Completa só o que está vazio; nunca sobrescreve o que a equipe editou.
      const { data: cur } = await db.from('contacts').select('name, email, company, phone').eq('id', c.id).maybeSingle()
      const patch: Record<string, string> = {}
      if (name && (!cur?.name || cur.name === cur.phone)) patch.name = name
      if (email && !cur?.email) patch.email = email
      if (company && !cur?.company) patch.company = company
      if (Object.keys(patch).length > 0) await db.from('contacts').update(patch).eq('id', c.id)
    }
  }

  // Registra o lead antes do resto: se algo falhar depois, o lead não se perde.
  const { data: leadRow, error: leadErr } = await db
    .from('leads')
    .insert({
      account_id: accountId,
      contact_id: contactId,
      source,
      campaign,
      name,
      phone,
      email,
      instagram,
      external_id: externalId,
      payload: input.payload ?? null,
    })
    .select('id')
    .single()
  if (leadErr) {
    if (leadErr.code === '23505' && externalId) {
      return { leadId: '', duplicate: true, contactId, dealId: null, firstMessage: 'skipped', firstMessageDetail: 'duplicado' }
    }
    console.error('[leads] falha ao registrar lead:', leadErr.message)
    throw new LeadError('Falha ao registrar o lead', 500)
  }
  const leadId = leadRow.id as string

  if (!contactId) {
    await db.from('leads').update({ first_message_status: 'skipped', first_message_error: 'sem telefone' }).eq('id', leadId)
    return { leadId, duplicate: false, contactId: null, dealId: null, firstMessage: 'skipped', firstMessageDetail: 'sem telefone' }
  }

  // 3. Etiquetas.
  await addTags(db, accountId, userId, contactId, ['Lead', sourceLabel(source), ...(campaign ? [campaign] : []), ...(input.tags ?? [])])

  // 4. Funil.
  const dealTitle = `${name || company || phone} · ${sourceLabel(source)}${campaign ? ` · ${campaign}` : ''}`
  const dealId = await ensureDeal(db, accountId, userId, contactId, dealTitle)

  // 5. Primeira mensagem.
  let firstMessage: LeadResult['firstMessage'] = 'skipped'
  let detail: string | undefined
  if (input.sendFirstMessage === false) {
    detail = 'desligado na requisição'
  } else {
    const template = await pickTemplate(db, accountId, source, input.firstMessageTemplate)
    if (!template) {
      detail = `nenhum modelo aprovado "primeira_mensagem_${source}" ou "primeira_mensagem"`
    } else {
      try {
        // Contato antigo que já conversa com a gente não recebe "boas-vindas" de novo.
        const conv = await resolveConversationByPhone(db, accountId, phone!, name)
        const { count } = await db
          .from('messages')
          .select('id', { count: 'exact', head: true })
          .eq('conversation_id', conv.conversationId)
          .gte('created_at', new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString())
        if (!contactCreated && (count ?? 0) > 0) {
          detail = 'contato já tem conversa recente'
        } else {
          await sendMessageToConversation(db, accountId, {
            conversationId: conv.conversationId,
            messageType: 'template',
            templateName: template.name,
            templateLanguage: template.language,
            templateParams: [firstName(name) || 'tudo bem'],
          })
          firstMessage = 'sent'
        }
      } catch (err) {
        firstMessage = 'failed'
        detail = err instanceof Error ? err.message.slice(0, 300) : String(err)
        console.error('[leads] falha na 1ª mensagem:', detail)
      }
    }
  }
  await db
    .from('leads')
    .update({ deal_id: dealId, first_message_status: firstMessage, first_message_error: detail ?? null })
    .eq('id', leadId)

  return { leadId, duplicate: false, contactId, dealId, firstMessage, firstMessageDetail: detail }
}

/** Lê um corpo flexível (JSON de n8n, formulário de landing page, etc.). */
export function leadInputFromBody(body: Record<string, unknown>, defaults: Partial<LeadInput> = {}): LeadInput {
  const pick = (...keys: string[]) => {
    for (const k of keys) {
      const v = body[k]
      if (typeof v === 'string' && v.trim()) return v
      if (typeof v === 'number') return String(v)
    }
    return null
  }
  const tags = Array.isArray(body.tags)
    ? (body.tags as unknown[]).filter((t): t is string => typeof t === 'string')
    : typeof body.tags === 'string'
      ? body.tags.split(',')
      : undefined
  return {
    source: pick('source', 'origem') ?? defaults.source ?? 'api',
    campaign: pick('campaign', 'campanha', 'campaign_name', 'form_name', 'ad_name') ?? defaults.campaign ?? null,
    name: pick('name', 'nome', 'full_name', 'nome_completo'),
    phone: pick('phone', 'telefone', 'whatsapp', 'celular', 'phone_number'),
    email: pick('email', 'e-mail', 'e_mail'),
    company: pick('company', 'empresa', 'clinica', 'clínica', 'company_name'),
    instagram: pick('instagram', 'username', 'ig'),
    externalId: pick('external_id', 'lead_id', 'leadgen_id', 'id'),
    tags,
    firstMessageTemplate: pick('first_message_template', 'modelo'),
    sendFirstMessage: body.send_first_message === false ? false : undefined,
    payload: body,
  }
}

/** "@fulana" de uma mensagem "Oi! Vim pelo Instagram (@fulana) - PALAVRA". */
export function instagramHandleFromText(text: string | null | undefined): string | null {
  if (!text) return null
  const m = text.match(/vim\s+(?:pelo|do)\s+instagram\s*\(?@([A-Za-z0-9._]{1,30})\)?/i)
  return m ? m[1].toLowerCase() : null
}

/**
 * Quem comentou no Instagram e depois chamou no WhatsApp pelo link da DM:
 * liga o lead do comentário (sem telefone) ao contato do WhatsApp,
 * etiqueta e cria o card no funil. Não manda 1ª mensagem — a pessoa já
 * puxou conversa, então a IA responde normalmente.
 */
export async function attachInstagramLead(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  text: string | null | undefined,
): Promise<boolean> {
  const handle = instagramHandleFromText(text)
  if (!handle) return false
  const { data: rows } = await db
    .from('leads')
    .select('id, campaign, instagram')
    .eq('account_id', accountId)
    .eq('source', 'instagram_comment')
    .ilike('instagram', handle)
    .is('contact_id', null)
    .order('created_at', { ascending: false })
    .limit(1)
  const lead = rows?.[0] as { id: string; campaign: string | null } | undefined
  const userId = await resolveAuditUserId(db, accountId)
  await addTags(db, accountId, userId, contactId, [
    'Lead',
    LEAD_SOURCES.instagram_comment,
    ...(lead?.campaign ? [lead.campaign] : []),
  ])
  const { data: contact } = await db.from('contacts').select('name, phone').eq('id', contactId).maybeSingle()
  const dealId = await ensureDeal(
    db,
    accountId,
    userId,
    contactId,
    `${contact?.name || `@${handle}`} · ${LEAD_SOURCES.instagram_comment}${lead?.campaign ? ` · ${lead.campaign}` : ''}`,
  )
  if (lead) {
    await db
      .from('leads')
      .update({ contact_id: contactId, deal_id: dealId, phone: contact?.phone ?? null, first_message_status: 'skipped', first_message_error: 'lead chamou no WhatsApp' })
      .eq('id', lead.id)
  } else {
    // Chegou pelo link sem o comentário registrado: registra agora.
    await db.from('leads').insert({
      account_id: accountId,
      contact_id: contactId,
      deal_id: dealId,
      source: 'instagram_comment',
      instagram: handle,
      name: contact?.name ?? null,
      phone: contact?.phone ?? null,
      first_message_status: 'skipped',
      first_message_error: 'lead chamou no WhatsApp',
    })
  }
  if (contact && (!contact.name || contact.name === contact.phone)) {
    await db.from('contacts').update({ name: `@${handle}` }).eq('id', contactId)
  }
  return true
}

/**
 * Todo atendimento entra no funil: na primeira mensagem de um contato
 * (ou na primeira resposta dele a uma prospecção), garante a etiqueta
 * "Lead", um card aberto no funil de leads e um registro em `leads`.
 * Não cria nada se o contato já tem card aberto. Melhor esforço.
 */
export async function ensureLeadForConversation(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
): Promise<void> {
  try {
    const userId = await resolveAuditUserId(db, accountId)
    const { data: contact } = await db.from('contacts').select('name, phone, company').eq('id', contactId).maybeSingle()
    // Quem respondeu a uma prospecção já tem a etiqueta "Prospecção".
    const { data: tagRows } = await db
      .from('contact_tags')
      .select('tag:tags!inner(name)')
      .eq('contact_id', contactId)
    const tagNames = ((tagRows ?? []) as unknown as { tag: { name: string } | { name: string }[] }[])
      .map((r) => (Array.isArray(r.tag) ? r.tag[0]?.name : r.tag?.name))
      .filter(Boolean) as string[]
    const fromProspecting = tagNames.some((n) => /prospec/i.test(n))
    const source = fromProspecting ? 'prospeccao' : 'whatsapp'
    const label = fromProspecting ? 'Prospecção' : 'WhatsApp'

    await addTags(db, accountId, userId, contactId, ['Lead'])
    const dealId = await ensureDeal(
      db,
      accountId,
      userId,
      contactId,
      `${contact?.name || contact?.company || contact?.phone || 'Contato'} · ${label}`,
    )

    const { count } = await db
      .from('leads')
      .select('id', { count: 'exact', head: true })
      .eq('account_id', accountId)
      .eq('contact_id', contactId)
    if ((count ?? 0) === 0) {
      await db.from('leads').insert({
        account_id: accountId,
        contact_id: contactId,
        deal_id: dealId,
        source,
        name: contact?.name ?? null,
        phone: contact?.phone ?? null,
        first_message_status: 'skipped',
        first_message_error: 'contato iniciou a conversa',
      })
    }
  } catch (err) {
    console.error('[leads] falha ao colocar atendimento no funil:', err)
  }
}
