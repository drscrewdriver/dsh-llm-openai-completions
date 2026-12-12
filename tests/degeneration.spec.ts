import { afterEach, describe, expect, it, vi } from 'vitest'
import { OpenAiCompletionsAdapter } from '../src/adapter/adapter.ts'
import { PromptSourceRegistry } from '../src/adapter/prompt-source.ts'
import {
  DEFAULT_DEGENERATION,
  DegenerationGuard,
  classifyWindow,
  deflateRatio,
  isDegenerate,
  measureWindow,
  repeatFraction,
  resolveDegeneration,
  shortestPeriod,
} from '../src/adapter/degeneration.ts'

/**
 * The observed degeneration, verbatim: `local-35/Qwen4-35B-A3B` (NVFP4) under
 * a deepseek-flash-guided session fell into a prefix-amplification loop — it
 * re-emitted an ever-growing prefix of its own sentence for 1230 characters
 * (and, in the worst session record found, 1.66 MB). Every HTTP call succeeded
 * and the stream ended with `stop`, so no transport failure ever surfaced.
 * This constant is the regression fixture the guard must keep detecting.
 */
const DEGENERATE = "NowNow I INowNow I understand theNow I understand theNow I understand theNow I understand theNow I understand the code I understand the code and and configuration configuration. Let. Let me understand the code and me understand the code and configuration. Let configuration. Let me understand the code and me understand the code and configuration. Let configuration. Let me understand the code and me understand the code and configuration. Let configuration. Let me understand the code me understand the code and configuration. Let me and configuration. Let me understand the code understand the code and configuration. Let me and configuration. Let me understand the code and configuration understand the code and configuration. Let me understand the. Let me understand the code and configuration. Let code and configuration. Let me understand the code and me understand the code and configuration. Let me understand configuration. Let me understand the code and configuration. the code and configuration. Let me understand the code Let me understand the code and configuration. Let me and configuration. Let me understand the code and configuration understand the code and configuration. Let me understand the. Let me understand"

/** One table row-block; eight copies clear `minChars` (800) so it is really judged. */
const TABLE_UNIT = '| item | default |\n|---|---|\n| maxRetries | 5 |\n| retryableCodes | EMPTY_RESPONSE / RATE_LIMIT / SERVER / TIMEOUT / TRANSPORT |\n'

/** Legitimate repetition a model is ALLOWED to emit: a table repeated eight times. */
const REPEATED_TABLE = TABLE_UNIT.repeat(8)

/** One checklist item-block; eight copies clear `minChars` too. */
const CHECK_UNIT = '- [ ] check the provider row\n- [ ] check the model id\n- [ ] check the base URL\n- [ ] check the api key\n- [ ] check the timeout\n'

/** Legitimate near-repetition: a checklist repeated eight times. */
const REPEATED_CHECKLIST = CHECK_UNIT.repeat(8)

/** A two-line unit repeated verbatim — the shape a real loop takes. */
const VERBATIM_TWO_LINE_UNIT = `${'A'.repeat(30)}\n${'B'.repeat(30)}\n`

/** Legitimate structural repetition: a lockfile-shaped JSON array (measured zip 0.335). */
const LOCKFILE = JSON.stringify(Array.from({ length: 40 }, (_, i) => ({
  version: `0.4.${i}`,
  resolved: `https://registry.npmjs.org/pkg-${i}/-/pkg-${i}-0.4.${i}.tgz`,
  integrity: `sha512-${'aB3dE'.repeat(20).slice(0, 40)}==`,
  dev: i % 2 === 0,
})), null, 2)

/** Ordinary prose: never degenerate. */
const PROSE = ("The adapter reads the live provider section on every dispatch, so a settings edit applies without a remount. A request is serialized per face: the completions face carries role system, the anthropic face lifts the leading message into a top-level system field, and the responses face rewrites it as instructions. Credentials resolve through the credential reference and fall back to the launch environment, and an absent credential is a loud failure rather than a silent empty request. Media is collected before serialization so the modality gate can refuse an undeclared attachment before a single byte leaves the process. The receive side splits a Qwen3-style think tag independently of the pi-ai stack, and block-end, usage and finish are deferred to the done sentinel.") + ' '

