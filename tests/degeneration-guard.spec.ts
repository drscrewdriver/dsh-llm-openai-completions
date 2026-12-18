import { afterEach, describe, expect, it, vi } from 'vitest'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { OpenAiCompletionsAdapter } from '../src/adapter/adapter.ts'
import { PromptSourceRegistry } from '../src/adapter/prompt-source.ts'
import { DEFAULT_DEGENERATION } from '../src/adapter/degeneration.ts'
import type { DegenerationPolicy } from '../src/adapter/degeneration.ts'
import type { SamplingConfig } from '../src/adapter/sampling.ts'

/**
 * End-to-end proof of the two behaviors the guard promises beyond detection:
 *
 * 1. **The loop never reaches the consumer.** Text is released with a hold
 *    window, so by the time a verdict fires the runaway tail is still in the
 *    transport's buffer. The assertion is on bytes actually yielded — not on a
 *    detector called directly (degeneration.spec.ts covers that).
 * 2. **The route learns.** A trip raises `repetition_penalty` /
 *    `presence_penalty` on that route's NEXT request body, and a healthy
 *    completion drops the boost again.
 *
 * `fetch` is stubbed, so both assertions are on the real streamed response.
 */

const capability = () => ({
  thinkingFormat: 'qwen',
  supportsReasoningEffort: false,
  reasoningEfforts: {},
  input: ['text'],
  vision: false,
})

const providerOf = () => ({
  baseURL: 'http://192.168.100.242:8200/v1',
  face: 'openai-completions' as const,
  models: { 'Qwen4-35B-A3B': capability() },
})

/** One `content` delta as the completions face emits it. */
const contentChunk = (text: string): string =>
  `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`

/** A stream whose body ends with the `[DONE]` sentinel (never a finish). */
const sse = (texts: readonly string[]): string => texts.map(contentChunk).join('') + 'data: [DONE]\n\n'

/** One `tool_calls` delta: an arguments fragment of a single call. */
const argumentChunk = (fragment: string): string =>
  `data: ${JSON.stringify({
    choices: [{
      delta: {
        tool_calls: [{
          index: 0,
          id: 'call_1',
          function: { name: 'write', arguments: fragment },
        }],
      },
    }],
  })}\n\n`

/** A tool-call stream whose body ends with the `[DONE]` sentinel. */
const argsSse = (fragments: readonly string[]): string =>
  fragments.map(argumentChunk).join('') + 'data: [DONE]\n\n'

/**
 * The observed failure shape: an ever-growing prefix of one sentence, so the
 * text reads `NowNow I INowNow I understand theNow I understand the...`.
 * @param target - how many characters to generate.
 * @returns chunks of ~40 chars each.
 */
function degenerateChunks(target = 4000): string[] {
  const sentence = 'Now I understand the board and will keep going. '
  let text = ''
  while (text.length < target) {
    // Each repetition enters at a different offset, which is what makes the
    // window nearly a single sentence: `...Now I understand...ow I understand...`
    text += sentence.slice(text.length % 10) + sentence
  }
  const chunks: string[] = []
  for (let i = 0; i < text.length; i += 40) chunks.push(text.slice(i, i + 40))
  return chunks
}

interface Harness {
  adapter: OpenAiCompletionsAdapter
  bodies: Array<Record<string, unknown>>
  setNext(texts: readonly string[]): void
  /** Serve a raw SSE body (tool-call streams are not built from `content` deltas). */
  setRaw(body: string): void
}

function harness(options: {
  sampling?: Record<string, SamplingConfig>
  degeneration?: DegenerationPolicy
} = {}): Harness {
  const bodies: Array<Record<string, unknown>> = []
  let body = sse(['ok'])
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body?: string }) => {
    bodies.push(JSON.parse(init.body ?? '{}') as Record<string, unknown>)
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }))
  const adapter = new OpenAiCompletionsAdapter(
    (id) => id === 'local-35' ? providerOf() : undefined,
    () => undefined,
    async () => 'test-key',
    new PromptSourceRegistry(),
    () => ({
      modalFallback: 'refuse',
      extraInputs: {},
      headerRules: [],
      sampling: options.sampling ?? {},
      degeneration: options.degeneration,
    }),
  )
  return { adapter, bodies, setNext: (texts) => { body = sse(texts) }, setRaw: (raw) => { body = raw } }
}

