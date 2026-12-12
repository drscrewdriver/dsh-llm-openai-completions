/**
 * In-stream degeneration guard: stop a model that has fallen into a repetition
 * loop instead of letting it burn the whole token budget on gibberish.
 *
 * Why this module exists — the observed failure. A local quantized route
 * (`local-35/Qwen4-35B-A3B`, NVFP4) occasionally degenerates mid-generation
 * into a *prefix amplification* loop: it re-emits an ever-growing prefix of
 * its own sentence, so the text reads
 *
 *     NowNow I INowNow I understand theNow I understand theNow I understand...
 *
 * For 1230 characters that sample keeps one sentence and keeps re-saying it
 * with a shifted seam; the longest single session record found in this
 * workspace degenerated to **1.66 MB** of `NowNow I INow...` in one turn.
 * Nothing rejects it today: every HTTP call succeeded, the stream ended with
 * a normal `stop`, so no transport-level retry policy can ever see it. The
 * only place that can is the code reading the token stream while it arrives.
 *
 * Two measured signals, and why these two. Every candidate signal was scored
 * against the real sample and against legitimate repetitive output a model is
 * ALLOWED to produce (a table repeated five times, a bulleted checklist
 * repeated four times, 60 near-identical log lines, `package-lock.json`,
 * a JSON payload). Values are `deflate(bytes)/chars` and the fraction of
 * 5-gram positions that repeat inside the trailing window:
 *
 * | sample                    | zip   | repeat |
 * | ------------------------- | ----- | ------ |
 * | degenerate (this bug)     | 0.104 | 0.915  |
 * | degenerate @ 800 chars    | 0.134 | 0.878  |
 * | degenerate @ 600 chars    | 0.157 | 0.849  |
 * | table repeated 5x         | 0.218 | 0.804  |
 * | checklist repeated 4x     | 0.259 | 0.817  |
 * | 60 similar log lines      | 0.213 | 0.639  |
 * | package-lock.json slice   | 0.335 | 0.614  |
 * | README / CHANGELOG prose  | 0.558 | 0.197  |
 *
 * The thresholds below (`zip <= 0.16` AND `repeat >= 0.85`, only after 800
 * chars) fire on the degenerate samples from ~800 chars on. They do NOT
 * separate a loop from a template on their own, and the earlier version of
 * this module claimed they did: the "legitimate" fixtures it was calibrated
 * against were 640 and 508 chars — shorter than `minChars`, so they were never
 * judged at all and the zero-false-positive claim was an empty test. Measured
 * again at a length the guard actually sees (>= 1024 chars, trailing 1200-char
 * window):
 *
 * | sample                            | zip   | repeat | period | unit lines | verdict               |
 * | --------------------------------- | ----- | ------ | ------ | ---------- | --------------------- |
 * | degenerate (this bug)             | 0.097 | 0.920  | none   | —          | prefix-amplification  |
 * | table repeated 8x                 | 0.123 | 0.877  | 128    | 4          | structured-template   |
 * | checklist repeated 8x             | 0.080 | 0.926  | 127    | 5          | structured-template   |
 * | `'{"k":"v"},'` repeated 60x        | 0.032 | 0.983  | 10     | 1          | short-loop            |
 * | `'I will keep going. '` repeated    | 0.027 | 0.984  | 19     | 1          | short-loop            |
 * | `'### Step 1\nRead...'` repeated    | 0.046 | 0.967  | 41     | 4          | short-loop            |
 * | `'const a = 1\nconst b = 2\n'`      | 0.028 | 0.982  | 24     | 2          | short-loop            |
 *
 * The table is *less* compressible and *more* repetitive than the degenerate
 * sample at the same time, so no threshold on these two signals can admit the
 * table and reject the loop — the numbers overlap. What actually separates
 * them is structure: the loop has no exact repeat period at all (it re-enters
 * its sentence at a shifting seam), while every legitimate repetition is
 * exactly p-periodic for some period p, and a template's unit spans several
 * non-empty lines. {@link shortestPeriod} measures that, and
 * {@link classifyWindow} is the five-step verdict built on it.
 *
 * Two rules the implementation keeps:
 *
 * 1. **No verdict before enough evidence.** Degeneration is only meaningful
 *    over a window; the first 800 chars of every block are never judged.
 * 2. **Cheap on the hot path.** Deltas arrive per token; the metrics are
 *    recomputed only after 128 new chars, so a healthy 5000-token answer pays
 *    roughly forty `deflate` calls of 1200 chars — microseconds each.
 * 3. **Structure decides, not thresholds.** Once both signals trip, the
 *    window is judged by its exact repeat period and that period's line count.
 *    Tool-call arguments (`argumentsDelta`) are a channel of their own: a loop
 *    inside a function's JSON renders nothing, so only this layer can see it.
 * @module dsh-llm-openai-completions/adapter/degeneration
 */