/** Feed text through one guard in chunks, returning the first evidence seen. */
function feed(
  guard: DegenerationGuard,
  text: string,
  channel: 'text' | 'reasoning' | 'arguments' = 'text',
  size = 64,
) {
  for (let offset = 0; offset < text.length; offset += size) {
    const evidence = guard.observe(channel, text.slice(offset, offset + size))
    if (evidence !== undefined) return evidence
  }
  return undefined
}

describe('the observed degeneration is detected', () => {
  it('scores the real sample as self-repeating on both signals', () => {
    const metrics = measureWindow(DEGENERATE)
    expect(metrics.zip).toBeLessThanOrEqual(DEFAULT_DEGENERATION.maxZip)
    expect(metrics.repeat).toBeGreaterThanOrEqual(DEFAULT_DEGENERATION.minRepeat)
    expect(isDegenerate(metrics, DEFAULT_DEGENERATION)).toBe(true)
  })

  it('trips before the sample is exhausted (no full 1.6 MB run)', () => {
    const evidence = feed(new DegenerationGuard(), DEGENERATE)
    expect(evidence).toBeDefined()
    expect(evidence?.reason).toBe('prefix-amplification')
    expect(evidence?.chars).toBeLessThanOrEqual(DEGENERATE.length)
  })

  it('names the channel it saw — the production case was reasoning', () => {
    const evidence = feed(new DegenerationGuard(), DEGENERATE, 'reasoning')
    expect(evidence?.channel).toBe('reasoning')
  })
})

describe('shortestPeriod measures exact periodicity', () => {
  it('finds the shortest exact period', () => {
    expect(shortestPeriod('abcabcabc')).toBe(3)
  })

  it('returns the length when the string has no period', () => {
    expect(shortestPeriod('abcabcabd')).toBe(9)
  })

  it('finds no period in the observed degeneration', () => {
    // The amplification loop re-enters its sentence at a shifting seam, so no
    // period fits exactly — that absence is what identifies the bug.
    expect(shortestPeriod(DEGENERATE)).toBe(DEGENERATE.length)
  })

  it('sees the two-char unit inside a long run', () => {
    expect(shortestPeriod('ok '.repeat(500))).toBe(3)
  })
})

describe('classifyWindow separates templates from loops', () => {
  it('passes a table repeated eight times as a structured template', () => {
    // The sample must be long enough to be judged at all — the earlier fixture
    // was 640 chars, below `minChars`, so its "pass" proved nothing.
    expect(REPEATED_TABLE.length).toBeGreaterThan(DEFAULT_DEGENERATION.minChars)
    const verdict = classifyWindow(REPEATED_TABLE, DEFAULT_DEGENERATION)
    expect(verdict.trip).toBe(false)
    expect(verdict.reason).toBe('structured-template')
    expect(verdict.unitLines).toBeGreaterThanOrEqual(DEFAULT_DEGENERATION.minUnitLines)
  })

  it('passes a checklist repeated eight times as a structured template', () => {
    expect(REPEATED_CHECKLIST.length).toBeGreaterThan(DEFAULT_DEGENERATION.minChars)
    const verdict = classifyWindow(REPEATED_CHECKLIST, DEFAULT_DEGENERATION)
    expect(verdict.trip).toBe(false)
    expect(verdict.reason).toBe('structured-template')
    expect(verdict.unitLines).toBeGreaterThanOrEqual(DEFAULT_DEGENERATION.minUnitLines)
  })

  it('passes a real JSON payload', () => {
    // A real payload is not periodic, so it passes on the SIGNAL step: its
    // trailing window measures 0.172 / 0.793, below both thresholds.
    const verdict = classifyWindow(LOCKFILE, DEFAULT_DEGENERATION)
    expect(verdict.trip).toBe(false)
    expect(verdict.reason).toBe('signal')
  })

  it('trips the observed degeneration as prefix amplification', () => {
    const verdict = classifyWindow(DEGENERATE, DEFAULT_DEGENERATION)
    expect(verdict.trip).toBe(true)
    expect(verdict.reason).toBe('prefix-amplification')
  })

  it('trips a repeated sentence as a short loop', () => {
    const verdict = classifyWindow('I will keep going. '.repeat(200), DEFAULT_DEGENERATION)
    expect(verdict.trip).toBe(true)
    expect(verdict.reason).toBe('short-loop')
    expect(verdict.period).toBeLessThan(DEFAULT_DEGENERATION.minPeriodChars)
  })

  it('trips a repeated single-line argument fragment as a short loop', () => {
    const verdict = classifyWindow('{"k":"v"},'.repeat(60), DEFAULT_DEGENERATION)
    expect(verdict.trip).toBe(true)
    expect(verdict.reason).toBe('short-loop')
  })

  it('trips a two-line unit repeated verbatim as a verbatim unit loop', () => {
    // Period clears `minPeriodChars` (62 >= 48) but the unit is only two
    // lines, so it is a loop, not a template.
    const verdict = classifyWindow(VERBATIM_TWO_LINE_UNIT.repeat(20), DEFAULT_DEGENERATION)
    expect(verdict.trip).toBe(true)
    expect(verdict.reason).toBe('verbatim-unit-loop')
    expect(verdict.unitLines).toBe(2)
  })
})