const options = {
  provider: 'local-35',
  model: 'Qwen4-35B-A3B',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
}

/** Drain one dispatch, returning the visible text, the tool arguments and the failure (if any). */
async function dispatch(
  adapter: OpenAiCompletionsAdapter,
): Promise<{ text: string, args: string, error?: unknown }> {
  let text = ''
  let args = ''
  try {
    for await (const chunk of adapter.stream(options as never)) {
      if (chunk.type === 'text-delta') text += chunk.text
      if (chunk.type === 'tool-call-delta') args += chunk.argumentsDelta
    }
    return { text, args }
  } catch (error) {
    return { text, args, error }
  }
}

/**
 * A tool-call stream that degenerates INSIDE the arguments: the model keeps
 * re-emitting the same JSON fragment instead of finishing the call. Nothing
 * renders this channel, so a text-only guard never sees it.
 * @param target - how many characters of arguments to stream.
 * @returns fragments of 40 chars each.
 */
function degenerateArgumentChunks(target = 4000): string[] {
  const fragment = '{"path":"src/index.ts","content":"lorem ipsum"},'
  let text = ''
  while (text.length < target) text += fragment
  const chunks: string[] = []
  for (let i = 0; i < text.length; i += 40) chunks.push(text.slice(i, i + 40))
  return chunks
}

/**
 * A large but honest `write` argument stream: thousands of chars of distinct
 * content, which must come out the other side byte for byte.
 * @param lines - how many content lines to stream.
 * @returns fragments of 40 chars each, plus the full text they spell.
 */
