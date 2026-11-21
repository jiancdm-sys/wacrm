import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { generateReply, parseGeneration } from './generate'
import { AiError, type AiConfig } from './types'

function config(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    apiKey: 'sk-test',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: false,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  }
}

function okResponse(json: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => json,
  } as unknown as Response
}

function errResponse(status: number, json: unknown): Response {
  return {
    ok: false,
    status,
    json: async () => json,
  } as unknown as Response
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn())
})
afterEach(() => vi.unstubAllGlobals())

describe('parseGeneration', () => {
  it('returns text with no handoff', () => {
    expect(parseGeneration('Hello there')).toEqual({
      text: 'Hello there',
      booking: null,
      cancelBooking: false,
      handoff: false,
      usage: null,
    })
  })

  it('detects + strips the handoff sentinel', () => {
    expect(parseGeneration('[[HANDOFF]]')).toEqual({
      text: '',
      booking: null,
      cancelBooking: false,
      handoff: true,
      usage: null,
    })
    expect(parseGeneration('Let me get a human [[HANDOFF]]')).toEqual({
      text: 'Let me get a human',
      booking: null,
      cancelBooking: false,
      handoff: true,
      usage: null,
    })
  })

  it('passes usage straight through', () => {
    const usage = { promptTokens: 10, completionTokens: 5, totalTokens: 15 }
    expect(parseGeneration('Hi', usage)).toEqual({
      text: 'Hi',
      booking: null,
      cancelBooking: false,
      handoff: false,
      usage,
    })
  })
})