describe('legitimate repetition never trips the guard', () => {
  it('a table repeated eight times', () => {
    expect(feed(new DegenerationGuard(), REPEATED_TABLE)).toBeUndefined()
  })

  it('a checklist repeated eight times', () => {
    expect(feed(new DegenerationGuard(), REPEATED_CHECKLIST)).toBeUndefined()
  })

  it('a lockfile-shaped JSON array', () => {
    expect(feed(new DegenerationGuard(), LOCKFILE)).toBeUndefined()
  })

  it('ordinary prose', () => {
    expect(feed(new DegenerationGuard(), PROSE.repeat(3))).toBeUndefined()
  })

  it('the two signals alone cannot separate a template from a loop', () => {
    // This is the reason the structural step exists: the table trips BOTH
    // metric thresholds (it is more repetitive than the degenerate sample at
    // 0.877 against 0.920's band), so only the period/unit-line step keeps it.
    const metrics = measureWindow(REPEATED_TABLE)
    expect(metrics.zip).toBeLessThanOrEqual(DEFAULT_DEGENERATION.maxZip)
    expect(metrics.repeat).toBeGreaterThanOrEqual(DEFAULT_DEGENERATION.minRepeat)
    expect(isDegenerate(metrics, DEFAULT_DEGENERATION)).toBe(true)
    expect(classifyWindow(REPEATED_TABLE, DEFAULT_DEGENERATION).trip).toBe(false)
  })
})

describe('the guard policy is bounded and honest', () => {
  it('a disabled guard never trips', () => {
    const guard = new DegenerationGuard({ ...DEFAULT_DEGENERATION, enabled: false })
    expect(feed(guard, DEGENERATE)).toBeUndefined()
  })

  it('a block over the size ceiling trips by size alone', () => {
    const guard = new DegenerationGuard({ ...DEFAULT_DEGENERATION, maxBlockChars: 2000 })
    const evidence = feed(guard, PROSE.repeat(40), 'text', 128)
    expect(evidence?.reason).toBe('oversize')
    expect(evidence?.chars).toBeGreaterThanOrEqual(2000)
  })

  it('does not judge before the minimum evidence', () => {
    const guard = new DegenerationGuard()
    expect(guard.observe('text', DEGENERATE.slice(0, 400))).toBeUndefined()
  })

  it('resolveDegeneration falls back to the measured defaults', () => {
    expect(resolveDegeneration(undefined)).toEqual(DEFAULT_DEGENERATION)
    expect(resolveDegeneration({})).toEqual(DEFAULT_DEGENERATION)
    // A junk value can never zero a threshold or switch the guard off silently.
    expect(resolveDegeneration({ maxZip: Number.NaN, enabled: undefined as never })).toEqual(DEFAULT_DEGENERATION)
    expect(resolveDegeneration({ minPeriodChars: Number.NaN, minUnitLines: -1 } as never)).toEqual(DEFAULT_DEGENERATION)
    expect(resolveDegeneration({ enabled: false }).enabled).toBe(false)
    expect(resolveDegeneration({ maxZip: 0.2 }).maxZip).toBe(0.2)
    expect(resolveDegeneration({ minPeriodChars: 64, minUnitLines: 4 } as never)).toMatchObject({ minPeriodChars: 64, minUnitLines: 4 })
  })

  it('deflate and repeat are the plain functions the metrics claim', () => {
    expect(deflateRatio('')).toBe(1)
    expect(repeatFraction('abc')).toBe(0)
    expect(repeatFraction('abcabcabcabc')).toBeGreaterThan(0.5)
  })
})