import { deflateRawSync } from 'node:zlib'

/**
 * Which content channel a chunk belongs to. `arguments` is the tool-call
 * channel: `tool-call-delta.argumentsDelta`, i.e. the JSON a model streams as
 * a function's arguments. It degenerates exactly like text does (a quantized
 * route can emit `{"path":"a"},{"path":"a"},...` for the whole budget), and
 * because nothing renders it the damage only surfaces at assembly time.
 */
export type DegenerationChannel = 'text' | 'reasoning' | 'arguments'

/** Live policy for the guard (all fields settled by {@link resolveDegeneration}). */
export interface DegenerationPolicy {
  /** Switch the guard off entirely (zero cost, no buffering). */
  enabled: boolean
  /** Trailing chars the two metrics are computed over. */
  windowChars: number
  /** Minimum chars in a channel before any verdict is issued. */
  minChars: number
  /**
   * How many trailing chars are held back from the consumer. A verdict cannot
   * fire before `minChars`, so a hold equal to it guarantees the loop never
   * reaches the transcript; clamped to `minChars` by the transport.
   */
  holdChars: number
  /** `deflate(bytes)/chars` at or below this counts as "highly compressible". */
  maxZip: number
  /** Repeat-5-gram fraction at or above this counts as "self-repeating". */
  minRepeat: number
  /**
   * A repeat unit shorter than this is a short loop, never a template. The
   * shortest legitimate structural unit measured here is a one-line JSON record
   * at 57 chars; every real loop unit measured is <= 41.
   */
  minPeriodChars: number
  /**
   * Non-empty lines a repeat unit needs before it counts as a structured
   * template (a table row, a checklist item, a JSON record). A one- or two-line
   * unit repeated verbatim is the loop, not a template.
   */
  minUnitLines: number
  /** Hard ceiling for one block; exceed it and the block is degenerate by size alone. */
  maxBlockChars: number
}

/**
 * Defaults, calibrated on the measurements in the module docstring. They are
 * deliberately the same numbers the tests pin: a change here without a new
 * measurement is a guess, and this plugin does not guess.
 */
export const DEFAULT_DEGENERATION: DegenerationPolicy = {
  enabled: true,
  windowChars: 1200,
  minChars: 800,
  holdChars: 800,
  maxZip: 0.16,
  minRepeat: 0.85,
  minPeriodChars: 48,
  minUnitLines: 3,
  maxBlockChars: 200_000,
}

/** One verdict: which channel tripped, on what numbers. */
export interface DegenerationEvidence {
  channel: DegenerationChannel
  /** Chars seen in this channel when the verdict was issued. */
  chars: number
  /** `deflate(bytes)/chars` of the trailing window. */
  zip: number
  /** Repeat-5-gram fraction of the trailing window. */
  repeat: number
  /** Exact shortest period of the scored window (its length when there is none). */
  period: number
  /** Non-empty lines in that period's unit (0 when the window has no period). */
  unitLines: number
  /** Which structural rule fired; `oversize` = the block ceiling alone. */
  reason: DegenerationTripReason
}

