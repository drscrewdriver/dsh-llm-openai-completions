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
import type { Context } from '@deepseek-ai/cordis'
import type { Volatile } from '@deepseek-ai/cosmokit'
import { isVolatile } from '@deepseek-ai/cosmokit'
import z from '@deepseek-ai/schemastery'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { OpenAiCompletionsAdapter } from './adapter/adapter.ts'
import type { AdapterPolicy } from './adapter/adapter.ts'
import { providerResolverOf } from './adapter/config.ts'
import { faceOf } from './adapter/face.ts'
import type { SamplingConfig } from './adapter/sampling.ts'
import { droppedSamplingKeys, resolveSampling, samplingFields } from './adapter/sampling.ts'
import { DEFAULT_DEGENERATION, resolveDegeneration } from './adapter/degeneration.ts'
import type { DegenerationPolicy } from './adapter/degeneration.ts'
import { applyHeaderRules } from './adapter/headers.ts'
import type { HeaderRule } from './adapter/headers.ts'
import { applyHeaderRulesToHeaders } from './adapter/pi-headers.ts'
import type { PiRequestHeaderContext } from './adapter/pi-headers.ts'
import { PI_AI_NAMESPACE, takeoverRouteSet, type PiAiSection } from './adapter/identify.ts'
import { PromptSourceRegistry } from './adapter/prompt-source.ts'
import type { PromptSource, PromptSourceFace } from './adapter/prompt-source.ts'
import { readSection } from './settings-read.ts'
import { buildVideoTool } from './video-tool.ts'

export { type PromptSource, type PromptSourceFace } from './adapter/prompt-source.ts'

/** The settings namespace of the pi-ai data plane (re-exported for consumers). */
export { PI_AI_NAMESPACE }

/** Plugin settings. */
export interface Config {
  /** Master switch: when false every llm-pi-ai stream passes through. */
  enabled: boolean | Volatile<boolean>
  /** Manual takeover list (route ids), on top of the auto-identified set. */
  providers: string[] | Volatile<string[]>
  /**
   * Emergency fallback when the history carries media the target model cannot
   * carry on the selected face: `refuse` (default) keeps the hard gate;
   * `mask` replaces uncarriable media blocks with deterministic meta text so
   * a model switch stays usable. Request-local — session history is untouched.
   */
  modalFallback: 'refuse' | 'mask' | Volatile<'refuse' | 'mask'>
  /**
   * Extra input modalities per 'provider/model' or 'provider' key. The host
   * pi-ai schema caps a model row's `input` at text|image, so video/audio
   * declarations for omni models live here and are unioned into the model's
   * effective `input` during dispatch. Example:
   * `{ "xiaomi/mimo-v2.6-flash": ["video", "audio"] }`.
   */
  extraInputs: Record<string, string[]> | Volatile<Record<string, string[]>>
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
  sampling: Record<string, SamplingConfig> | Volatile<Record<string, SamplingConfig>>
  /**
   * Stream-degeneration guard. A route that falls into a repetition loop (the
   * observed local NVFP4 failure: an ever-growing prefix re-emitted as
   * `NowNow I INowNow I understand...`) is aborted with a `DEGENERATE`
   * failure instead of streaming gibberish to the end of the token budget.
   * Thresholds are the measured ones in `adapter/degeneration.ts`; the whole
   * section is optional and defaults to the guard ON.
   */
  degeneration?: DegenerationPolicy | Volatile<DegenerationPolicy>
  /** Expose the `read_video` tool (registers always; this gate applies per execution). */
  videoTool: boolean | Volatile<boolean>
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
  headerRules: HeaderRule[] | Volatile<HeaderRule[]>
}

/**
 * Composition-entry schema. Every field is `.volatile()`: DSH 0.1.7+ hands
 * `apply` live refs and generates the settings form from the schema alone,
 * so all knobs are runtime-editable without a remount.
 */
