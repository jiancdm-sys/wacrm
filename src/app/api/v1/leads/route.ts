// POST /api/v1/leads  (escopo contacts:write)
//
// Entrada de leads para integrações: n8n (formulário do Meta), robô de
// comentários do Instagram, landing pages com backend próprio.
// Corpo flexível — veja leadInputFromBody. Ex.:
//   { "source": "meta_form", "campaign": "Black Friday", "name": "Ana",
//     "phone": "(47) 99999-0000", "email": "ana@x.com", "external_id": "<leadgen_id>" }
import { after } from 'next/server'
import { requireApiKey } from '@/lib/auth/api-context'
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond'
import { intakeLead, leadInputFromBody, LeadError } from '@/lib/leads/intake'

export const maxDuration = 60

export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'contacts:write')
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object') return fail('bad_request', 'Corpo JSON inválido', 400)

    const input = leadInputFromBody(body)
    // ?async=1 responde na hora e processa depois (útil para webhooks com timeout curto).
    if (new URL(request.url).searchParams.get('async') === '1') {
      after(async () => {
        try {
          await intakeLead(ctx.supabase, ctx.accountId, input)
        } catch (err) {
          console.error('[api/v1/leads] async intake falhou:', err)
        }
      })
      return ok({ accepted: true }, 202)
    }
    const result = await intakeLead(ctx.supabase, ctx.accountId, input)
    return ok(result, result.duplicate ? 200 : 201)
  } catch (err) {
    if (err instanceof LeadError) return fail(err.status === 500 ? 'internal' : 'bad_request', err.message, err.status)
    return toApiErrorResponse(err)
  }
}