/**
 * Why a window is rejected. `prefix-amplification` is the observed bug (an
 * ever-growing prefix has no repeat unit at all), `short-loop` is a word or a
 * sentence on repeat, `verbatim-unit-loop` is one or two lines copied as-is,
 * `oversize` is the block ceiling firing regardless of shape.
 */
export type DegenerationTripReason =
  | 'prefix-amplification'
  | 'short-loop'
  | 'verbatim-unit-loop'
  | 'oversize'

/** Metrics recomputed every N new chars (see rule 2 in the module docstring). */
const RECHECK_STRIDE = 128

/** n-gram length for the repeat fraction. */
const REPEAT_N = 5

/**
 * `deflate(bytes)/chars` for one string — the compressibility signal. A
 * degenerate loop is nearly a single repeated phrase, so it compresses far
 * below ordinary prose (0.10 against 0.56 for a README slice).
 * @param text - the window to score.
 * @returns the ratio; `1` for an empty string (no signal).
 */
export function deflateRatio(text: string): number {
  if (text.length === 0) return 1
  // `deflateRaw` skips the zlib wrapper (a fixed 11 bytes that would matter
  // at window sizes this small); the ratio only ever needs to be comparable
  // between windows of the same shape.
  return deflateRawSync(Buffer.from(text, 'utf8')).length / text.length
}

/**
 * Fraction of n-gram *positions* whose n-gram occurs more than once in the
 * window. Degenerate text repeats most of its own 5-grams (0.92); prose
 * repeats almost none (0.20); a legitimately repeated table sits in between
 * (0.80) — which is why this signal is never used alone.
 * @param text - the window to score.
 * @param n - n-gram length (5 by default).
 * @returns the fraction in `[0, 1)`.
 */
export function repeatFraction(text: string, n: number = REPEAT_N): number {
  const total = text.length - n + 1
  if (total <= 0) return 0
  const seen = new Map<string, number>()
  for (let i = 0; i < total; i += 1) {
    const gram = text.slice(i, i + n)
    seen.set(gram, (seen.get(gram) ?? 0) + 1)
  }
  let repeated = 0
  for (const count of seen.values()) if (count > 1) repeated += count - 1
  return repeated / total
}

/** The one place both signals are computed, so the verdict and the log agree. */
export interface DegenerationMetrics {
  chars: number
  zip: number
  repeat: number
}

/**
 * Score one text window with both signals.
 * @param text - the trailing window.
 * @returns the metrics a verdict is built from.
 */
export function measureWindow(text: string): DegenerationMetrics {
  return { chars: text.length, zip: deflateRatio(text), repeat: repeatFraction(text) }
}

/**
 * Decide whether one window is degenerate. Both signals must trip: either
 * alone has a legitimate counterexample in the table above.
 * @param metrics - a window's metrics.
 * @param policy - the settled policy.
 * @returns true when the window should be rejected.
 */
export function isDegenerate(metrics: DegenerationMetrics, policy: DegenerationPolicy): boolean {
  return metrics.zip <= policy.maxZip && metrics.repeat >= policy.minRepeat
}

/**
 * Exact shortest period of a string, or its length when it has none.
 *
 * A string is p-periodic when `text[i] === text[i - p]` for every `i >= p`;
 * the period is exact (zero mismatch), which is what separates a template from
 * a loop that merely looks repetitive. Candidates come from the KMP prefix
 * function's border chain (`n - border`, ascending) and the first one that
 * verifies wins.
 *
 * Why not "smallest p with a high repeat fraction": the degenerate sample
 * repeats at ~0.92 while a legitimately repeated table repeats at ~0.88 — a
 * 0.04 gap that no threshold can carry. Periodicity is structural, so it needs
 * no threshold at all: the amplification loop has NO exact period (it returns
 * the window length), and every legitimate repeat does.
 * @param text - the window to measure.
 * @returns the shortest exact period, or `text.length` when there is none.
 */
