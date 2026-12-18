/**
 * The openai-completions-compatible transport: streams one model call against
 * a custom OpenAI-compatible gateway with behavior that never guesses.
 *
 * `system` is always `role: "system"` (a custom gateway must never receive
 * `developer`), thinking is serialized from the model's capability
 * (`enable_thinking` / `chat_template_kwargs` / `reasoning_effort`), and the
 * receive side splits Qwen3-style `</think>` content — independently of pi-ai.
 *
 * Multimodal true-send: media bytes (image / audio / video / PDF) are
 * collected from the attachment service BEFORE serialization, the modality
 * gate refuses undeclared modalities before anything is sent, and the
 * registered prompt source (if any) rewrites the system prompt and tool
 * descriptions on the way through.
 * @module dsh-llm-openai-completions/adapter
 */

import { LlmError, attributionHeaders } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { serializeRequest, enforceModalities, mediaTypeFromName } from './serialize.ts'
import type { ImageSource, MediaMap, WireableMessage } from './serialize.ts'
import { serializeAnthropic, translateAnthropic } from './anthropic.ts'
import { serializeResponses, translateResponses } from './responses.ts'
import { rootFor } from './face.ts'
import { maskUncarriableMedia, withExtraInputs } from './mask.ts'
import {
  REPEAT_PENALTY_LEVELS,
  repeatPenaltyFloor,
  resolveSampling,
  samplingFields,
  withRepeatPenaltyBoost,
  withSampling,
} from './sampling.ts'
import type { SamplingConfig } from './sampling.ts'
import { DegenerationGuard, DEFAULT_DEGENERATION } from './degeneration.ts'
import type { DegenerationPolicy } from './degeneration.ts'
import { parseSse } from './sse.ts'
import { translate } from './translate.ts'
import type { ProviderResolver } from './config.ts'
import { applyHeaderRules } from './headers.ts'
import type { HeaderRule } from './headers.ts'
import type { PromptSourceRegistry } from './prompt-source.ts'
import type { DegenerationChannel } from './degeneration.ts'

/**
 * The degeneration-relevant content of one chunk: which channel it belongs to
 * and the delta text. One place decides, so the guard's observation and the
 * hold accounting can never disagree about what counts as streamed content.
 * @param chunk - one streamed chunk.
 * @returns the channel + delta, or `undefined` for structural chunks.
 */
function deltaOf(chunk: StreamChunk): { channel: DegenerationChannel; text: string } | undefined {
  switch (chunk.type) {
    case 'text-delta': return { channel: 'text', text: chunk.text }
    case 'reasoning-delta': return { channel: 'reasoning', text: chunk.text }
    case 'tool-call-delta': return { channel: 'arguments', text: chunk.argumentsDelta }
    default: return undefined
  }
}

/**
 * Live policy knobs resolved per stream (volatile settings): the emergency
 * modality fallback and extra input modalities merged into the model's
 * declared `input` (the host pi-ai schema caps `input` at text|image, so
 * video/audio declarations live here, keyed by 'provider/model' or 'provider').
 */
export interface AdapterPolicy {
  modalFallback: 'refuse' | 'mask'
  extraInputs: Record<string, string[]>
  /** Per-baseURL-prefix header rules (static + dynamic sessionId), applied before fetch. */
  headerRules: HeaderRule[]
  /**
   * Per 'provider/model' / 'provider' sampling overrides for this dispatch:
   * `temperature` fills only an unset caller value; `topP` / `topK` / `minP`
   * are injected straight into the wire body (the host has no field for them).
   */
  sampling: Record<string, SamplingConfig>
  /**
   * The stream-degeneration guard: when a route falls into a repetition loop
   * the dispatch aborts with `DEGENERATE` instead of streaming gibberish to
   * the end of the token budget (see `degeneration.ts` for the measurements).
   * Absent = `DEFAULT_DEGENERATION` (callers that predate the field keep the
   * guard on, which is the safe direction).
   */
  degeneration?: DegenerationPolicy
}

/** Map an HTTP status to the harness failure code vocabulary. */
function httpErrorCode(status: number): string {
  if (status === 401 || status === 403) return 'AUTH'
  if (status === 429) return 'RATE_LIMIT'
  if (status >= 500) return 'SERVER'
  if (status === 400) return 'INVALID_REQUEST'
  return 'TRANSPORT'
}

