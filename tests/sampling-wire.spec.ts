import { afterEach, describe, expect, it, vi } from 'vitest'
import { OpenAiCompletionsAdapter } from '../src/adapter/adapter.ts'
import type { ProviderInfo } from '../src/adapter/config.ts'
import type { FaceId } from '../src/adapter/face.ts'
import { PromptSourceRegistry } from '../src/adapter/prompt-source.ts'
import type { SamplingConfig } from '../src/adapter/sampling.ts'

/**
 * End-to-end proof at the dispatch boundary: the configured `sampling` table
 * must reach the HTTP body the adapter builds, and each wire face must carry
 * exactly the knobs it defines. `fetch` is stubbed, so the assertion is on the
 * real serialized body — not on a serializer called directly (that is what
 * sampling.spec.ts covers).
 */

const capability = () => ({
  thinkingFormat: 'qwen',
  supportsReasoningEffort: false,
  reasoningEfforts: {},
  input: ['text'],
  vision: false,
})

const providerOf = (face: FaceId): ProviderInfo => ({
  baseURL: 'http://192.168.100.242:8200/v1',
  face,
  models: { 'Qwen4-35B-A3B': capability() },
})

/**
 * A terminal event per face. Each translator returns at its own closing event
 * (the shared `parseSse` then never reaches its `[DONE]` EOF check), so the
 * stream must be closed in the face's own dialect.
 */
const sseFor = (face: FaceId): string => face === 'anthropic-messages'
  ? 'data: {"type":"message_stop"}\n\n'
  : face === 'openai-responses'
    ? 'data: {"type":"response.completed","response":{}}\n\n'
    : 'data: [DONE]\n\n'

/** Run one dispatch and return the JSON body the adapter would POST. */
async function dispatchBody(face: FaceId, sampling: Record<string, SamplingConfig>): Promise<Record<string, unknown>> {
  const bodies: Array<Record<string, unknown>> = []
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body?: string }) => {
    bodies.push(JSON.parse(init.body ?? '{}') as Record<string, unknown>)
    return new Response(sseFor(face), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
  }))
  const adapter = new OpenAiCompletionsAdapter(
    (id) => id === 'local-35' ? providerOf(face) : undefined,
    () => undefined,
    async () => 'test-key',
    new PromptSourceRegistry(),
    () => ({ modalFallback: 'refuse', extraInputs: {}, headerRules: [], sampling }),
  )
  const options = {
    provider: 'local-35',
    model: 'Qwen4-35B-A3B',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  }
  for await (const _chunk of adapter.stream(options as never)) { /* drain */ }
  expect(bodies).toHaveLength(1)
  return bodies[0]
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('sampling reaches the wire body', () => {
  it('injects a configured temperature 0 on the completions face', async () => {
    const body = await dispatchBody('openai-completions', { 'local-35': { temperature: 0 } })
    expect(body.temperature).toBe(0)
    expect('temperature' in body).toBe(true)
  })

  it('sends no sampling keys at all when the table is empty', async () => {
    const body = await dispatchBody('openai-completions', {})
    for (const key of ['temperature', 'top_p', 'top_k', 'min_p', 'repetition_penalty', 'presence_penalty']) {
      expect(key in body).toBe(false)
    }
  })

  it('sends top_p and top_k on the completions face', async () => {
    const body = await dispatchBody('openai-completions', { 'local-35': { topP: 0.95, topK: 20 } })
    expect(body.top_p).toBe(0.95)
    expect(body.top_k).toBe(20)
  })

  it('sends top_p and top_k but never min_p on the anthropic face', async () => {
    const body = await dispatchBody('anthropic-messages', { 'local-35': { topP: 0.95, topK: 20, minP: 0.05 } })
    expect(body.top_p).toBe(0.95)
    expect(body.top_k).toBe(20)
    expect('min_p' in body).toBe(false)
  })

  it('sends top_p only on the responses face (no top_k, no min_p)', async () => {
    const body = await dispatchBody('openai-responses', { 'local-35': { topP: 0.95, topK: 20, minP: 0.05 } })
    expect(body.top_p).toBe(0.95)
    expect('top_k' in body).toBe(false)
    expect('min_p' in body).toBe(false)
  })

  it('sends min_p on the completions face', async () => {
    const body = await dispatchBody('openai-completions', { 'local-35': { minP: 0.05 } })
    expect(body.min_p).toBe(0.05)
  })

  it('sends repetition_penalty and presence_penalty on the completions face', async () => {
    const body = await dispatchBody('openai-completions', {
      'local-35': { repetitionPenalty: 1.05, presencePenalty: 0.3 },
    })
    expect(body.repetition_penalty).toBe(1.05)
    expect(body.presence_penalty).toBe(0.3)
  })

  it('sends the configured repeat-penalty baseline on the first healthy request (no trip needed)', async () => {
    const body = await dispatchBody('openai-completions', {
      'local-35/Qwen4-35B-A3B': { temperature: 0.05, minP: 0.05, repetitionPenalty: 1.05, presencePenalty: 0.3 },
    })
    expect(body.temperature).toBe(0.05)
    expect(body.min_p).toBe(0.05)
    expect(body.repetition_penalty).toBe(1.05)
    expect(body.presence_penalty).toBe(0.3)
  })

  it('drops both repeat penalties on the faces that do not define them', async () => {
    const anthropic = await dispatchBody('anthropic-messages', {
      'local-35': { repetitionPenalty: 1.1, presencePenalty: 0.6 },
    })
    expect('repetition_penalty' in anthropic).toBe(false)
    expect('presence_penalty' in anthropic).toBe(false)
    vi.unstubAllGlobals()
    const responses = await dispatchBody('openai-responses', {
      'local-35': { repetitionPenalty: 1.1, presencePenalty: 0.6 },
    })
    expect('repetition_penalty' in responses).toBe(false)
    expect('presence_penalty' in responses).toBe(false)
  })

  it('sends zeros verbatim for all four knobs (no falsy filtering)', async () => {
    const body = await dispatchBody('openai-completions', {
      'local-35': { temperature: 0, topP: 0, topK: 0, minP: 0 },
    })
    expect(body.temperature).toBe(0)
    expect(body.top_p).toBe(0)
    expect(body.top_k).toBe(0)
    expect(body.min_p).toBe(0)
  })

  it('never sends min_p on the anthropic or responses faces', async () => {
    const anthropic = await dispatchBody('anthropic-messages', { 'local-35': { minP: 0.05 } })
    expect('min_p' in anthropic).toBe(false)
    vi.unstubAllGlobals()
    const responses = await dispatchBody('openai-responses', { 'local-35': { minP: 0.05 } })
    expect('min_p' in responses).toBe(false)
  })

  it('respects an explicit caller temperature over the configured one', async () => {
    const bodies: Array<Record<string, unknown>> = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body?: string }) => {
      bodies.push(JSON.parse(init.body ?? '{}') as Record<string, unknown>)
      return new Response(sseFor('openai-completions'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }))
    const adapter = new OpenAiCompletionsAdapter(
      (id) => id === 'local-35' ? providerOf('openai-completions') : undefined,
      () => undefined,
      async () => 'test-key',
      new PromptSourceRegistry(),
      () => ({ modalFallback: 'refuse', extraInputs: {}, headerRules: [], sampling: { 'local-35': { temperature: 0 } } }),
    )
    const options = {
      provider: 'local-35',
      model: 'Qwen4-35B-A3B',
      temperature: 0.7,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }
    for await (const _chunk of adapter.stream(options as never)) { /* drain */ }
    expect(bodies[0].temperature).toBe(0.7)
  })
})
