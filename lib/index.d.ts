/**
 * dsh-llm-openai-completions — host plugin.
 *
 * Takes over streaming for selected custom-provider routes (vLLM / LM Studio /
 * self-hosted OpenAI proxies) through the official `llm/stream` waterfall:
 * the plugin registers a prepend+global listener that, for a taken-over
 * provider, yields its own openai-completions stream instead of calling
 * `next()` (which would reach the pi-ai adapter). No adapter object is
 * registered or mutated, so there is no registration identity to unwind —
 * disabling the switch (or unmounting the plugin) falls through to `next()`
 * and pi-ai serves the route unchanged.
 *
 * Takeover judgment (single source of truth, this plugin's own settings
 * section): `enabled && providers.includes(route)` — pure manual membership.
 * The capability card's per-route takeover checkbox writes exactly this list,
 * so the checkbox, the dispatch, and dsh-thinking-levels' gating all read one
 * truth. The data plane stays in llm-pi-ai, read through `describe()` per
 * request.
 *
 * The adapter never guesses: `system` is always `role: "system"`, thinking is
 * driven by the model's `compat.thinkingFormat`, the receive side splits
 * Qwen3-style `</think>` content, undeclared modalities are refused before
 * send, and a registered prompt source can rewrite the system prompt and tool
 * descriptions (the `llmOpenaiCompletions` service — dsh-promptbook-class
 * consumers, see AGENTS.md).
 */