function healthyArgumentChunks(lines = 140): { chunks: string[], text: string } {
  const body = Array.from({ length: lines }, (_, i) => `line ${i}: unique content ${i * 7919 % 104729}`)
  const text = JSON.stringify({ path: 'src/generated.ts', content: body.join('\n') })
  const chunks: string[] = []
  for (let i = 0; i < text.length; i += 40) chunks.push(text.slice(i, i + 40))
  return { chunks, text }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('degeneration guard at the dispatch boundary', () => {
  it('aborts a repetition loop and holds the runaway tail back', async () => {
    const h = harness()
    const chunks = degenerateChunks(4000)
    h.setNext(chunks)

    const { text, error } = await dispatch(h.adapter)

    expect(error).toBeInstanceOf(LlmError)
    expect((error as LlmError).code).toBe('DEGENERATE')
    // The loop never reaches the consumer: at most one recheck stride of sane
    // preamble is released before the verdict, never the repeating body.
    expect(text.length).toBeLessThanOrEqual(128)
    expect(text).not.toMatch(/(Now I understand the board and will keep going\.\s*){3,}/)
  })

  it('raises repeat penalties on the next request for that route', async () => {
    const h = harness()
    h.setNext(degenerateChunks(4000))
    await dispatch(h.adapter)

    h.setNext(['back to normal'])
    await dispatch(h.adapter)

    const body = h.bodies[1]
    expect(body.repetition_penalty).toBe(1.05)
    expect(body.presence_penalty).toBe(0.3)
  })

  it('aborts a repetition loop inside tool-call arguments', async () => {
    const h = harness()
    h.setRaw(argsSse(degenerateArgumentChunks(4000)))

    const { args, error } = await dispatch(h.adapter)

    expect(error).toBeInstanceOf(LlmError)
    expect((error as LlmError).code).toBe('DEGENERATE')
    // The held tail never reached the consumer: at most one recheck stride of
    // argument bytes escaped before the verdict.
    expect(args.length).toBeLessThan(128)
    expect(args).not.toMatch(/lorem ipsum.*lorem ipsum/s)
  })

  it('flushes a healthy large tool-call argument stream in full', async () => {
    const h = harness()
    const { chunks, text } = healthyArgumentChunks()
    h.setRaw(argsSse(chunks))

    const { args, error } = await dispatch(h.adapter)

    expect(error).toBeUndefined()
    // Hold must not truncate: the last `holdChars` bytes are released at the end.
    expect(args).toBe(text)
  })

  it('drops the boost after a healthy completion and never invents penalties', async () => {
    const h = harness()
    h.setNext(['a clean answer with no loop at all'])
    await dispatch(h.adapter)

    const body = h.bodies[0]
    expect('repetition_penalty' in body).toBe(false)
    expect('presence_penalty' in body).toBe(false)
  })
})

describe('repeat penalties: configured baseline / floor + automatic escalation', () => {
  const baseline: Record<string, SamplingConfig> = {
    'local-35/Qwen4-35B-A3B': { repetitionPenalty: 1.05, presencePenalty: 0.3 },
  }

  it('sends the configured baseline first, boosts on a trip, and returns to the baseline after a healthy completion', async () => {
    const h = harness({ sampling: baseline })
    h.setNext(['healthy one'])
    let result = await dispatch(h.adapter)
    expect(result.error).toBeUndefined()
    expect(h.bodies[0].repetition_penalty).toBe(1.05)
    expect(h.bodies[0].presence_penalty).toBe(0.3)

    h.setNext(degenerateChunks(4000))
    result = await dispatch(h.adapter)
    expect((result.error as LlmError).code).toBe('DEGENERATE')
    const message = (result.error as Error).message
    expect(message).toContain('auto level=1')
    expect(message).toContain('repetition_penalty=1.1')
    expect(message).toContain('presence_penalty=0.6')
    expect(message).toContain('raised for the next attempt')

    h.setNext(['healthy two'])
    result = await dispatch(h.adapter)
    expect(result.error).toBeUndefined()
    expect(h.bodies[2].repetition_penalty).toBe(1.1)
    expect(h.bodies[2].presence_penalty).toBe(0.6)

    h.setNext(['healthy three'])
    result = await dispatch(h.adapter)
    expect(result.error).toBeUndefined()
    expect(h.bodies[3].repetition_penalty).toBe(1.05)
    expect(h.bodies[3].presence_penalty).toBe(0.3)
  })

  it('with no baseline climbs two levels, caps on the third trip, and reports the ceiling honestly', async () => {
    const h = harness()
    h.setNext(degenerateChunks(4000))
    let result = await dispatch(h.adapter)
    expect((result.error as LlmError).code).toBe('DEGENERATE')
    expect((result.error as Error).message).toContain('auto level=1')
    expect((result.error as Error).message).toContain('repetition_penalty=1.05')
    expect((result.error as Error).message).toContain('presence_penalty=0.3')
    expect((result.error as Error).message).toContain('raised for the next attempt')

    h.setNext(degenerateChunks(4000))
    result = await dispatch(h.adapter)
    expect(h.bodies[1].repetition_penalty).toBe(1.05)
    expect(h.bodies[1].presence_penalty).toBe(0.3)
    expect((result.error as Error).message).toContain('auto level=2')
    expect((result.error as Error).message).toContain('repetition_penalty=1.1')
    expect((result.error as Error).message).toContain('presence_penalty=0.6')

    h.setNext(degenerateChunks(4000))
    result = await dispatch(h.adapter)
    expect(h.bodies[2].repetition_penalty).toBe(1.1)
    expect(h.bodies[2].presence_penalty).toBe(0.6)
    const message = (result.error as Error).message
    expect(message).toContain('auto level=2')
    expect(message).toContain('repetition_penalty=1.1')
    expect(message).toContain('presence_penalty=0.6')
    expect(message).toContain('unchanged at ceiling')
    expect(message).not.toContain('raised')
  })

  it('keeps a baseline above the automatic cap and never claims it was raised', async () => {
    const h = harness({
      sampling: { 'local-35': { repetitionPenalty: 1.2, presencePenalty: 0.8 } },
    })
    h.setNext(['healthy one'])
    await dispatch(h.adapter)
    expect(h.bodies[0].repetition_penalty).toBe(1.2)
    expect(h.bodies[0].presence_penalty).toBe(0.8)

    h.setNext(degenerateChunks(4000))
    const result = await dispatch(h.adapter)
    const message = (result.error as Error).message
    expect(message).toContain('unchanged at ceiling')
    expect(message).not.toContain('raised')
    expect(message).toContain('auto level=1')
    expect(message).toContain('repetition_penalty=1.2')
    expect(message).toContain('presence_penalty=0.8')

    h.setNext(['healthy two'])
    await dispatch(h.adapter)
    expect(h.bodies[2].repetition_penalty).toBe(1.2)
    expect(h.bodies[2].presence_penalty).toBe(0.8)
  })

  it('returns to the configured baseline after the 10-minute TTL expires', async () => {
    let now = 1_000_000
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const h = harness({ sampling: baseline })
      h.setNext(degenerateChunks(4000))
      await dispatch(h.adapter)

      // One millisecond before expiry the boost still applies, and the healthy
      // completion clears it.
      now += 10 * 60 * 1000 - 1
      h.setNext(['healthy inside ttl'])
      await dispatch(h.adapter)
      expect(h.bodies[1].repetition_penalty).toBe(1.1)
      expect(h.bodies[1].presence_penalty).toBe(0.6)

      h.setNext(degenerateChunks(4000))
      await dispatch(h.adapter)
      now += 10 * 60 * 1000
      h.setNext(['healthy after ttl'])
      await dispatch(h.adapter)
      expect(h.bodies[3].repetition_penalty).toBe(1.05)
      expect(h.bodies[3].presence_penalty).toBe(0.3)
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('computes the unset key from its neutral value when only one penalty is configured', async () => {
    const h = harness({ sampling: { 'local-35': { repetitionPenalty: 1.05 } } })
    h.setNext(['healthy one'])
    await dispatch(h.adapter)
    expect(h.bodies[0].repetition_penalty).toBe(1.05)
    expect('presence_penalty' in h.bodies[0]).toBe(false)

    h.setNext(degenerateChunks(4000))
    await dispatch(h.adapter)
    h.setNext(['healthy two'])
    await dispatch(h.adapter)
    expect(h.bodies[2].repetition_penalty).toBe(1.1)
    expect(h.bodies[2].presence_penalty).toBe(0.3)

    h.setNext(['healthy three'])
    await dispatch(h.adapter)
    expect(h.bodies[3].repetition_penalty).toBe(1.05)
    expect('presence_penalty' in h.bodies[3]).toBe(false)

    const other = harness({ sampling: { 'local-35': { presencePenalty: 0.3 } } })
    other.setNext(['healthy one'])
    await dispatch(other.adapter)
    expect(other.bodies[0].presence_penalty).toBe(0.3)
    expect('repetition_penalty' in other.bodies[0]).toBe(false)
    other.setNext(degenerateChunks(4000))
    await dispatch(other.adapter)
    other.setNext(['healthy two'])
    await dispatch(other.adapter)
    expect(other.bodies[2].repetition_penalty).toBe(1.05)
    expect(other.bodies[2].presence_penalty).toBe(0.6)
  })

  it('reports the oversize trigger together with the effective penalties and level', async () => {
    const h = harness({
      sampling: baseline,
      degeneration: { ...DEFAULT_DEGENERATION, maxBlockChars: 1000, minChars: 800, holdChars: 800 },
    })
    const unique = Array.from({ length: 1200 }, (_, i) => String.fromCharCode(0x4e00 + i)).join('')
    const chunks: string[] = []
    for (let i = 0; i < unique.length; i += 40) chunks.push(unique.slice(i, i + 40))
    h.setNext(chunks)

    const result = await dispatch(h.adapter)
    expect((result.error as LlmError).code).toBe('DEGENERATE')
    const message = (result.error as Error).message
    expect(message).toContain('oversize')
    expect(message).toContain('auto level=1')
    expect(message).toContain('repetition_penalty=1.1')
    expect(message).toContain('presence_penalty=0.6')
  })
})