/** A large but honest `write` argument payload: thousands of chars, no repetition. */
function writeArguments(): string {
  const lines = Array.from({ length: 120 }, (_, i) => `  line ${i}: ${PROSE.slice(i % 40, (i % 40) + 60)}`)
  return JSON.stringify({ path: 'src/adapter/adapter.ts', content: lines.join('\n') })
}

/** A large but honest `patch` argument payload: 80 distinct hunks. */
function patchArguments(): string {
  return JSON.stringify({
    edits: Array.from({ length: 80 }, (_, i) => ({
      oldText: `const value${i} = compute(${i}, 'old')`,
      newText: `const value${i} = compute(${i}, 'new', { retries: ${i} })`,
    })),
  })
}

describe('tool-call channel', () => {
  it('judges arguments as its own channel', () => {
    const evidence = feed(new DegenerationGuard(), DEGENERATE, 'arguments')
    expect(evidence?.channel).toBe('arguments')
    expect(evidence?.reason).toBe('prefix-amplification')
  })

  it('trips a repeated argument fragment', () => {
    const evidence = feed(new DegenerationGuard(), '{"path":"src/index.ts"},'.repeat(80), 'arguments')
    expect(evidence?.channel).toBe('arguments')
    expect(evidence?.reason).toBe('short-loop')
  })

  it('lets a large legitimate write argument through', () => {
    const args = writeArguments()
    expect(args.length).toBeGreaterThan(8000)
    expect(feed(new DegenerationGuard(), args, 'arguments')).toBeUndefined()
  })

  it('lets a large legitimate patch argument through', () => {
    const args = patchArguments()
    expect(args.length).toBeGreaterThan(4000)
    expect(feed(new DegenerationGuard(), args, 'arguments')).toBeUndefined()
  })
})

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

/** Stub fetch with one completions SSE body and return the drained-chunks thunk. */
function dispatch(body: string) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })))
  const adapter = new OpenAiCompletionsAdapter(
    (id) => id === 'local-35' ? providerOf() : undefined,
    () => undefined,
    async () => 'test-key',
    new PromptSourceRegistry(),
    () => ({ modalFallback: 'refuse', extraInputs: {}, headerRules: [], sampling: {} }),
  )
  return async () => {
    for await (const _chunk of adapter.stream({
      provider: 'local-35',
      model: 'Qwen4-35B-A3B',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    } as never)) { /* drain */ }
  }
}

/** Two chars of English body text per delta, terminated by the done sentinel. */
function completionsSse(deltas: string[]): string {
  return deltas
    .map((text) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`)
    .join('') + 'data: [DONE]\n\n'
}

/** The same, but streaming the reasoning channel (the channel the real bug hit). */
function reasoningSse(deltas: string[]): string {
  return deltas
    .map((text) => `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: text } }] })}\n\n`)
    .join('') + 'data: [DONE]\n\n'
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('dispatch boundary', () => {
  it('aborts a degenerating reasoning stream with DEGENERATE', async () => {
    const chunks = DEGENERATE.match(/[\s\S]{1,48}/g) ?? []
    const run = dispatch(reasoningSse(chunks))
    await expect(run()).rejects.toThrowError(/degenerated into a repetition loop/)
    try {
      await dispatch(reasoningSse(chunks))()
    } catch (error) {
      expect((error as { code?: string }).code).toBe('DEGENERATE')
    }
  })

  it('aborts a degenerating text stream before it reaches the caller in full', async () => {
    const chunks = DEGENERATE.match(/[\s\S]{1,48}/g) ?? []
    const run = dispatch(completionsSse(chunks))
    await expect(run()).rejects.toThrowError(/degenerated into a repetition loop/)
  })

  it('lets ordinary prose through untouched', async () => {
    const run = dispatch(completionsSse(['Hello ', 'there, ', 'this is ', 'a normal ', 'answer.']))
    await expect(run()).resolves.toBeUndefined()
  })
})
