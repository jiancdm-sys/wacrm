// POST /api/public/lead-form?t=<LEAD_FORM_TOKEN>
//
// Formulário de landing page sem chave de API no navegador. Aceita JSON
// ou form-urlencoded/multipart. Proteções: token na URL, limite por IP,
// campo-isca "website" (robôs preenchem, humanos não veem) e só cria
// lead com telefone válido. Conta: LEAD_FORM_ACCOUNT_ID.
// Com `redirect` no corpo (form HTML comum), responde 303 para a página.
import { NextResponse } from 'next/server'
import { timingSafeEqual } from 'node:crypto'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { checkRateLimit } from '@/lib/rate-limit'
import { intakeLead, leadInputFromBody, normalizeBrazilPhone, LeadError } from '@/lib/leads/intake'

export const maxDuration = 60

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
}

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS })
}

function json(data: unknown, status = 200) {
  return NextResponse.json(data, { status, headers: CORS })
}

function safeRedirect(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null
  } catch {
    return null
  }
}

export async function POST(request: Request) {
  const token = process.env.LEAD_FORM_TOKEN
  const accountId = process.env.LEAD_FORM_ACCOUNT_ID
  if (!token || !accountId) return json({ error: 'Formulário não configurado' }, 503)
  const given = Buffer.from(new URL(request.url).searchParams.get('t') ?? '')
  const exp = Buffer.from(token)
  if (given.length !== exp.length || !timingSafeEqual(given, exp)) return json({ error: 'unauthorized' }, 401)

  const ip = (request.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || 'unknown'
  const limit = checkRateLimit(`lead-form:${ip}`, { limit: 5, windowMs: 10 * 60_000 })
  if (!limit.success) return json({ error: 'Muitas tentativas. Tente de novo em alguns minutos.' }, 429)

  let body: Record<string, unknown> = {}
  const type = request.headers.get('content-type') ?? ''
  try {
    if (type.includes('application/json')) {
      body = (await request.json()) as Record<string, unknown>
    } else {
      const fd = await request.formData()
      fd.forEach((v, k) => {
        if (typeof v === 'string') body[k] = v
      })
    }
  } catch {
    return json({ error: 'Corpo inválido' }, 400)
  }

  const redirect = safeRedirect(body.redirect)
  const done = (data: unknown, status = 200) =>
    redirect && status < 400 ? NextResponse.redirect(redirect, 303) : json(data, status)

  // Campo-isca: robô preencheu → finge sucesso e não grava nada.
  if (typeof body.website === 'string' && body.website.trim()) return done({ ok: true })

  const input = leadInputFromBody(body, { source: 'landing_page' })
  if (!normalizeBrazilPhone(input.phone)) return json({ error: 'Informe um WhatsApp válido com DDD.' }, 400)
  // Origem e modelo vêm do servidor, não do navegador.
  input.source = typeof body.source === 'string' && /^[a-z0-9_]{2,40}$/.test(body.source) ? body.source : 'landing_page'
  input.firstMessageTemplate = null
  input.externalId = null

  try {
    const result = await intakeLead(supabaseAdmin(), accountId, input)
    return done({ ok: true, lead_id: result.leadId })
  } catch (err) {
    if (err instanceof LeadError) return json({ error: err.message }, err.status)
    console.error('[lead-form] erro:', err)
    return json({ error: 'Erro ao enviar. Tente de novo.' }, 500)
  }
}
