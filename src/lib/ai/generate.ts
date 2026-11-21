import {
  AiError,
  type AiConfig,
  type AiUsage,
  type ChatMessage,
  type GenerateResult,
} from './types'
import { HANDOFF_SENTINEL, aiRequestTimeoutMs } from './defaults'
import { generateOpenAi } from './providers/openai'
import { generateAnthropic } from './providers/anthropic'
import { loadAiFallbacks } from './fallback'

export interface GenerateArgs {
  config: AiConfig
  /** Fully-built system prompt (see `buildSystemPrompt`). */
  systemPrompt: string
  /** Recent conversation turns, oldest first. */
  messages: ChatMessage[]
  /** Tentar as APIs de reserva (AI_FALLBACK_n_*) se o provedor principal
   *  falhar. Padrão: true. O botão "Testar chave" desliga, senão uma
   *  chave inválida passaria no teste graças à reserva. */
  fallback?: boolean
}

/**
 * Generate the next reply from the account's configured provider.
 * Dispatches to the right adapter, then parses the handoff sentinel out
 * of the raw text. If the primary provider fails (créditos esgotados,
 * fora do ar, timeout...), tries each configured fallback API in order.
 * Throws the primary `AiError` when everything fails.
 */
export async function generateReply(args: GenerateArgs): Promise<GenerateResult> {
  const { config, systemPrompt, messages } = args
  const timeoutMs = aiRequestTimeoutMs()

  let primaryError: unknown
  try {
    const result = await callPrimary(config, { systemPrompt, messages, timeoutMs })
    return parseGeneration(result.text, result.usage)
  } catch (err) {
    if (args.fallback === false) throw err
    if (err instanceof AiError && err.code === 'unsupported_provider') throw err
    primaryError = err
  }

  const fallbacks = loadAiFallbacks()
  for (const fb of fallbacks) {
    try {
      const result = await generateOpenAi(
        { apiKey: fb.apiKey, model: fb.model, systemPrompt, messages, timeoutMs },
        { baseUrl: fb.baseUrl, label: fb.label },
      )
      console.warn(
        `[ai] provedor principal falhou (${errorSummary(primaryError)}); resposta gerada pela reserva ${fb.label} / ${fb.model}`,
      )
      return parseGeneration(result.text, result.usage)
    } catch (err) {
      console.warn(`[ai] reserva ${fb.label} / ${fb.model} também falhou: ${errorSummary(err)}`)
    }
  }

  throw primaryError
}

function errorSummary(err: unknown): string {
  if (err instanceof AiError) return `${err.code}: ${err.message}`
  return err instanceof Error ? err.message : String(err)
}

async function callPrimary(
  config: AiConfig,
  rest: { systemPrompt: string; messages: ChatMessage[]; timeoutMs: number },
): Promise<{ text: string; usage: AiUsage | null }> {
  const providerArgs = {
    apiKey: config.apiKey,
    model: config.model,
    ...rest,
  }

  let result: { text: string; usage: AiUsage | null }
  switch (config.provider) {
    case 'openai':
      result = await generateOpenAi(providerArgs)
      break
    case 'anthropic':
      result = await generateAnthropic(providerArgs)
      break
    default:
      throw new AiError(`Unsupported AI provider: ${config.provider}`, {
        code: 'unsupported_provider',
        status: 400,
      })
  }

  return result
}

/**
 * Split the raw model output into `{ text, handoff, usage }`. The
 * sentinel can appear alone or trailing a partial reply; either way we
 * treat the turn as a handoff and strip the marker from any remaining
 * text. `usage` is passed straight through (null when the provider
 * didn't report it).
 */
export function parseGeneration(
  raw: string,
  usage: AiUsage | null = null,
): GenerateResult {
  const handoff = raw.includes(HANDOFF_SENTINEL)
  // Marca invisível de agendamento: [[AGENDAR 2026-11-23 14:00]]
  const bookingMatch = raw.match(/\[\[\s*AGENDAR\s+(\d{4}-\d{2}-\d{2})[ T](\d{1,2}:\d{2})\s*\]\]/i)
  const booking = bookingMatch ? `${bookingMatch[1]} ${bookingMatch[2].padStart(5, '0')}` : null
  const cancelBooking = /\[\[\s*CANCELAR(?:_AGENDAMENTO)?\s*\]\]/i.test(raw)
  const text = raw
    .split(HANDOFF_SENTINEL)
    .join('')
    .replace(/\[\[\s*AGENDAR[^\]]*\]\]/gi, '')
    .replace(/\[\[\s*CANCELAR(?:_AGENDAMENTO)?\s*\]\]/gi, '')
    .trim()
  return { text, handoff, usage, booking, cancelBooking }
}