import type { Context } from '@deepseek-ai/cordis';
import type { Volatile } from '@deepseek-ai/cosmokit';
import z from '@deepseek-ai/schemastery';
import type { SamplingConfig } from './adapter/sampling.ts';
import type { DegenerationPolicy } from './adapter/degeneration.ts';
import type { HeaderRule } from './adapter/headers.ts';
import { PI_AI_NAMESPACE } from './adapter/identify.ts';
export { type PromptSource, type PromptSourceFace } from './adapter/prompt-source.ts';
/** The settings namespace of the pi-ai data plane (re-exported for consumers). */
export { PI_AI_NAMESPACE };
/** Plugin settings. */
export interface Config {
    /** Master switch: when false every llm-pi-ai stream passes through. */
    enabled: boolean | Volatile<boolean>;
    /** Manual takeover list (route ids), on top of the auto-identified set. */
    providers: string[] | Volatile<string[]>;
    /**
     * Emergency fallback when the history carries media the target model cannot
     * carry on the selected face: `refuse` (default) keeps the hard gate;
     * `mask` replaces uncarriable media blocks with deterministic meta text so
     * a model switch stays usable. Request-local — session history is untouched.
     */
    modalFallback: 'refuse' | 'mask' | Volatile<'refuse' | 'mask'>;
    /**
     * Extra input modalities per 'provider/model' or 'provider' key. The host
     * pi-ai schema caps a model row's `input` at text|image, so video/audio
     * declarations for omni models live here and are unioned into the model's
     * effective `input` during dispatch. Example:
     * `{ "xiaomi/mimo-v2.6-flash": ["video", "audio"] }`.
     */
    extraInputs: Record<string, string[]> | Volatile<Record<string, string[]>>;
    /**
     * Per-route sampling overrides for taken-over dispatches, keyed by
     * `provider/model` then `provider` (the `extraInputs` shape). `temperature`
     * is injected only when the caller left it undefined — the host loop never
     * sets one, so a custom gateway would otherwise fall back to its own
     * default (vLLM's 1.0), which some quantized kernels sample
     * catastrophically from. `topP` / `topK` / `minP` have no host field, so
     * they apply whenever configured. `0` is a legal value for all four.
     * `repetitionPenalty` (1–2) and `presencePenalty` (0–2) are the per-route
     * baseline / floor for the degeneration guard: sent on every request, and
     * automatic escalation can only raise them. They are sent only on the
     * `openai-completions` face. `topK` is not sent on the `openai-responses`
     * face and `minP` only on the `openai-completions` face (the other APIs do
     * not define them).
     * Example: `{ "local-35/Qwen4-35B-A3B": { temperature: 0, topP: 0.95, topK: 20,
     * repetitionPenalty: 1.05, presencePenalty: 0.3 } }`.
     */
    sampling: Record<string, SamplingConfig> | Volatile<Record<string, SamplingConfig>>;
    /**
     * Stream-degeneration guard. A route that falls into a repetition loop (the
     * observed local NVFP4 failure: an ever-growing prefix re-emitted as
     * `NowNow I INowNow I understand...`) is aborted with a `DEGENERATE`
     * failure instead of streaming gibberish to the end of the token budget.
     * Thresholds are the measured ones in `adapter/degeneration.ts`; the whole
     * section is optional and defaults to the guard ON.
     */
    degeneration?: DegenerationPolicy | Volatile<DegenerationPolicy>;
    /** Expose the `read_video` tool (registers always; this gate applies per execution). */
    videoTool: boolean | Volatile<boolean>;
    /**
     * Header rules applied to EVERY pi-ai inference call, taken over or not:
     * a rule matches by route id (`providers`) or by `baseURLPrefix`; static
     * headers merge first, dynamic headers (currently only the `'sessionId'`
     * source) overwrite same-named static ones when the value exists. Unmatched
     * requests get zero changes.
     *
     * Two consumers read this one table: the in-adapter path (taken-over routes,
     * `applyHeaderRules` before `fetch`) and the `llm-pi-ai/request-headers`
     * waterfall (every route pi-ai serves itself). The second arm is what makes
     * this config meaningful for pi-ai BUILTIN catalog routes such as
     * `opencode` / `opencode-go`, whose endpoint lives on each catalog model and
     * which are therefore never taken over.
     */
    headerRules: HeaderRule[] | Volatile<HeaderRule[]>;
}
/**
 * Composition-entry schema. Every field is `.volatile()`: DSH 0.1.7+ hands
 * `apply` live refs and generates the settings form from the schema alone,
 * so all knobs are runtime-editable without a remount.
 */
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    enabled: z<boolean, boolean, "volatile-defined">;
    providers: z<NoInfer<string[]>, NoInfer<string[]>, "volatile-defined">;
    modalFallback: z<"refuse" | "mask", "refuse" | "mask", "volatile-defined">;
    extraInputs: z<NoInfer<import("@deepseek-ai/cosmokit").Dict<("audio" | "video" | "pdf")[], string>>, NoInfer<import("@deepseek-ai/cosmokit").Dict<("audio" | "video" | "pdf")[], string>>, "volatile-defined">;
    sampling: z<NoInfer<import("@deepseek-ai/cosmokit").Dict<{
        temperature?: number | null | undefined;
        topP?: number | null | undefined;
        topK?: number | null | undefined;
        minP?: number | null | undefined;
        repetitionPenalty?: number | null | undefined;
        presencePenalty?: number | null | undefined;
    } & import("@deepseek-ai/cosmokit").Dict, string>>, NoInfer<import("@deepseek-ai/cosmokit").Dict<Schemastery.ObjectT<NoInfer<{
        temperature: z<number, number, "plain">;
        topP: z<number, number, "plain">;
        topK: z<number, number, "plain">;
        minP: z<number, number, "plain">;
        repetitionPenalty: z<number, number, "plain">;
        presencePenalty: z<number, number, "plain">;
    }>>, string>>, "volatile-defined">;
    /**
     * Stream-degeneration guard: a local route that falls into a repetition loop
     * is aborted with `DEGENERATE` instead of streaming gibberish to the end of
     * the budget, and the loop never reaches the transcript because the tail is
     * held for `holdChars`. Defaults are the measured ones
     * (`adapter/degeneration.ts`).
     */
    degeneration: z<NoInfer<Schemastery.ObjectS<NoInfer<{
        enabled: z<boolean, boolean, "defined">;
        windowChars: z<number, number, "defined">;
        minChars: z<number, number, "defined">;
        holdChars: z<number, number, "defined">;
        maxZip: z<number, number, "defined">;
        minRepeat: z<number, number, "defined">;
        minPeriodChars: z<number, number, "defined">;
        minUnitLines: z<number, number, "defined">;
        maxBlockChars: z<number, number, "defined">;
    }>>>, NoInfer<Schemastery.ObjectT<NoInfer<{
        enabled: z<boolean, boolean, "defined">;
        windowChars: z<number, number, "defined">;
        minChars: z<number, number, "defined">;
        holdChars: z<number, number, "defined">;
        maxZip: z<number, number, "defined">;
        minRepeat: z<number, number, "defined">;
        minPeriodChars: z<number, number, "defined">;
        minUnitLines: z<number, number, "defined">;
        maxBlockChars: z<number, number, "defined">;
    }>>>, "volatile-defined">;
    videoTool: z<boolean, boolean, "volatile-defined">;
    headerRules: z<NoInfer<({
        providers?: string[] | null | undefined;
        baseURLPrefix?: string | null | undefined;
        dynamicHeaders?: import("@deepseek-ai/cosmokit").Dict<string, string> | null | undefined;
        staticHeaders?: import("@deepseek-ai/cosmokit").Dict<string, string> | null | undefined;
    } & import("@deepseek-ai/cosmokit").Dict)[]>, NoInfer<Schemastery.ObjectT<NoInfer<{
        providers: z<string[], string[], "defined">;
        baseURLPrefix: z<string, string, "defined">;
        dynamicHeaders: z<import("@deepseek-ai/cosmokit").Dict<string, string>, import("@deepseek-ai/cosmokit").Dict<string, string>, "defined">;
        staticHeaders: z<import("@deepseek-ai/cosmokit").Dict<string, string>, import("@deepseek-ai/cosmokit").Dict<string, string>, "defined">;
    }>>[]>, "volatile-defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    enabled: z<boolean, boolean, "volatile-defined">;
    providers: z<NoInfer<string[]>, NoInfer<string[]>, "volatile-defined">;
    modalFallback: z<"refuse" | "mask", "refuse" | "mask", "volatile-defined">;
    extraInputs: z<NoInfer<import("@deepseek-ai/cosmokit").Dict<("audio" | "video" | "pdf")[], string>>, NoInfer<import("@deepseek-ai/cosmokit").Dict<("audio" | "video" | "pdf")[], string>>, "volatile-defined">;
    sampling: z<NoInfer<import("@deepseek-ai/cosmokit").Dict<{
        temperature?: number | null | undefined;
        topP?: number | null | undefined;
        topK?: number | null | undefined;
        minP?: number | null | undefined;
        repetitionPenalty?: number | null | undefined;
        presencePenalty?: number | null | undefined;
    } & import("@deepseek-ai/cosmokit").Dict, string>>, NoInfer<import("@deepseek-ai/cosmokit").Dict<Schemastery.ObjectT<NoInfer<{
        temperature: z<number, number, "plain">;
        topP: z<number, number, "plain">;
        topK: z<number, number, "plain">;
        minP: z<number, number, "plain">;
        repetitionPenalty: z<number, number, "plain">;
        presencePenalty: z<number, number, "plain">;
    }>>, string>>, "volatile-defined">;
    /**
     * Stream-degeneration guard: a local route that falls into a repetition loop
     * is aborted with `DEGENERATE` instead of streaming gibberish to the end of
     * the budget, and the loop never reaches the transcript because the tail is
     * held for `holdChars`. Defaults are the measured ones
     * (`adapter/degeneration.ts`).
     */
    degeneration: z<NoInfer<Schemastery.ObjectS<NoInfer<{
        enabled: z<boolean, boolean, "defined">;
        windowChars: z<number, number, "defined">;
        minChars: z<number, number, "defined">;
        holdChars: z<number, number, "defined">;
        maxZip: z<number, number, "defined">;
        minRepeat: z<number, number, "defined">;
        minPeriodChars: z<number, number, "defined">;
        minUnitLines: z<number, number, "defined">;
        maxBlockChars: z<number, number, "defined">;
    }>>>, NoInfer<Schemastery.ObjectT<NoInfer<{
        enabled: z<boolean, boolean, "defined">;
        windowChars: z<number, number, "defined">;
        minChars: z<number, number, "defined">;
        holdChars: z<number, number, "defined">;
        maxZip: z<number, number, "defined">;
        minRepeat: z<number, number, "defined">;
        minPeriodChars: z<number, number, "defined">;
        minUnitLines: z<number, number, "defined">;
        maxBlockChars: z<number, number, "defined">;
    }>>>, "volatile-defined">;
    videoTool: z<boolean, boolean, "volatile-defined">;
    headerRules: z<NoInfer<({
        providers?: string[] | null | undefined;
        baseURLPrefix?: string | null | undefined;
        dynamicHeaders?: import("@deepseek-ai/cosmokit").Dict<string, string> | null | undefined;
        staticHeaders?: import("@deepseek-ai/cosmokit").Dict<string, string> | null | undefined;
    } & import("@deepseek-ai/cosmokit").Dict)[]>, NoInfer<Schemastery.ObjectT<NoInfer<{
        providers: z<string[], string[], "defined">;
        baseURLPrefix: z<string, string, "defined">;
        dynamicHeaders: z<import("@deepseek-ai/cosmokit").Dict<string, string>, import("@deepseek-ai/cosmokit").Dict<string, string>, "defined">;
        staticHeaders: z<import("@deepseek-ai/cosmokit").Dict<string, string>, import("@deepseek-ai/cosmokit").Dict<string, string>, "defined">;
    }>>[]>, "volatile-defined">;
}>>, "plain">;
/** Settings defaults, kept in lockstep with the schema defaults above. */
export declare const DEFAULT_CONFIG: Config;
/** Settings namespace owned by this plugin. */
export declare const SETTINGS_NAMESPACE = "llm-openai-completions";
/** Host services this plugin's dispatch path consumes (declarative inject). */
export declare const inject: string[];
/**
 * Plugin body.
 * @param ctx - host context carrying llm / settings / credentials services.
 * @param config - composition entry (volatile fields arrive as live refs).
 */
export declare function apply(ctx: Context, config?: Config): void;
