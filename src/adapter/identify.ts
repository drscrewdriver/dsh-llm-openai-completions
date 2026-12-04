/**
 * Takeover identification: which llm-pi-ai routes this transport should
 * short-circuit.
 *
 * The functions are the same-origin port of dsh-thinking-levels'
 * `takeover-sync.ts` identification (locked by that repo's unit tests, and by
 * `identify.spec.ts` here) so the transport's dispatch judgment and the
 * control layer's gating cannot drift apart.
 *
 * The judgment (single source of truth is this plugin's own settings section):
 *   takeover(route) = enabled && (manual providers ∪ auto-identified)
 * where auto-identified = custom openai-completions gateway AND thinking
 * declared (a reasoningEfforts table). The manual list covers routes outside
 * the auto criteria (e.g. a vision gateway without thinking); the global
 * `enabled` switch is the off button.
 * @module dsh-llm-openai-completions/adapter/identify
 */

/** The settings namespace holding the provider/model data plane. */
export const PI_AI_NAMESPACE = 'llm-pi-ai'

/** One model row of the llm-pi-ai section (minimal face). */
export interface PiAiModelRow {
  id?: unknown
  reasoningEfforts?: unknown
  compat?: unknown
}

/** One provider profile of the llm-pi-ai section (minimal face). */
export interface PiAiProviderProfile {
  api?: unknown
  baseURL?: unknown
  models?: unknown
  compat?: unknown
  /** Other profile fields (apiKeyEnv, displayName, modelOverrides, …). */
  [key: string]: unknown
}

/** The llm-pi-ai section slice this module reads. */
export interface PiAiSection {
  providers?: Record<string, PiAiProviderProfile>
}

/** Hosts that are NOT a custom gateway (official OpenAI-compatible endpoints). */
const OFFICIAL_HOST_RE = /(?:^|\.)(?:deepseek\.com|openai\.com|openrouter\.ai|anthropic\.com|googleapis\.com|ai\.google\.dev|mistral\.ai|x\.ai)$/i

/** Whether a value looks like a declared reasoningEfforts table. */
function isEffortsTable(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Whether a provider profile targets a CUSTOM openai-completions gateway:
 * explicit `api: openai-completions`, or a baseURL that is not an official
 * host. Catalog routes without either (e.g. xiaomi via pi-ai discovery) are
 * not custom and are left alone.
 */
export function isCustomOpenAiGateway(profile: PiAiProviderProfile | undefined): boolean {
  if (profile === undefined) return false
  if (profile.api === 'openai-completions') return true
  const baseURL = profile.baseURL
  if (typeof baseURL !== 'string' || baseURL.length === 0) return false
  try {
    return !OFFICIAL_HOST_RE.test(new URL(baseURL).hostname)
  } catch {
    return false
  }
}

/** The model rows a profile declares, from models[] then modelOverrides. */
function modelRows(profile: PiAiProviderProfile): PiAiModelRow[] {
  const rows: PiAiModelRow[] = []
  if (Array.isArray(profile.models)) {
    rows.push(...profile.models.filter((row): row is PiAiModelRow => typeof row === 'object' && row !== null))
  }
  if (typeof profile.modelOverrides === 'object' && profile.modelOverrides !== null && !Array.isArray(profile.modelOverrides)) {
    rows.push(...Object.values(profile.modelOverrides).filter((row): row is PiAiModelRow => typeof row === 'object' && row !== null))
  }
  return rows
}

/**
 * Whether a provider declares thinking: at least one model row carries a
 * reasoningEfforts table (thinking on). `false` (thinking off) and absent
 * both mean no thinking.
 */
export function declaresThinking(profile: PiAiProviderProfile | undefined): boolean {
  if (profile === undefined) return false
  return modelRows(profile).some((row) => isEffortsTable(row.reasoningEfforts))
}

/**
 * Identify the providers the transport auto-adopts: custom gateway AND
 * thinking declared. Order is stable (the section's own provider order).
 */
export function identifyTakeoverProviders(section: PiAiSection | undefined): string[] {
  const providers = section?.providers
  if (typeof providers !== 'object' || providers === null) return []
  return Object.entries(providers)
    .filter(([, profile]) => isCustomOpenAiGateway(profile) && declaresThinking(profile))
    .map(([id]) => id)
}

/**
 * The dispatch judgment over one request's provider route. Two dimensions:
 *  1. user intent — the capability card's per-route takeover checkbox writes
 *     exactly `providers` (checked ⇔ route ∈ providers); and
 *  2. servability — a route the transport cannot resolve (no provider-level
 *     `baseURL`) must not be taken over, or dispatch throws NO_ADAPTER and
 *     kills a request pi-ai serves natively. This is the pi-ai BUILTIN catalog
 *     case (`opencode` / `opencode-go`): their endpoint lives on each catalog
 *     MODEL, not on the provider profile. Those routes often reach `providers`
 *     by other paths (built-in presets / legacy auto-sync residue) that the
 *     capability card cannot add or remove, so filtering ONLY at the checkbox
 *     is not enough — the judgment itself must enforce servability.
 *
 * Every consumer (dispatch, `listHostedModels`, and any control-layer gating)
 * reads THIS set, so a listed-but-unservable route is excluded everywhere at
 * once and pi-ai keeps serving it. `piAi` is optional: FAIL-CLOSED — callers
 * without a data plane cannot verify servability, so nothing is taken over
 * (`new Set()`); pi-ai serves everything natively. The old pure-membership
 * fallback was a fail-open bypass of the servable gate and is intentionally
 * gone.
 * @param enabled - the live `enabled` switch.
 * @param manualProviders - the live manual `providers` list.
 * @param piAi - the live llm-pi-ai section, when available, for the
 *   servability filter (a route with no provider-level baseURL is dropped).
 * @returns the set of effectively taken-over routes, or `null` when disabled.
 */
export function takeoverRouteSet(
  enabled: boolean,
  manualProviders: readonly string[],
  piAi?: PiAiSection,
): Set<string> | null {
  if (!enabled) return null
  if (piAi === undefined) return new Set() // fail-closed: no data plane, no takeover
  const routes = new Set<string>()
  for (const id of manualProviders) {
    if (!isTransportServable(piAi.providers?.[id])) continue
    routes.add(id)
  }
  return routes
}

/**
 * Whether this transport can actually SERVE a route: it lives only on the
 * provider-level data plane, so a profile without a provider-level `baseURL`
 * is unresolvable here (`providerResolverOf` returns undefined for it).
 *
 * This matters for pi-ai BUILTIN catalog routes such as `opencode` /
 * `opencode-go`: their endpoint is declared on every catalog MODEL, not on
 * the provider profile (see llm-pi-ai's catalog.spec — `piProvider.baseUrl`
 * is undefined while each `model.baseUrl` is populated). Listing such a route
 * in the manual takeover set must NOT snatch its request: the adapter would
 * throw NO_ADAPTER and kill a request pi-ai serves natively. Dispatch uses
 * this predicate to pass those routes through with `next()` instead.
 *
 * A route the user genuinely repointed at a custom endpoint (provider-level
 * `baseURL` present) stays servable and is still taken over as before.
 * @param profile - the live llm-pi-ai provider profile slice.
 * @returns true when the transport has the provider-level address it needs.
 */
export function isTransportServable(profile: PiAiProviderProfile | undefined): boolean {
  return typeof profile === 'object' && profile !== null
    && typeof profile.baseURL === 'string' && profile.baseURL.length > 0
}
