/**
 * Per-route sampling overrides for taken-over dispatches.
 *
 * Why this module exists: the host's main chat loop never sets a
 * `temperature`, so a custom gateway falls back to its own default — vLLM
 * uses 1.0 — and some quantized kernels sample catastrophically from that
 * path (measured: `temp >= 0.15` collapses, `temp = 0` is sane). The host's
 * `GenerateOptions` only carries `temperature`; `top_p` / `top_k` / `min_p`
 * have no host field at all, so they are injected straight into the wire
 * body by each face's serializer.
 *
 * Two rules decide every judgment here:
 *
 * 1. **`0` is a legal value.** `temperature: 0` is greedy decoding and
 *    `top_k: 0` / `top_p: 0` / `min_p: 0` are meaningful truncations, so every
 *    test is `typeof x === 'number'` / `=== undefined` — never truthiness.
 *
 * 2. **Face capability wins over configuration.** `top_k` has no meaning on
 *    the OpenAI Responses face, and `min_p` exists on neither the Anthropic
 *    Messages nor the Responses face; sending them would get a strict
 *    endpoint to answer 400. They are dropped silently (a capability gap is
 *    not a configuration error), and reported through `droppedSamplingKeys`
 *    so the dispatch log can explain "configured topK but never sent".
 *
 * Why `min_p` is part of the feature rather than decoration: on the measured
 * broken vLLM endpoint (`Qwen4-35B-A3B`, NVFP4 + speculative decoding) neither
 * `top_p` (down to 0.01) nor `top_k: 20` rescues the collapse, while
 * `top_k: 1` (equivalent to greedy) and `min_p: 0.5` both produce healthy
 * output. Without `minP` the only escape hatch left to a user is
 * `temperature: 0`, i.e. the loss of sampling entirely.
 * @module dsh-llm-openai-completions/adapter/sampling
 */

import type { FaceId } from './face.ts'

/** One route's sampling overrides, as configured (camelCase config names). */
export interface SamplingConfig {
  /** Wire `temperature`; injected only when the caller left it undefined. */
  temperature?: number
  /** Wire `top_p`; applies whenever configured (the host has no field). */
  topP?: number
  /** Wire `top_k` (vLLM extension); applies whenever configured. */
  topK?: number
  /** Wire `min_p` (vLLM extension); applies whenever configured. */
  minP?: number
  /**
   * Wire `repetition_penalty` (vLLM / llama.cpp / SGLang extension; the OpenAI
   * API itself defines no such field). Multiplicative logit penalty: `> 1`
   * suppresses tokens already present in the context. This is the per-route
   * baseline / floor: sent on every request, and the degeneration guard may
   * only raise it above this value (never lower it back below the baseline).
   */
  repetitionPenalty?: number
  /**
   * Wire `presence_penalty` (OpenAI-compatible: vLLM, SGLang; llama.cpp's server
   * ignores it). Additive penalty on tokens that already appeared. Not
   * interchangeable with `repetitionPenalty`: different math, different
   * backends. Like `repetitionPenalty`, this is a baseline / floor, not a
   * one-shot initial value.
   */
  presencePenalty?: number
}

/** The configured knob names, in wire order. */
export const SAMPLING_KEYS = ['temperature', 'topP', 'topK', 'minP', 'repetitionPenalty', 'presencePenalty'] as const

/** One configured knob name. */
export type SamplingKey = typeof SAMPLING_KEYS[number]

/** Neutral repeat penalties: no penalty, and the floor when a key is unset. */
export const REPEAT_PENALTY_NEUTRAL = { repetitionPenalty: 1, presencePenalty: 0 } as const

/** One automatic escalation step, relative to the configured baseline. */
export const REPEAT_PENALTY_STEP = { repetitionPenalty: 0.05, presencePenalty: 0.3 } as const

/** Automatic escalation ceiling. A configured value above it is never lowered. */
export const REPEAT_PENALTY_CAP = { repetitionPenalty: 1.1, presencePenalty: 0.6 } as const

/** Number of automatic escalation levels before the guard stops climbing. */
export const REPEAT_PENALTY_LEVELS = 2

/** The two repeat-penalty knobs that take part in baseline + escalation math. */
type RepeatPenaltyKey = 'repetitionPenalty' | 'presencePenalty'

const REPEAT_PENALTY_KEYS: readonly RepeatPenaltyKey[] = ['repetitionPenalty', 'presencePenalty']

/** A finite number or undefined — the only values that participate in the math. */
function finiteOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * The configured repeat-penalty baseline. A finite value at or above neutral
 * is the user's floor; an unset or below-neutral value falls back to neutral
 * for the wire math only — the configuration itself is never rewritten.
 * @param sampling - this dispatch's resolved overrides.
 * @returns both baseline values, with neutral defaults for unset keys.
 */
export function repeatPenaltyFloor(sampling: SamplingConfig | undefined): {
  repetitionPenalty: number
  presencePenalty: number
} {
  const repetitionPenalty = finiteOrUndefined(sampling?.repetitionPenalty)
  const presencePenalty = finiteOrUndefined(sampling?.presencePenalty)
  return {
    repetitionPenalty: Math.max(repetitionPenalty ?? REPEAT_PENALTY_NEUTRAL.repetitionPenalty, REPEAT_PENALTY_NEUTRAL.repetitionPenalty),
    presencePenalty: Math.max(presencePenalty ?? REPEAT_PENALTY_NEUTRAL.presencePenalty, REPEAT_PENALTY_NEUTRAL.presencePenalty),
  }
}

