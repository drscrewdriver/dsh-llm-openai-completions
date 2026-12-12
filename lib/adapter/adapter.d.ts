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
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm';
import type { SamplingConfig } from './sampling.ts';
import type { DegenerationPolicy } from './degeneration.ts';
import type { ProviderResolver } from './config.ts';
import type { HeaderRule } from './headers.ts';
import type { PromptSourceRegistry } from './prompt-source.ts';
/**
 * Live policy knobs resolved per stream (volatile settings): the emergency
 * modality fallback and extra input modalities merged into the model's
 * declared `input` (the host pi-ai schema caps `input` at text|image, so
 * video/audio declarations live here, keyed by 'provider/model' or 'provider').
 */
export interface AdapterPolicy {
    modalFallback: 'refuse' | 'mask';
    extraInputs: Record<string, string[]>;
    /** Per-baseURL-prefix header rules (static + dynamic sessionId), applied before fetch. */
    headerRules: HeaderRule[];
    /**
     * Per 'provider/model' / 'provider' sampling overrides for this dispatch:
     * `temperature` fills only an unset caller value; `topP` / `topK` / `minP`
     * are injected straight into the wire body (the host has no field for them).
     */
    sampling: Record<string, SamplingConfig>;
    /**
     * The stream-degeneration guard: when a route falls into a repetition loop
     * the dispatch aborts with `DEGENERATE` instead of streaming gibberish to
     * the end of the token budget (see `degeneration.ts` for the measurements).
     * Absent = `DEFAULT_DEGENERATION` (callers that predate the field keep the
     * guard on, which is the safe direction).
     */
    degeneration?: DegenerationPolicy;
}
/** Minimal attachment-store face for resolving durable media bytes at runtime. */
export interface AttachmentStoreLike {
    readImage(ref: unknown, signal?: AbortSignal): Promise<{
        data: Uint8Array;
    }>;
    readFileStream?(ref: unknown, signal?: AbortSignal): AsyncIterable<Uint8Array>;
}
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
export declare class OpenAiCompletionsAdapter {
    private readonly resolveProvider;
    private readonly resolveAttachments;
    private readonly resolveApiKey;
    private readonly promptSources;
    private readonly resolvePolicy;
    constructor(resolveProvider: ProviderResolver, resolveAttachments: () => AttachmentStoreLike | undefined, resolveApiKey: (options: GenerateOptions, apiKeyEnv: string | undefined) => Promise<string | undefined>, promptSources: PromptSourceRegistry, resolvePolicy?: () => AdapterPolicy);
    /**
     * Collect the bytes of every media block in the request into a map keyed by
     * attachment id: images through `readImage`, files through
     * `readFileStream` (verbatim chunked reads concatenated).
     */
    private collectMedia;
    /**
     * Stream one model call: gate → prompt source → collect → serialize →
     * fetch → SSE → translate.
     * @param options - the fully-assembled harness request.
     * @returns the chunk stream (text / reasoning / tool-call / usage / finish).
     */
    stream(input: GenerateOptions): AsyncIterable<StreamChunk>;
    /**
     * Escalation memory: how many repeat-penalty boosts one route currently
     * carries, and until when. Bounded (two levels, ten minutes) so a route that
     * keeps degenerating lands on the documented ceiling instead of climbing
     * forever, and so the boost cannot outlive the condition it answers.
     */
    private readonly escalations;
    /**
     * The measured ladder (repetition 1.05→1.1, presence 0.3→0.6): the range the
     * user asked for, with the second step reachable only after a second trip.
     * Level 1 is deliberately the mild end — a heavy multiplicative penalty on a
     * small quantized model mangles tool-call JSON, which trades one failure for
     * another.
     */
    private static readonly ESCALATION_STEPS;
    /** How long one boost stays in effect after the trip that earned it. */
    private static readonly ESCALATION_TTL_MS;
    /**
     * Bump one route's escalation after a degeneration trip (capped at the last
     * step) and restart its clock.
     * @param route - `provider/model`.
     */
    private recordEscalation;
    /**
     * Drop one route's escalation — a healthy completion is the evidence that the
     * route can produce sane output again.
     * @param route - `provider/model`.
     */
    private clearEscalation;
    /**
     * The penalties a route currently earns from the guard, as camelCase config
     * names so the face filter stays the single gate.
     * @param route - `provider/model`.
     * @returns the overrides, or an empty object when the route is healthy/expired.
     */
    private escalationOverrides;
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
     */
    private guarded;
}