/** The capability used when the model id is not declared: no thinking, text-only. */
const UNKNOWN_CAPABILITY = { supportsReasoningEffort: false, reasoningEfforts: {}, input: ['text'], vision: false } as const

/** Minimal attachment-store face for resolving durable media bytes at runtime. */
export interface AttachmentStoreLike {
  readImage(ref: unknown, signal?: AbortSignal): Promise<{ data: Uint8Array }>
  readFileStream?(ref: unknown, signal?: AbortSignal): AsyncIterable<Uint8Array>
}

/** Upper bound for one inlined video (official-doc规模: 20 MB). */
const MAX_INLINE_VIDEO_BYTES = 20 * 1024 * 1024

/**
 * Transport for custom openai-completions gateways. It is NOT registered with
 * the llm service — the short-circuit listener in the host plugin calls
 * `stream` directly for taken-over routes, so unmounting the plugin falls
 * back to pi-ai with no registration identity to unwind.
 * @param resolveProvider - live provider lookup (from the llm-pi-ai section).
 * @param resolveAttachments - lazy attachment-store lookup (for media);
 *   may resolve to undefined when the host lacks an attachment service.
 * @param resolveApiKey - live credential resolution for the route's
 *   `apiKeyEnv` reference (credentials service, launch environment fallback).
 * @param promptSources - the prompt-source registry applied to every
 *   taken-over dispatch (zero behavior when empty).
 */
export class OpenAiCompletionsAdapter {
  constructor(
    private readonly resolveProvider: ProviderResolver,
    private readonly resolveAttachments: () => AttachmentStoreLike | undefined,
    private readonly resolveApiKey: (options: GenerateOptions, apiKeyEnv: string | undefined) => Promise<string | undefined>,
    private readonly promptSources: PromptSourceRegistry,
    private readonly resolvePolicy: () => AdapterPolicy = () => ({ modalFallback: 'refuse', extraInputs: {}, headerRules: [], sampling: {}, degeneration: DEFAULT_DEGENERATION }),
  ) {}

  /**
   * Collect the bytes of every media block in the request into a map keyed by
   * attachment id: images through `readImage`, files through
   * `readFileStream` (verbatim chunked reads concatenated).
   */
  private async collectMedia(options: GenerateOptions): Promise<MediaMap> {
    const media: MediaMap = new Map()
    const store = this.resolveAttachments()
    const needsMedia = options.messages.some((message) =>
      (message.content ?? []).some((block) => block.type === 'image' || block.type === 'file'))
    if (!needsMedia) return media
    if (store === undefined) {
      throw new LlmError(
        `provider "${String(options.provider)}" has no attachment store to resolve media content.`,
        'UNSUPPORTED_CONTENT',
      )
    }
    for (const message of options.messages) {
      for (const block of message.content ?? []) {
        if (block.type === 'image') {
          const id = block.attachment.attachmentId
          if (media.has(id)) continue
          const { data } = await store.readImage(block.attachment, options.signal)
          media.set(id, { mediaType: block.attachment.mediaType, data })
        } else if (block.type === 'file') {
          const ref = block.attachment as { attachmentId?: unknown; name?: unknown }
          const id = typeof ref.attachmentId === 'string' ? ref.attachmentId : undefined
          if (id === undefined || media.has(id)) continue
          const mediaType = mediaTypeFromName(ref.name)
          if (mediaType === undefined) continue // not an inlinable media type
          if (store.readFileStream === undefined) {
            throw new LlmError(
              'the mounted attachment provider cannot read verbatim files, so this media attachment cannot be sent',
              'UNSUPPORTED_CONTENT',
            )
          }
          const chunks: Uint8Array[] = []
          let bytes = 0
          for await (const chunk of store.readFileStream(block.attachment, options.signal)) {
            bytes += chunk.byteLength
            if (mediaType.startsWith('video/') && bytes > MAX_INLINE_VIDEO_BYTES) {
              throw new LlmError(
                `video "${String(ref.name ?? 'attachment')}" exceeds the ${MAX_INLINE_VIDEO_BYTES / (1024 * 1024)} MB inline limit`,
                'INVALID_REQUEST',
              )
            }
            chunks.push(chunk)
          }
          media.set(id, { mediaType, data: Buffer.concat(chunks.map((c) => Buffer.from(c))) })
        }
      }
    }
    return media
  }