export const Config = z.object({
  enabled: z.boolean().default(false).volatile(),
  providers: z.array(z.string()).default([]).volatile(),
  modalFallback: z.union(['refuse', 'mask']).default('refuse').volatile(),
  extraInputs: z.dict(z.array(z.union(['video', 'audio', 'pdf']))).default({}).volatile(),
  sampling: z.dict(z.object({
    temperature: z.number().min(0).max(2),
    topP: z.number().min(0).max(1),
    topK: z.number().min(0).max(1000),
    minP: z.number().min(0).max(1),
    repetitionPenalty: z.number().min(1).max(2),
    presencePenalty: z.number().min(0).max(2),
  })).default({}).volatile(),
  /**
   * Stream-degeneration guard: a local route that falls into a repetition loop
   * is aborted with `DEGENERATE` instead of streaming gibberish to the end of
   * the budget, and the loop never reaches the transcript because the tail is
   * held for `holdChars`. Defaults are the measured ones
   * (`adapter/degeneration.ts`).
   */
  degeneration: z.object({
    enabled: z.boolean().default(DEFAULT_DEGENERATION.enabled),
    windowChars: z.number().min(200).default(DEFAULT_DEGENERATION.windowChars),
    minChars: z.number().min(200).default(DEFAULT_DEGENERATION.minChars),
    holdChars: z.number().min(0).max(4000).default(DEFAULT_DEGENERATION.holdChars),
    maxZip: z.number().min(0).max(1).default(DEFAULT_DEGENERATION.maxZip),
    minRepeat: z.number().min(0).max(1).default(DEFAULT_DEGENERATION.minRepeat),
    minPeriodChars: z.number().min(1).default(DEFAULT_DEGENERATION.minPeriodChars),
    minUnitLines: z.number().min(1).default(DEFAULT_DEGENERATION.minUnitLines),
    maxBlockChars: z.number().min(1000).default(DEFAULT_DEGENERATION.maxBlockChars),
  }).default(DEFAULT_DEGENERATION).volatile(),
  videoTool: z.boolean().default(true).volatile(),
  headerRules: z.array(z.object({
    providers: z.array(z.string()).default([]),
    baseURLPrefix: z.string().default(''),
    dynamicHeaders: z.dict(z.string()).default({}),
    staticHeaders: z.dict(z.string()).default({}),
  })).default([]).volatile(),
})

/** Settings defaults, kept in lockstep with the schema defaults above. */
export const DEFAULT_CONFIG: Config = {
  enabled: false,
  providers: [],
  modalFallback: 'refuse',
  extraInputs: {},
  sampling: {},
  degeneration: DEFAULT_DEGENERATION,
  videoTool: true,
  headerRules: [],
}

/** Settings namespace owned by this plugin. */
export const SETTINGS_NAMESPACE = 'llm-openai-completions'

/** Host services this plugin's dispatch path consumes (declarative inject). */
export const inject = ['credentials', 'attachments', 'tools']

/** Read a `.volatile()` field: a live ref on DSH 0.1.7+, a plain value otherwise. */
function readLive<T>(value: T | Volatile<T> | undefined, fallback: T): T {
  if (isVolatile(value)) {
    const snapshot = value.get()
    return (snapshot === undefined ? fallback : snapshot) as T
  }
  return (value as T | undefined) ?? fallback
}

/**
 * Legacy (≤ 0.1.6) settings face: install a registered section so the switch
 * and manual list are runtime-editable and the namespace is VISIBLE to other
 * plugins — dsh-thinking-levels reads `llm-openai-completions` through
 * `settings.get(ns)` on these hosts, which resolves only registered
 * namespaces. On 0.1.7+ the composition entry IS the section (declarative,
 * `describe()`-visible) and `settings.register` no longer exists, so the
 * install is a no-op there — the discriminator is the service's own shape
 * (`register` present, `describe` absent), never a version guess.
 */
let legacyRead: (() => Config) | undefined

function installLegacySection(ctx: Context, config: Config): void {
  ;(ctx as unknown as {
    inject(deps: string[], fn: (sctx: { settings: unknown; effect(cleanup: () => (() => void) | void, label?: string): void }) => void): void
  }).inject(['settings'], (sctx) => {
    const settings = sctx.settings as {
      register?: (ns: string, schema: unknown, options?: { base?: unknown }) => {
        get(): unknown
        watch?(callback: () => void): () => void
      }
      describe?: unknown
    }
    if (typeof settings?.register !== 'function' || typeof settings.describe === 'function') return
    const scope = settings.register(SETTINGS_NAMESPACE, Config, { base: config })
    legacyRead = () => scope.get() as Config
    sctx.effect(() => () => {
      legacyRead = undefined
    })
    scope.watch?.(() => {})
  })
}

