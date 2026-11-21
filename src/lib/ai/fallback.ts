// ============================================================
// APIs de reserva (fallback) para quando o provedor principal falha
// (ex.: créditos do Gemini acabaram → 429/403). Todas precisam ser
// compatíveis com a API da OpenAI (Groq, Mistral, OpenRouter, Cerebras,
// NVIDIA NIM...). Lista de opções gratuitas:
// https://github.com/open-free-llm-api/awesome-freellm-apis
//
// Configuração por variáveis de ambiente, tentadas em ordem (1 a 5):
//   AI_FALLBACK_1_URL=https://api.groq.com/openai/v1
//   AI_FALLBACK_1_KEY=gsk_...
//   AI_FALLBACK_1_MODEL=llama-3.3-70b-versatile
// ============================================================

export interface AiFallback {
  /** Nome curto para logs (ex.: "api.groq.com"). */
  label: string
  baseUrl: string
  apiKey: string
  model: string
}

const MAX_FALLBACKS = 5

export function loadAiFallbacks(env: Record<string, string | undefined> = process.env): AiFallback[] {
  const out: AiFallback[] = []
  for (let i = 1; i <= MAX_FALLBACKS; i++) {
    const baseUrl = (env[`AI_FALLBACK_${i}_URL`] || '').trim().replace(/\/+$/, '')
    const apiKey = (env[`AI_FALLBACK_${i}_KEY`] || '').trim()
    const model = (env[`AI_FALLBACK_${i}_MODEL`] || '').trim()
    if (!baseUrl || !apiKey || !model) continue
    let label = baseUrl
    try {
      label = new URL(baseUrl).host
    } catch {
      // URL inválida: mantém o texto cru no log.
    }
    out.push({ label, baseUrl, apiKey, model })
  }
  return out
}