  /**
   * Stream one model call: gate → prompt source → collect → serialize →
   * fetch → SSE → translate.
   * @param options - the fully-assembled harness request.
   * @returns the chunk stream (text / reasoning / tool-call / usage / finish).
   */
  async *stream(input: GenerateOptions): AsyncIterable<StreamChunk> {
    const provider = this.resolveProvider(input.provider)
    if (provider === undefined) {
      throw new LlmError(
        `provider "${input.provider}" is not configured for the openai-completions adapter`,
        'NO_ADAPTER',
      )
    }
    const policy = this.resolvePolicy()
    let capability = provider.models[input.model] ?? UNKNOWN_CAPABILITY
    // Extra modalities from plugin settings (the host pi-ai schema caps the
    // model row's `input` at text|image): union per 'provider/model', then per
    // provider. Only video/audio/pdf are offered by the settings schema.
    const extra = policy.extraInputs[`${String(input.provider)}/${String(input.model)}`]
      ?? policy.extraInputs[String(input.provider)]
    capability = withExtraInputs(capability, extra)
    // Emergency fallback FIRST: when masking is on, uncarriable media blocks
    // become deterministic text placeholders so the request survives the gate,
    // skips media byte collection, and serializes on every face. Default
    // ('refuse') keeps the hard gate exactly as before.
    let working: GenerateOptions = input
    if (policy.modalFallback === 'mask' && input.purpose !== 'session-title') {
      const masked = maskUncarriableMedia(input.messages as readonly WireableMessage[], capability, provider.face, String(input.model))
      if (masked.records.length > 0) {
        working = { ...input, messages: masked.messages as never }
      }
    }
    // Sampling overrides arrive before the prompt rewrite: this is request
    // assembly, not prompt rewriting. `temperature` only fills an unset caller
    // value (the host loop sets none, so a gateway otherwise samples at its
    // own default); the other knobs ride the wire body further down.
    const configuredSampling = resolveSampling(policy.sampling, String(input.provider), String(input.model))
    working = withSampling(working, configuredSampling)
    const routeKey = `${String(input.provider)}/${String(input.model)}`
    // Modality gate first: an undeclared attachment is refused before any
    // bytes are read or anything is sent (silent loss becomes a loud refusal).
    enforceModalities(working, capability, provider.face)
    // Prompt source seam: consumers rewrite the system prompt / tool
    // descriptions for taken-over dispatches only (scope guarantee).
    const options = this.promptSources.apply(working, String(input.provider))
    const media = await this.collectMedia(options)
    // Vision models keep the lazy image-source path for any image the
    // pre-collection did not cover; non-vision models reject images loudly.
    const image: ImageSource | undefined = capability.vision
      ? {
          readImage: async (ref) => {
            const store = this.resolveAttachments()
            if (store === undefined) {
              throw new LlmError(
                `provider "${String(options.provider)}" has no attachment store to resolve image content.`,
                'UNSUPPORTED_CONTENT',
              )
            }
            const { data } = await store.readImage(ref, options.signal)
            return { mediaType: ref.mediaType, base64: Buffer.from(data).toString('base64') }
          },
        }
      : undefined
    const apiKey = await this.resolveApiKey(options, provider.apiKeyEnv)
    const baseHeaders = {
      'content-type': 'application/json',
      'accept': 'text/event-stream',
      ...attributionHeaders(),
    }
    const face = provider.face
    // Per-face endpoint, auth headers, body, and SSE dialect.
    const endpoint = face === 'anthropic-messages'
      ? `${rootFor(provider.baseURL, face)}/messages`
      : face === 'openai-responses'
        ? `${rootFor(provider.baseURL, face)}/responses`
        : `${provider.baseURL}/chat/completions`
    const headers = face === 'anthropic-messages'
      ? {
          ...baseHeaders,
          ...(apiKey === undefined ? {} : { 'x-api-key': apiKey }),
          'anthropic-version': '2023-06-01',
        }
      : {
          ...baseHeaders,
          ...(apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` }),
        }
    // Sampling knobs the host has no field for (top_p / top_k / min_p /
    // repetition_penalty / presence_penalty) go straight into the body,
    // filtered to what this face actually defines. The configured repeat
    // penalties are the baseline / floor: a route that recently degenerated
    // carries the guard's effective level, which can only raise them.
    const level = this.escalationLevel(routeKey)
    const effectiveSampling = level > 0
      ? withRepeatPenaltyBoost(configuredSampling, level)
      : configuredSampling
    const samplingWire = samplingFields(effectiveSampling, face)
    const degeneration = policy.degeneration ?? DEFAULT_DEGENERATION
    const body = face === 'anthropic-messages'
      ? serializeAnthropic(options, capability, media, samplingWire)
      : face === 'openai-responses'
        ? serializeResponses(options, capability, media, samplingWire)
        : await serializeRequest(options, capability, image, media, samplingWire)

    // Header injection seam: per-baseURL-prefix static + dynamic (sessionId)
    // rules applied after face auth headers, before the fetch — unmatched
    // baseURLs get zero changes.
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId : undefined
    const finalHeaders = applyHeaderRules(headers, policy.headerRules, provider.baseURL, sessionId)

    let response: Response
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: finalHeaders,
        body: JSON.stringify(body),
        signal: options.signal,
      })
    } catch (error) {
      // The caller distinguishes cancellation (signal.aborted) from transport
      // failure; chaining the cause keeps the full diagnosis at every boundary.
      throw new LlmError(
        `${face} request to ${provider.baseURL} failed`,
        'TRANSPORT',
        { cause: error },
      )
    }

    if (!response.ok) {
      let message = `${face} error (HTTP ${response.status})`
      try {
        const parsed = await response.json() as { error?: { message?: string } }
        if (parsed.error?.message !== undefined) message = parsed.error.message
      } catch {
        // Only swallow error-body parsing: the HTTP status still identifies the
        // failure, so malformed gateway JSON must not mask it.
      }
      throw new LlmError(message, httpErrorCode(response.status), { status: response.status })
    }
    if (response.body === null) {
      throw new LlmError(`${face} returned no response body`, 'EMPTY_RESPONSE')
    }

    if (face === 'anthropic-messages') {
      yield* this.guarded(translateAnthropic(parseSse(response.body)), degeneration, routeKey, configuredSampling)
      return
    }
    if (face === 'openai-responses') {
      yield* this.guarded(translateResponses(parseSse(response.body)), degeneration, routeKey, configuredSampling)
      return
    }
    yield* this.guarded(translate(parseSse(response.body)), degeneration, routeKey, configuredSampling)
  }

  /**
   * Escalation memory: how many repeat-penalty boosts one route currently
   * carries, and until when. Bounded (two levels, ten minutes) so a route that
   * keeps degenerating lands on the documented ceiling instead of climbing
   * forever, and so the boost cannot outlive the condition it answers.
   */
  private readonly escalations = new Map<string, { level: number; until: number }>()

  /** How long one boost stays in effect after the trip that earned it. */
  private static readonly ESCALATION_TTL_MS = 10 * 60 * 1000

  /**
   * Bump one route's escalation after a degeneration trip (capped at
   * REPEAT_PENALTY_LEVELS) and restart its clock.
   * @param route - `provider/model`.
   * @returns the new, capped level.
   */
  private recordEscalation(route: string): number {
    const previous = this.escalations.get(route)
    const level = Math.min((previous?.level ?? 0) + 1, REPEAT_PENALTY_LEVELS)
    this.escalations.set(route, { level, until: Date.now() + OpenAiCompletionsAdapter.ESCALATION_TTL_MS })
    return level
  }

  /**
   * Drop one route's escalation — a healthy completion is the evidence that the
   * route can produce sane output again.
   * @param route - `provider/model`.
   */
  private clearEscalation(route: string): void {
    this.escalations.delete(route)
  }

  /**
   * The route's current automatic escalation level, dropping an expired entry.
   * @param route - `provider/model`.
   * @returns 0 when healthy/expired, otherwise the stored level.
   */
  private escalationLevel(route: string): number {
    const entry = this.escalations.get(route)
    if (entry === undefined) return 0
    if (Date.now() >= entry.until) {
      this.escalations.delete(route)
      return 0
    }
    return entry.level
  }

  /**
   * Hold back the tail of the stream so a degenerate loop can be dropped
   * *before* it reaches the transcript, then escalate the route's repeat
   * penalties for the next attempt.
   *
   * The window is the only honest way to satisfy "retract what was already
   * shown": the chunk protocol has no delete, and a consumer that has rendered
   * a delta cannot unsee it. Delaying release by `holdChars` means a verdict
   * (which cannot fire before `minChars`) lands while the first
   * `minChars - holdChars` characters are still unsent, so at most a short
   * prefix of sane text escapes. Nothing pathological is ever emitted, so
   * nothing needs rewriting afterwards — rewriting model output would be a
   * guess, and a guess is exactly what produced the gibberish.
   *
   * A trip throws `DEGENERATE` with the numbers that fired, and records the
   * route so the next dispatch on it carries lighter repeat penalties (see
   * {@link escalationFor}).
   * @param source - the face's chunk stream.
   * @param policy - the live degeneration policy.
   * @param route - `provider/model`, for the failure message and the escalation key.
   * @param configuredSampling - the route's configured baseline; the trip
   *   message reports the effective values computed from it.
   */
  private async *guarded(
    source: AsyncIterable<StreamChunk>,
    policy: DegenerationPolicy,
    route: string,
    configuredSampling: SamplingConfig | undefined,
  ): AsyncGenerator<StreamChunk> {
    if (!policy.enabled) {
      yield* source
      return
    }
    const guard = new DegenerationGuard(policy)
    const hold = Math.max(0, Math.min(policy.holdChars, policy.minChars))
    // Every held chunk is kept verbatim; `heldChars` only counts visible text so
    // block/usage/finish chunks ride along in order but never satisfy the window.
    const held: StreamChunk[] = []
    let heldChars = 0
    for await (const chunk of source) {
      // Three channels, one judgement. `arguments` matters because a quantized
      // route can loop inside a tool call's JSON: nothing renders it, so the
      // repetition only surfaces as a malformed/unusable call at assembly time.
      const delta = deltaOf(chunk)
      if (delta !== undefined) {
        const evidence = guard.observe(delta.channel, delta.text)
        if (evidence !== undefined) {
          held.length = 0
          const levelBefore = this.escalationLevel(route)
          const before = repeatPenaltyFloor(
            levelBefore > 0 ? withRepeatPenaltyBoost(configuredSampling, levelBefore) : configuredSampling,
          )
          const level = this.recordEscalation(route)
          const after = repeatPenaltyFloor(withRepeatPenaltyBoost(configuredSampling, level))
          const raised = after.repetitionPenalty > before.repetitionPenalty
            || after.presencePenalty > before.presencePenalty
          const penaltyNote = raised
            ? `repeat penalties raised for the next attempt (auto level=${level}, repetition_penalty=${after.repetitionPenalty}, presence_penalty=${after.presencePenalty})`
            : `repeat penalties unchanged at ceiling (auto level=${level}, repetition_penalty=${after.repetitionPenalty}, presence_penalty=${after.presencePenalty})`
          throw new LlmError(
            `${route} degenerated into a repetition loop: ${evidence.reason} in ${evidence.channel} `
            + `after ${evidence.chars} chars (zip=${evidence.zip.toFixed(3)}, repeat=${evidence.repeat.toFixed(3)}, `
            + `period=${evidence.period}, unitLines=${evidence.unitLines}); `
            + `held back ${heldChars} chars of the tail, ${penaltyNote}`,
            'DEGENERATE',
          )
        }
        heldChars += delta.text.length
      }
      held.push(chunk)
      while (held.length > 0) {
        const head = held[0]
        const headChars = deltaOf(head)?.text.length ?? 0
        if (heldChars - headChars < hold) break
        held.shift()
        heldChars -= headChars
        yield head
      }
    }
    // Healthy end: release the tail and clear the escalation (the route proved
    // it can produce sane output in this window).
    this.clearEscalation(route)
    while (held.length > 0) yield held.shift() as StreamChunk
  }
}