/**
 * The effective sampling at automatic escalation `level`:
 * `effective = max(base, min(cap, base + step * level))` for both repeat
 * penalties. A configured value above the cap is kept as-is (the outer `max`),
 * so automatic escalation can never lower the user's baseline.
 *
 * `level <= 0` returns the configured object unchanged — no boost and no
 * extra keys are injected. At `level > 0` both penalty keys are present in
 * the result: a key the user left unset participates at its neutral value.
 * @param configured - this dispatch's resolved overrides (the baseline).
 * @param level - automatic escalation level (0 = healthy, 1..REPEAT_PENALTY_LEVELS).
 * @returns the effective overrides, or undefined when nothing is configured and level is 0.
 */
export function withRepeatPenaltyBoost(
  configured: SamplingConfig | undefined,
  level: number,
): SamplingConfig | undefined {
  if (!(level > 0)) return configured
  const base = repeatPenaltyFloor(configured)
  const next: SamplingConfig = { ...configured }
  for (const key of REPEAT_PENALTY_KEYS) {
    const stepped = base[key] + REPEAT_PENALTY_STEP[key] * level
    next[key] = Math.max(base[key], Math.min(REPEAT_PENALTY_CAP[key], stepped))
  }
  return next
}

/** Config name → wire spelling (snake_case) for each knob. */
const WIRE_NAME: Record<SamplingKey, string> = {
  temperature: 'temperature',
  topP: 'top_p',
  topK: 'top_k',
  minP: 'min_p',
  repetitionPenalty: 'repetition_penalty',
  presencePenalty: 'presence_penalty',
}

/**
 * Which knobs each face can honestly carry. The Responses API defines neither
 * `top_k`, `min_p`, `repetition_penalty` nor `presence_penalty`; the Anthropic
 * Messages API defines no `min_p`, `repetition_penalty` or `presence_penalty`.
 * Anything absent here is dropped from the body and named by
 * `droppedSamplingKeys`.
 */
const FACE_KEYS: Record<FaceId, readonly SamplingKey[]> = {
  'openai-completions': ['temperature', 'topP', 'topK', 'minP', 'repetitionPenalty', 'presencePenalty'],
  'anthropic-messages': ['temperature', 'topP', 'topK'],
  'openai-responses': ['temperature', 'topP'],
}

/**
 * Copy only the knobs that hold a real number. A non-number (including an
 * `undefined` left by a partially written table row) is treated as "not
 * configured" rather than as a value.
 */
function numericOnly(entry: unknown): SamplingConfig | undefined {
  if (entry === null || typeof entry !== 'object') return undefined
  const source = entry as Record<string, unknown>
  const next: SamplingConfig = {}
  let found = false
  for (const key of SAMPLING_KEYS) {
    const value = source[key]
    if (typeof value === 'number' && Number.isFinite(value)) {
      next[key] = value
      found = true
    }
  }
  return found ? next : undefined
}

/**
 * Resolve one dispatch's sampling overrides: the exact `provider/model` key
 * wins, then the provider-wide key, matching the `extraInputs` shape users
 * already know. Both misses (and an unconfigured table) resolve to
 * `undefined`, which every consumer treats as "send nothing".
 * @param table - the configured `sampling` table.
 * @param provider - the route id, e.g. `local-35`.
 * @param model - the model id, e.g. `Qwen4-35B-A3B`.
 * @returns the surviving overrides, or undefined when the route has none.
 */
export function resolveSampling(
  table: Record<string, SamplingConfig> | undefined,
  provider: string,
  model: string,
): SamplingConfig | undefined {
  if (table === undefined || table === null) return undefined
  return numericOnly(table[`${provider}/${model}`]) ?? numericOnly(table[provider])
}

/**
 * Fill `options.temperature` from the resolved overrides — the host contract
 * side of the feature. `temperature` is only supplied when the caller left it
 * undefined, so an explicit caller value (including `0`) is never rewritten.
 * With nothing to inject the SAME object reference comes back (zero copies on
 * the hot path).
 * @param options - the harness request.
 * @param sampling - this dispatch's resolved overrides.
 * @returns the options to dispatch (identical reference when unchanged).
 */
export function withSampling<T extends { temperature?: number }>(
  options: T,
  sampling: SamplingConfig | undefined,
): T {
  if (options.temperature !== undefined) return options
  const temperature = sampling?.temperature
  if (temperature === undefined) return options
  return { ...options, temperature }
}

/**
 * Build the wire fragment for one face: `{ temperature?, top_p?, top_k?,
 * min_p? }`, filtered down to the knobs the face actually defines. Values are
 * kept verbatim so `0` reaches the wire.
 * @param sampling - this dispatch's resolved overrides.
 * @param face - the route's wire face.
 * @returns the snake_case fields to merge into the request body.
 */
export function samplingFields(
  sampling: SamplingConfig | undefined,
  face: FaceId,
): Record<string, number> {
  if (sampling === undefined) return {}
  const fields: Record<string, number> = {}
  for (const key of FACE_KEYS[face]) {
    const value = sampling[key]
    if (value === undefined) continue
    fields[WIRE_NAME[key]] = value
  }
  return fields
}

/**
 * The configured knobs this face cannot carry, by wire name — the honest
 * counterpart to the silent drop, fed into the dispatch debug line so "I
 * configured topK and it never appears in the body" is answerable.
 * @param sampling - this dispatch's resolved overrides.
 * @param face - the route's wire face.
 * @returns the dropped wire names, in wire order.
 */
export function droppedSamplingKeys(
  sampling: SamplingConfig | undefined,
  face: FaceId,
): string[] {
  if (sampling === undefined) return []
  const supported = FACE_KEYS[face]
  return SAMPLING_KEYS
    .filter((key) => sampling[key] !== undefined && !supported.includes(key))
    .map((key) => WIRE_NAME[key])
}