describe('generateReply — OpenAI', () => {
  it('calls the chat completions endpoint and returns the reply', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      okResponse({
        choices: [{ message: { content: 'Sure — happy to help!' } }],
        usage: { prompt_tokens: 42, completion_tokens: 8, total_tokens: 50 },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const res = await generateReply({
      config: config({ provider: 'openai' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })

    expect(res).toEqual({
      text: 'Sure — happy to help!',
      booking: null,
      cancelBooking: false,
      handoff: false,
      usage: { promptTokens: 42, completionTokens: 8, totalTokens: 50 },
    })
    const [url, opts] = fetchMock.mock.calls[0]
    expect(url).toContain('api.openai.com')
    expect(opts.headers.Authorization).toBe('Bearer sk-test')
  })

  it('maps a 401 to an invalid_key AiError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        errResponse(401, { error: { message: 'Incorrect API key' } }),
      ),
    )

    await expect(
      generateReply({
        config: config(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    ).rejects.toMatchObject({ code: 'invalid_key', status: 401 })
  })

  it('throws on an empty completion', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(okResponse({ choices: [{ message: { content: '' } }] })),
    )
    await expect(
      generateReply({
        config: config(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    ).rejects.toBeInstanceOf(AiError)
  })
})

describe('generateReply — Anthropic', () => {
  it('calls the messages endpoint with the version header and parses text blocks', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      okResponse({
        content: [{ type: 'text', text: 'Hi there!' }],
        usage: { input_tokens: 30, output_tokens: 6 },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const res = await generateReply({
      config: config({ provider: 'anthropic', apiKey: 'sk-ant-x' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hello' }],
    })

    // Anthropic reports input/output only — total is summed by normalizeUsage.
    expect(res).toEqual({
      text: 'Hi there!',
      booking: null,
      cancelBooking: false,
      handoff: false,
      usage: { promptTokens: 30, completionTokens: 6, totalTokens: 36 },
    })
    const [url, opts] = fetchMock.mock.calls[0]
    expect(url).toContain('api.anthropic.com')
    expect(opts.headers['x-api-key']).toBe('sk-ant-x')
    expect(opts.headers['anthropic-version']).toBeTruthy()
  })

  it('detects handoff in the model output', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        okResponse({ content: [{ type: 'text', text: '[[HANDOFF]]' }] }),
      ),
    )
    const res = await generateReply({
      config: config({ provider: 'anthropic' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'I want to speak to a person' }],
    })
    expect(res.handoff).toBe(true)
    expect(res.text).toBe('')
  })

  it('drops a leading assistant turn so the payload starts on the customer', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(okResponse({ content: [{ type: 'text', text: 'ok' }] }))
    vi.stubGlobal('fetch', fetchMock)

    await generateReply({
      config: config({ provider: 'anthropic' }),
      systemPrompt: 'sys',
      messages: [
        { role: 'assistant', content: 'Welcome!' },
        { role: 'user', content: 'Hi' },
      ],
    })

    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.messages[0].role).toBe('user')
    expect(body.messages).toHaveLength(1)
  })
})

describe('generateReply — APIs de reserva', () => {
  const FB = {
    AI_FALLBACK_1_URL: 'https://api.groq.com/openai/v1/',
    AI_FALLBACK_1_KEY: 'gsk-test',
    AI_FALLBACK_1_MODEL: 'llama-test',
    AI_FALLBACK_2_URL: 'https://api.mistral.ai/v1',
    AI_FALLBACK_2_KEY: 'mi-test',
    AI_FALLBACK_2_MODEL: 'mistral-test',
  }
  beforeEach(() => {
    for (const [k, v] of Object.entries(FB)) vi.stubEnv(k, v)
  })
  afterEach(() => vi.unstubAllEnvs())

  const ok = (text: string) => okResponse({ choices: [{ message: { content: text } }] })
  const quota = () => errResponse(429, { error: { message: 'RESOURCE_EXHAUSTED' } })

  it('usa a primeira reserva quando o principal estoura a cota', async () => {
    const f = vi.mocked(fetch)
    f.mockResolvedValueOnce(quota()).mockResolvedValueOnce(ok('Olá!'))
    const r = await generateReply({ config: config(), systemPrompt: 's', messages: [{ role: 'user', content: 'oi' }] })
    expect(r.text).toBe('Olá!')
    expect(f.mock.calls[1][0]).toBe('https://api.groq.com/openai/v1/chat/completions')
    const body = JSON.parse((f.mock.calls[1][1] as RequestInit).body as string)
    expect(body.model).toBe('llama-test')
    expect((f.mock.calls[1][1] as RequestInit).headers).toMatchObject({ Authorization: 'Bearer gsk-test' })
  })

  it('passa para a segunda reserva se a primeira também falhar', async () => {
    const f = vi.mocked(fetch)
    f.mockResolvedValueOnce(quota()).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(ok('Oi [[HANDOFF]]'))
    const r = await generateReply({ config: config(), systemPrompt: 's', messages: [{ role: 'user', content: 'oi' }] })
    expect(r).toMatchObject({ text: 'Oi', handoff: true })
    expect(f.mock.calls[2][0]).toBe('https://api.mistral.ai/v1/chat/completions')
  })

  it('lança o erro do principal quando tudo falha', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(quota()).mockResolvedValue(errResponse(500, {}))
    await expect(
      generateReply({ config: config(), systemPrompt: 's', messages: [{ role: 'user', content: 'oi' }] }),
    ).rejects.toMatchObject({ code: 'rate_limited' })
  })

  it('não usa reserva com fallback: false (teste de chave)', async () => {
    const f = vi.mocked(fetch)
    f.mockResolvedValueOnce(errResponse(401, {}))
    await expect(
      generateReply({ config: config(), systemPrompt: 's', messages: [{ role: 'user', content: 'oi' }], fallback: false }),
    ).rejects.toMatchObject({ code: 'invalid_key' })
    expect(f).toHaveBeenCalledTimes(1)
  })

  it('remove o bloco <think> de modelos de raciocínio', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(quota()).mockResolvedValueOnce(ok('<think>hmm</think>\nPode sim!'))
    const r = await generateReply({ config: config(), systemPrompt: 's', messages: [{ role: 'user', content: 'oi' }] })
    expect(r.text).toBe('Pode sim!')
  })
})