/**
 * Resolve the route's API key, version- and environment-conditional: the
 * credentials service first (the web Models page writes there), then the
 * launch environment (exists on every line), then the raw process
 * environment. All empty is a loud MISSING_CREDENTIAL — a keyless request
 * would only produce an opaque gateway 401.
 */
async function resolveApiKey(ctx: Context, apiKeyEnv: string | undefined): Promise<string | undefined> {
  if (apiKeyEnv === undefined) return undefined
  const credentials = ctx.get('credentials') as { resolve?: (ref: unknown) => Promise<{ value: string } | undefined> } | undefined
  let value: string | undefined
  if (credentials?.resolve !== undefined) {
    const resolved = await credentials.resolve(credentialRef(apiKeyEnv))
    if (resolved !== undefined) value = resolved.value
  }
  if (value === undefined || value.length === 0) {
    const ambient = launchEnvironmentOf(ctx).get(apiKeyEnv)
    if (ambient !== undefined && ambient.value.length > 0) value = ambient.value
  }
  if (value === undefined || value.length === 0) value = process.env[apiKeyEnv]
  if (value === undefined || value.length === 0) {
    throw new LlmError(
      `llm-openai-completions: no credential for the route's "${apiKeyEnv}" reference — store it through the credentials service (the web Models page writes it) or export it in the launching environment`,
      'MISSING_CREDENTIAL',
    )
  }
  return value
}

/** The `tools` service faces this plugin uses: insert, plus the `get` probe. */
interface ToolsFace {
  register?: (definition: unknown) => unknown
  get?: (name: string) => unknown
}

/** One mount-probe verdict; `unknown` means the host told us nothing either way. */
type RegistrationProbe = 'registered' | 'absent' | 'unknown'

/**
 * Probe the tools service for an existing `read_video` registration.
 *
 * The fact "read_video is registered" is owned by the service, so probing it
 * survives a second MODULE instance of this plugin — dshmarket's hot-mount tree
 * and the profile bundle layer resolve separate copies, and a module-level flag
 * would be per copy (issue #1). `unknown` covers hosts older than the probe
 * (`get` absent) and a `get` that throws: the caller then relies on the
 * duplicate-error fallback instead of guessing.
 */
function readVideoRegistered(tools: ToolsFace): RegistrationProbe {
  if (typeof tools.get !== 'function') return 'unknown'
  try {
    return tools.get('read_video') === undefined ? 'absent' : 'registered'
  } catch {
    return 'unknown'
  }
}

/** Message of an unknown thrown value, for logging and the duplicate check. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Host duplicate-insert error for this tool: `tool "read_video" is already
 * registered…`. The wording differs by layer (`(for a per-agent variant…)` on
 * the global one, `in this scope` on a scoped one), so match the invariant
 * "is already registered" + the tool name and nothing else — every other
 * registration failure has to stay loud.
 */
function isDuplicateReadVideo(error: unknown): boolean {
  const message = messageOf(error)
  return message.includes('is already registered') && message.includes('read_video')
}

/**
 * Plugin body.
 * @param ctx - host context carrying llm / settings / credentials services.
 * @param config - composition entry (volatile fields arrive as live refs).
 */
