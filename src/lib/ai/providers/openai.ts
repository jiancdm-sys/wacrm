import { AiError, type ProviderResult } from '../types'
import { MAX_OUTPUT_TOKENS } from '../defaults'
import {
  mergeConsecutive,
  normalizeUsage,
  providerHttpError,
  toNetworkError,
  type ProviderArgs,
} from './shared'

// OPENAI_BASE_URL permite usar qualquer API compatível com a da OpenAI
// (ex.: Google Gemini, que tem plano gratuito:
// https://generativelanguage.googleapis.com/v1beta/openai).
function envBaseUrl(): string {
  return (process.env.OPENAI_BASE_URL || '').replace(/\/+$/, '')
}

/** Modelos de "raciocínio" (Qwen3, DeepSeek R1...) em alguns provedores
 *  devolvem o pensamento em <think>...</think> antes da resposta. */
function stripThinking(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^[\s\S]*?<\/think>/i, '')
}

interface OpenAiResponse {
  choices?: { message?: { content?: string } }[]
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
  }
}

/**
 * Call OpenAI's Chat Completions endpoint with the caller's own key.
 * Returns the raw assistant text + token usage (handoff parsing happens
 * in `generateReply`).
 */
export async function generateOpenAi(
  args: ProviderArgs,
  opts: { baseUrl?: string; label?: string } = {},
): Promise<ProviderResult> {
  const { apiKey, model, systemPrompt, messages, timeoutMs } = args
  const CUSTOM_BASE = (opts.baseUrl ?? envBaseUrl()).replace(/\/+$/, '')
  const OPENAI_URL = CUSTOM_BASE
    ? `${CUSTOM_BASE}/chat/completions`
    : 'https://api.openai.com/v1/chat/completions'
  const label = opts.label ?? 'OpenAI'

  let res: Response
  try {
    res = await fetch(OPENAI_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          ...mergeConsecutive(messages),
        ],
        // APIs compatíveis nem sempre aceitam max_completion_tokens.
        ...(CUSTOM_BASE
          ? { max_tokens: MAX_OUTPUT_TOKENS }
          : { max_completion_tokens: MAX_OUTPUT_TOKENS }),
        // Gemini Flash: sem "raciocínio" interno, que consumiria o limite
        // de tokens da resposta (e deixa a resposta mais rápida). Os
        // modelos "lite" recusam o parâmetro (400 INVALID_ARGUMENT).
        ...(CUSTOM_BASE.includes('generativelanguage.googleapis.com') && !/lite/i.test(model)
          ? { reasoning_effort: 'none' }
          : {}),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    throw toNetworkError(err)
  }

  if (!res.ok) {
    throw await providerHttpError(label, res)
  }

  const data = (await res.json().catch(() => null)) as OpenAiResponse | null
  const raw = data?.choices?.[0]?.message?.content
  const text = typeof raw === 'string' ? stripThinking(raw).trim() : ''
  if (!text) {
    throw new AiError(`${label} returned an empty response.`, {
      code: 'empty_response',
    })
  }
  const usage = normalizeUsage({
    prompt: data?.usage?.prompt_tokens,
    completion: data?.usage?.completion_tokens,
    total: data?.usage?.total_tokens,
  })
  return { text, usage }
}
