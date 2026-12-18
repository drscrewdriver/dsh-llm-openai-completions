import { isVolatile } from '@deepseek-ai/cosmokit';
import z from '@deepseek-ai/schemastery';
import { credentialRef } from '@deepseek-ai/dsh-credentials';
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment';
import { LlmError } from '@deepseek-ai/dsh-llm';
import { OpenAiCompletionsAdapter } from "./adapter/adapter.js";
import { providerResolverOf } from "./adapter/config.js";
import { faceOf } from "./adapter/face.js";
import { droppedSamplingKeys, resolveSampling, samplingFields } from "./adapter/sampling.js";
import { DEFAULT_DEGENERATION, resolveDegeneration } from "./adapter/degeneration.js";
import { applyHeaderRulesToHeaders } from "./adapter/pi-headers.js";
import { PI_AI_NAMESPACE, takeoverRouteSet } from "./adapter/identify.js";
import { PromptSourceRegistry } from "./adapter/prompt-source.js";
import { readSection } from "./settings-read.js";
import { buildVideoTool } from "./video-tool.js";
/** The settings namespace of the pi-ai data plane (re-exported for consumers). */
export { PI_AI_NAMESPACE };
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
});
/** Settings defaults, kept in lockstep with the schema defaults above. */
export const DEFAULT_CONFIG = {
    enabled: false,
    providers: [],
    modalFallback: 'refuse',
    extraInputs: {},
    sampling: {},
    degeneration: DEFAULT_DEGENERATION,
    videoTool: true,
    headerRules: [],
};
/** Settings namespace owned by this plugin. */
export const SETTINGS_NAMESPACE = 'llm-openai-completions';
/** Host services this plugin's dispatch path consumes (declarative inject). */
export const inject = ['credentials', 'attachments', 'tools'];
/** Read a `.volatile()` field: a live ref on DSH 0.1.7+, a plain value otherwise. */
function readLive(value, fallback) {
    if (isVolatile(value)) {
        const snapshot = value.get();
        return (snapshot === undefined ? fallback : snapshot);
    }
    return value ?? fallback;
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
let legacyRead;
function installLegacySection(ctx, config) {
    ;
    ctx.inject(['settings'], (sctx) => {
        const settings = sctx.settings;
        if (typeof settings?.register !== 'function' || typeof settings.describe === 'function')
            return;
        const scope = settings.register(SETTINGS_NAMESPACE, Config, { base: config });
        legacyRead = () => scope.get();
        sctx.effect(() => () => {
            legacyRead = undefined;
        });
        scope.watch?.(() => { });
    });
}
/**
 * Resolve the route's API key, version- and environment-conditional: the
 * credentials service first (the web Models page writes there), then the
 * launch environment (exists on every line), then the raw process
 * environment. All empty is a loud MISSING_CREDENTIAL — a keyless request
 * would only produce an opaque gateway 401.
 */
async function resolveApiKey(ctx, apiKeyEnv) {
    if (apiKeyEnv === undefined)
        return undefined;
    const credentials = ctx.get('credentials');
    let value;
    if (credentials?.resolve !== undefined) {
        const resolved = await credentials.resolve(credentialRef(apiKeyEnv));
        if (resolved !== undefined)
            value = resolved.value;
    }
    if (value === undefined || value.length === 0) {
        const ambient = launchEnvironmentOf(ctx).get(apiKeyEnv);
        if (ambient !== undefined && ambient.value.length > 0)
            value = ambient.value;
    }
    if (value === undefined || value.length === 0)
        value = process.env[apiKeyEnv];
    if (value === undefined || value.length === 0) {
        throw new LlmError(`llm-openai-completions: no credential for the route's "${apiKeyEnv}" reference — store it through the credentials service (the web Models page writes it) or export it in the launching environment`, 'MISSING_CREDENTIAL');
    }
    return value;
}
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
function readVideoRegistered(tools) {
    if (typeof tools.get !== 'function')
        return 'unknown';
    try {
        return tools.get('read_video') === undefined ? 'absent' : 'registered';
    }
    catch {
        return 'unknown';
    }
}
/** Message of an unknown thrown value, for logging and the duplicate check. */
function messageOf(error) {
    return error instanceof Error ? error.message : String(error);
}
/**
 * Host duplicate-insert error for this tool: `tool "read_video" is already
 * registered…`. The wording differs by layer (`(for a per-agent variant…)` on
 * the global one, `in this scope` on a scoped one), so match the invariant
 * "is already registered" + the tool name and nothing else — every other
 * registration failure has to stay loud.
 */
function isDuplicateReadVideo(error) {
    const message = messageOf(error);
    return message.includes('is already registered') && message.includes('read_video');
}
/**
 * Plugin body.
 * @param ctx - host context carrying llm / settings / credentials services.
 * @param config - composition entry (volatile fields arrive as live refs).
 */
export function apply(ctx, config = DEFAULT_CONFIG) {
    installLegacySection(ctx, config);
    const current = () => {
        const base = legacyRead?.() ?? config;
        return {
            enabled: readLive(base.enabled, false),
            providers: readLive(base.providers, []),
            modalFallback: readLive(base.modalFallback, 'refuse'),
            extraInputs: readLive(base.extraInputs, {}),
            sampling: readLive(base.sampling, {}),
            degeneration: resolveDegeneration(readLive(base.degeneration, undefined)),
            videoTool: readLive(base.videoTool, true),
            headerRules: readLive(base.headerRules, []),
        };
    };
    const promptSources = new PromptSourceRegistry();
    const adapter = new OpenAiCompletionsAdapter(
    // Live data-plane lookup: the llm-pi-ai section as describe() reports it
    // (undefined when pi-ai is not composed — takeover then resolves nothing).
    (provider) => providerResolverOf(readSection(ctx, PI_AI_NAMESPACE)?.value)(provider), 
    // The attachment service may register after apply; resolve it lazily on
    // every stream (media-bearing requests only), never during apply.
    () => ctx.get('attachments'), (options, apiKeyEnv) => resolveApiKey(ctx, apiKeyEnv), promptSources, 
    // Live policy knobs (mask fallback + extra modalities), re-read per stream.
    () => {
        const cfg = current();
        return { modalFallback: cfg.modalFallback, extraInputs: cfg.extraInputs, headerRules: cfg.headerRules, sampling: cfg.sampling, degeneration: cfg.degeneration };
    });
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
    const tools = ctx.get('tools');
    if (typeof tools?.register === 'function') {
        const probe = readVideoRegistered(tools);
        if (probe === 'registered') {
            ctx.logger?.debug?.('[llm-openai-completions] read_video is already registered by another mount; skipping');
        }
        else {
            try {
                tools.register(buildVideoTool(() => ctx.get('attachments'), () => ({ videoTool: current().videoTool })));
            }
            catch (error) {
                if (!isDuplicateReadVideo(error))
                    throw error;
                ctx.logger?.debug?.('[llm-openai-completions] read_video is already registered by another mount: %s', messageOf(error));
            }
            if (probe === 'unknown') {
                ctx.logger?.debug?.('[llm-openai-completions] tools service exposes no usable get() probe; duplicate read_video detection relies on the registration error alone');
            }
        }
    }
    else {
        ctx.logger?.debug?.('[llm-openai-completions] no tools service mounted; read_video not registered');
    }
    // Take over the llm/stream waterfall for taken-over routes. prepend keeps
    // this listener OUTERMOST (runs last), so a takeover short-circuits pi-ai;
    // global crosses the fiber boundary — LlmRuntime originates the waterfall
    // from its own fiber, which a fiber-local listener never sees.
    const on = ctx.on;
    on('llm/stream', async function* (options, next) {
        const cfg = current();
        const piAi = readSection(ctx, PI_AI_NAMESPACE)?.value;
        // The judgment itself filters unservable routes (no provider-level
        // baseURL — pi-ai builtin catalog providers like opencode-go), so every
        // consumer reads one and the same effectively-taken-over set.
        const routes = takeoverRouteSet(cfg.enabled, cfg.providers, piAi);
        const route = String(options.provider);
        const takeOver = routes !== null && routes.has(route);
        ctx.logger?.debug?.('[llm-openai-completions] stream provider=%s model=%s effort=%s enabled=%s routes=%j takeOver=%s', route, String(options.model), String(options.reasoningEffort), cfg.enabled, routes !== null ? [...routes] : [], takeOver);
        // Sampling reconciliation line: logged even for an unconfigured route
        // (`resolved={}`) so "configured but never applied" is answerable, and
        // `dropped` names the knobs the route's face cannot carry (e.g. `top_k`
        // and `min_p` on the Responses face).
        const resolvedSampling = resolveSampling(cfg.sampling, route, String(options.model));
        const routeFace = faceOf(piAi?.providers?.[route]);
        ctx.logger?.debug?.('[llm-openai-completions] sampling resolved=%j face=%s keys=%j dropped=%j', resolvedSampling ?? {}, routeFace, Object.keys(samplingFields(resolvedSampling, routeFace)), droppedSamplingKeys(resolvedSampling, routeFace));
        if (takeOver) {
            yield* adapter.stream(options);
            return;
        }
        yield* next();
    }, { prepend: true, global: true });
    // The prompt-source seam: dsh-promptbook-class consumers register a source
    // and it applies to every taken-over dispatch (see AGENTS.md for the
    // contract). Zero behavior when no source is registered.
    const face = {
        registerPromptSource: (source) => promptSources.register(source),
    };
    ctx.provide('llmOpenaiCompletions', {
        ...face,
        // Hosted surface = the models of the currently taken-over routes, from
        // the live llm-pi-ai section. Empty while the switch is off — honest by
        // construction, since dispatch only rewrites prompts on taken-over routes.
        listHostedModels() {
            const cfg = current();
            const piAi = readSection(ctx, PI_AI_NAMESPACE)?.value;
            const routes = takeoverRouteSet(cfg.enabled, cfg.providers, piAi);
            if (routes === null)
                return [];
            const hosted = [];
            for (const [provider, profile] of Object.entries(piAi?.providers ?? {})) {
                if (!routes.has(provider) || !Array.isArray(profile.models))
                    continue;
                for (const model of profile.models) {
                    const id = typeof model['id'] === 'string' ? model['id'] : undefined;
                    if (id === undefined)
                        continue;
                    hosted.push({
                        provider,
                        id,
                        ...typeof model['name'] === 'string' ? { name: model['name'] } : {},
                    });
                }
            }
            return hosted;
        },
    });
    ctx.logger?.info?.('[llm-openai-completions] short-circuit listener registered (prepend+global); switch is %s', String(current().enabled));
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
        const onWaterfall = ctx.on;
        onWaterfall('llm-pi-ai/request-headers', (request, headers, next) => {
            const base = next();
            const rules = current().headerRules;
            if (!Array.isArray(rules) || rules.length === 0)
                return base;
            return applyHeaderRulesToHeaders(base, rules, request ?? {});
        }, { global: true });
    }
}