export function apply(ctx: Context, config: Config = DEFAULT_CONFIG): void {
  installLegacySection(ctx, config)
  // Live configuration: the legacy registered section (≤ 0.1.6, user edits
  // layered over the entry base) wins when installed; otherwise the 0.1.7+
  // composition entry with its volatile refs.
/** The plugin's live configuration with volatile refs already resolved. */
interface ResolvedConfig {
  enabled: boolean
  providers: string[]
  modalFallback: 'refuse' | 'mask'
  extraInputs: Record<string, string[]>
  sampling: Record<string, SamplingConfig>
  degeneration: DegenerationPolicy
  videoTool: boolean
  headerRules: HeaderRule[]
}

  const current = (): ResolvedConfig => {
    const base = legacyRead?.() ?? config
    return {
      enabled: readLive(base.enabled, false),
      providers: readLive(base.providers, []),
      modalFallback: readLive<'refuse' | 'mask'>(base.modalFallback, 'refuse'),
      extraInputs: readLive<Record<string, string[]>>(base.extraInputs, {}),
      sampling: readLive<Record<string, SamplingConfig>>(base.sampling, {}),
      degeneration: resolveDegeneration(readLive<Partial<DegenerationPolicy> | undefined>(base.degeneration, undefined)),
      videoTool: readLive<boolean>(base.videoTool, true),
      headerRules: readLive<HeaderRule[]>(base.headerRules, []),
    }
  }

  const promptSources = new PromptSourceRegistry()
  const adapter = new OpenAiCompletionsAdapter(
    // Live data-plane lookup: the llm-pi-ai section as describe() reports it
    // (undefined when pi-ai is not composed — takeover then resolves nothing).
    (provider) => providerResolverOf(readSection<PiAiSection>(ctx, PI_AI_NAMESPACE)?.value)(provider),
    // The attachment service may register after apply; resolve it lazily on
    // every stream (media-bearing requests only), never during apply.
    () => ctx.get('attachments') as never,
    (options, apiKeyEnv) => resolveApiKey(ctx, apiKeyEnv),
    promptSources,
    // Live policy knobs (mask fallback + extra modalities), re-read per stream.
    (): AdapterPolicy => {
      const cfg = current()
      return { modalFallback: cfg.modalFallback, extraInputs: cfg.extraInputs, headerRules: cfg.headerRules, sampling: cfg.sampling, degeneration: cfg.degeneration }
    },
  )

  // The read_video tool: registers once per process (tool visibility is
  // session-global), while the `videoTool` setting gates each execution —
  // a settings edit applies without a remount.
  //
  // Idempotent across DOUBLE MOUNTS (issue #1): one process can mount this
  // plugin twice — dshmarket's hot-mount tree plus the profile bundle layer —
  // and the host refuses the second `read_video` insert (`tool "read_video" is
  // already registered`), which aborted the whole activation. Probe first (the
  // service owns the fact, so this crosses module instances), then fall back to
  // the duplicate-error check for hosts without `get` — and rethrow anything
  // that is not a duplicate, so a host contract change stays visible rather
  // than being swallowed.
  const tools = ctx.get('tools') as ToolsFace | undefined
  if (typeof tools?.register === 'function') {
    const probe = readVideoRegistered(tools)
    if (probe === 'registered') {
      ctx.logger?.debug?.('[llm-openai-completions] read_video is already registered by another mount; skipping')
    } else {
      try {
        tools.register(buildVideoTool(
          () => ctx.get('attachments'),
          () => ({ videoTool: current().videoTool }),
        ))
      } catch (error) {
        if (!isDuplicateReadVideo(error)) throw error
        ctx.logger?.debug?.(
          '[llm-openai-completions] read_video is already registered by another mount: %s', messageOf(error))
      }
      if (probe === 'unknown') {
        ctx.logger?.debug?.(
          '[llm-openai-completions] tools service exposes no usable get() probe; duplicate read_video detection relies on the registration error alone')
      }
    }
  } else {
    ctx.logger?.debug?.('[llm-openai-completions] no tools service mounted; read_video not registered')
  }

  // Take over the llm/stream waterfall for taken-over routes. prepend keeps
  // this listener OUTERMOST (runs last), so a takeover short-circuits pi-ai;
  // global crosses the fiber boundary — LlmRuntime originates the waterfall
  // from its own fiber, which a fiber-local listener never sees.
  const on = ctx.on as unknown as (
    event: string,
    handler: (options: GenerateOptions, next: () => AsyncIterable<StreamChunk>) => AsyncIterable<StreamChunk>,
    options?: { prepend?: boolean; global?: boolean },
  ) => void
  on('llm/stream', async function* (options, next) {
    const cfg = current()
    const piAi = readSection<PiAiSection>(ctx, PI_AI_NAMESPACE)?.value
    // The judgment itself filters unservable routes (no provider-level
    // baseURL — pi-ai builtin catalog providers like opencode-go), so every
    // consumer reads one and the same effectively-taken-over set.
    const routes = takeoverRouteSet(cfg.enabled, cfg.providers, piAi)
    const route = String(options.provider)
    const takeOver = routes !== null && routes.has(route)
    ctx.logger?.debug?.(
      '[llm-openai-completions] stream provider=%s model=%s effort=%s enabled=%s routes=%j takeOver=%s',
      route, String(options.model), String(options.reasoningEffort),
      cfg.enabled, routes !== null ? [...routes] : [], takeOver,
    )
    // Sampling reconciliation line: logged even for an unconfigured route
    // (`resolved={}`) so "configured but never applied" is answerable, and
    // `dropped` names the knobs the route's face cannot carry (e.g. `top_k`
    // and `min_p` on the Responses face).
    const resolvedSampling = resolveSampling(cfg.sampling, route, String(options.model))
    const routeFace = faceOf(piAi?.providers?.[route])
    ctx.logger?.debug?.(
      '[llm-openai-completions] sampling resolved=%j face=%s keys=%j dropped=%j',
      resolvedSampling ?? {}, routeFace,
      Object.keys(samplingFields(resolvedSampling, routeFace)),
      droppedSamplingKeys(resolvedSampling, routeFace),
    )
    if (takeOver) {
      yield* adapter.stream(options)
      return
    }
    yield* next()
  }, { prepend: true, global: true })

  // The prompt-source seam: dsh-promptbook-class consumers register a source
  // and it applies to every taken-over dispatch (see AGENTS.md for the
  // contract). Zero behavior when no source is registered.
  const face: PromptSourceFace = {
    registerPromptSource: (source: PromptSource) => promptSources.register(source),
  }
  ;(ctx as unknown as { provide(name: string, api: unknown): void }).provide('llmOpenaiCompletions', {
    ...face,
    // Hosted surface = the models of the currently taken-over routes, from
    // the live llm-pi-ai section. Empty while the switch is off — honest by
    // construction, since dispatch only rewrites prompts on taken-over routes.
    listHostedModels(): Array<{ provider: string; id: string; name?: string }> {
      const cfg = current()
      const piAi = readSection<PiAiSection>(ctx, PI_AI_NAMESPACE)?.value
      const routes = takeoverRouteSet(cfg.enabled, cfg.providers, piAi)
      if (routes === null) return []
      const hosted: Array<{ provider: string; id: string; name?: string }> = []
      for (const [provider, profile] of Object.entries(piAi?.providers ?? {})) {
        if (!routes.has(provider) || !Array.isArray(profile.models)) continue
        for (const model of profile.models) {
          const id = typeof model['id'] === 'string' ? model['id'] : undefined
          if (id === undefined) continue
          hosted.push({
            provider,
            id,
            ...typeof model['name'] === 'string' ? { name: model['name'] } : {},
          })
        }
      }
      return hosted
    },
  })

  ctx.logger?.info?.('[llm-openai-completions] short-circuit listener registered (prepend+global); switch is %s', String(current().enabled))

  // Header rules on the ROUTES THIS PLUGIN DOES NOT SERVE.
  //
  // The dispatch above only reaches taken-over routes, so a route pi-ai keeps
  // serving itself never saw `headerRules` — and pi-ai BUILTIN catalog routes
  // (`opencode` / `opencode-go`) can never be taken over: their endpoint is
  // declared on each catalog MODEL, so the profile has no provider-level
  // `baseURL` and `isTransportServable()` is false by construction. OpenCode
  // requires a per-conversation `x-opencode-session` header on every call, so
  // without this listener the one route that most needs the seam is the one
  // route the seam cannot reach.
  //
  // `llm-pi-ai/request-headers` is a host waterfall that runs for EVERY pi-ai
  // inference call with the RESOLVED model endpoint, whoever owns the route.
  // Rules apply identically here (same table, same evaluator), and an empty
  // table makes this listener a pure passthrough.
  if (typeof on === 'function') {
    // `on` is typed above for the two-argument llm/stream waterfall; this host
    // waterfall is three-argument (request, headers, next), so it needs its own
    // signature view of the same registration entry.
    const onWaterfall = ctx.on as unknown as (
      event: string,
      handler: (request: PiRequestHeaderContext, headers: Headers, next: () => Headers) => Headers,
      options?: { global?: boolean },
    ) => (() => void) | undefined
    onWaterfall('llm-pi-ai/request-headers', (request, headers, next) => {
      const base = next()
      const rules = current().headerRules
      if (!Array.isArray(rules) || rules.length === 0) return base
      return applyHeaderRulesToHeaders(base, rules, request ?? {})
    }, { global: true })
  }
}
