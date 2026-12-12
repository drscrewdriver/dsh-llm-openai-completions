import { afterEach, describe, expect, it, vi } from 'vitest'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { OpenAiCompletionsAdapter } from '../src/adapter/adapter.ts'
import { PromptSourceRegistry } from '../src/adapter/prompt-source.ts'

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

function harness(): Harness {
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
    () => ({ modalFallback: 'refuse', extraInputs: {}, headerRules: [], sampling: {} }),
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