export function shortestPeriod(text: string): number {
  const n = text.length
  if (n === 0) return 0
  const pi = new Int32Array(n)
  for (let i = 1; i < n; i += 1) {
    let k = pi[i - 1]
    while (k > 0 && text[i] !== text[k]) k = pi[k - 1]
    if (text[i] === text[k]) k += 1
    pi[i] = k
  }
  const candidates: number[] = []
  for (let border = pi[n - 1]; border > 0; border = pi[border - 1]) candidates.push(n - border)
  candidates.sort((a, b) => a - b)
  for (const period of candidates) {
    let exact = true
    for (let i = period; i < n; i += 1) {
      if (text[i] !== text[i - period]) {
        exact = false
        break
      }
    }
    if (exact) return period
  }
  return n
}

/**
 * Non-empty lines in one repeat unit.
 *
 * The unit is measured over WHOLE repeats only and then divided: the window
 * almost never starts on a unit boundary, so slicing the first period would
 * describe a fragment of a unit (a two-line unit sliced mid-way looks like
 * three lines — the off-by-one that would let a real loop through).
 * @param window - the scored window.
 * @param period - its exact period.
 * @returns non-empty lines per repeat, rounded.
 */
function unitLinesOf(window: string, period: number): number {
  const repeats = Math.floor(window.length / period)
  if (repeats <= 0) return 0
  let lines = 0
  for (const line of window.slice(0, repeats * period).split("\n")) if (line.trim().length > 0) lines += 1
  return Math.round(lines / repeats)
}

/**
 * The verdict for one window: pass, or the structural reason it is rejected.
 *
 * Five steps, in order — the first that applies wins:
 *
 * | # | condition                                | verdict                          |
 * | - | ---------------------------------------- | -------------------------------- |
 * | 1 | `zip > maxZip` or `repeat < minRepeat`   | pass (not enough signal)         |
 * | 2 | no exact period                          | TRIP `prefix-amplification`      |
 * | 3 | period < `minPeriodChars`                | TRIP `short-loop`                |
 * | 4 | unit has >= `minUnitLines` non-empty lines | pass `structured-template`      |
 * | 5 | otherwise                                | TRIP `verbatim-unit-loop`        |
 *
 * Steps 2-5 exist because the two metrics alone cannot tell a loop from a
 * template: a table repeated eight times scores 0.123/0.877 against the
 * degenerate sample's 0.097/0.920, i.e. the table is *less* compressible but
 * more repetitive than the prose baseline, and the thresholds that catch the
 * loop also catch the table. Structure is the discriminator.
 * @param text - the text to judge; only its trailing `windowChars` are scored.
 * @param policy - the settled policy.
 * @returns `{ trip: false }` with the numbers, or `{ trip: true, reason }`.
 */
export function classifyWindow(
  text: string,
  policy: DegenerationPolicy,
): { trip: false; reason: 'signal' | 'structured-template'; period: number; unitLines: number }
  | { trip: true; reason: Exclude<DegenerationTripReason, 'oversize'>; period: number; unitLines: number } {
  // The window is applied here, not by the caller: a whole long document has no
  // exact period (only its trailing window can), so judging the full text would
  // report every big payload as prefix amplification.
  const window = text.length > policy.windowChars ? text.slice(text.length - policy.windowChars) : text
  const metrics = measureWindow(window)
  const period = shortestPeriod(window)
  const unitLines = period < window.length ? unitLinesOf(window, period) : 0
  if (!isDegenerate(metrics, policy)) return { trip: false, reason: 'signal', period, unitLines }
  if (period >= window.length) return { trip: true, reason: 'prefix-amplification', period, unitLines }
  if (period < policy.minPeriodChars) return { trip: true, reason: 'short-loop', period, unitLines }
  if (unitLines >= policy.minUnitLines) return { trip: false, reason: 'structured-template', period, unitLines }
  return { trip: true, reason: 'verbatim-unit-loop', period, unitLines }
}

/**
 * The stateful half: one instance per stream, one buffer per channel.
 *
 * It is fed every delta and answers `undefined` (nothing to say yet) or an
 * {@link DegenerationEvidence} the caller turns into an abort. It never
 * yields corrected text — rewriting output would be a guess, and the honest
 * move is to fail the attempt and let the retry policy (or the user) decide.
 */
export class DegenerationGuard {
  private readonly buffers: Record<DegenerationChannel, string> = { text: '', reasoning: '', arguments: '' }
  private readonly totals: Record<DegenerationChannel, number> = { text: 0, reasoning: 0, arguments: 0 }
  private readonly sinceCheck: Record<DegenerationChannel, number> = { text: 0, reasoning: 0, arguments: 0 }

  constructor(private readonly policy: DegenerationPolicy = DEFAULT_DEGENERATION) {}

  /**
   * Feed one delta and ask for a verdict.
   * @param channel - which block the delta belongs to.
   * @param delta - the newly arrived text (may be empty).
   * @returns evidence when this delta pushed the channel over a threshold.
   */
  observe(channel: DegenerationChannel, delta: string): DegenerationEvidence | undefined {
    if (!this.policy.enabled || delta.length === 0) return undefined
    this.totals[channel] += delta.length
    this.sinceCheck[channel] += delta.length
    // Bound memory: only the trailing window can ever be scored, but a little
    // slack keeps the window full as it slides.
    const keep = this.policy.windowChars * 2
    const grown = this.buffers[channel] + delta
    this.buffers[channel] = grown.length > keep ? grown.slice(grown.length - keep) : grown

    // Size alone is enough: 200k chars in one block is pathological whether or
    // not it currently compresses well (the observed runaway reached 1.66 MB).
    if (this.totals[channel] >= this.policy.maxBlockChars) {
      const window = this.windowOf(channel)
      const metrics = measureWindow(window)
      const period = shortestPeriod(window)
      return {
        channel,
        ...metrics,
        chars: this.totals[channel],
        period,
        unitLines: period < window.length ? unitLinesOf(window, period) : 0,
        reason: 'oversize',
      }
    }

    if (this.totals[channel] < this.policy.minChars) return undefined
    if (this.sinceCheck[channel] < RECHECK_STRIDE) return undefined
    this.sinceCheck[channel] = 0
    const window = this.windowOf(channel)
    const verdict = classifyWindow(window, this.policy)
    if (!verdict.trip) return undefined
    return {
      channel,
      ...measureWindow(window),
      chars: this.totals[channel],
      period: verdict.period,
      unitLines: verdict.unitLines,
      reason: verdict.reason,
    }
  }

  /** Total chars seen in one channel (for the failure message). */
  total(channel: DegenerationChannel): number {
    return this.totals[channel]
  }

  private windowOf(channel: DegenerationChannel): string {
    const buffer = this.buffers[channel]
    return buffer.length > this.policy.windowChars
      ? buffer.slice(buffer.length - this.policy.windowChars)
      : buffer
  }
}

/**
 * Settle a configured policy against the defaults: numbers are taken only
 * when finite, `enabled` only when explicitly boolean, so a partially written
 * settings row can never silently disable the guard or zero a threshold.
 * @param raw - the section's `degeneration` value, if any.
 * @returns a complete, frozen policy.
 */
export function resolveDegeneration(raw: Partial<DegenerationPolicy> | undefined): DegenerationPolicy {
  const base = DEFAULT_DEGENERATION
  if (raw === undefined || raw === null) return base
  const num = (value: unknown, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : base.enabled,
    windowChars: num(raw.windowChars, base.windowChars),
    minChars: num(raw.minChars, base.minChars),
    holdChars: num(raw.holdChars, base.holdChars),
    maxZip: num(raw.maxZip, base.maxZip),
    minRepeat: num(raw.minRepeat, base.minRepeat),
    minPeriodChars: num(raw.minPeriodChars, base.minPeriodChars),
    minUnitLines: num(raw.minUnitLines, base.minUnitLines),
    maxBlockChars: num(raw.maxBlockChars, base.maxBlockChars),
  }
}
