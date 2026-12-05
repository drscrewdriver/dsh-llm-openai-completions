/**
 * Header injection seam: per-route static + dynamic header rules.
 *
 * A rule matches when EITHER
 *   - `providers` names the request's route id (`'opencode-go'`), or
 *   - `baseURL.startsWith(rule.baseURLPrefix)` (an empty prefix never matches —
 *     that would silently touch every request).
 *
 * The route-id arm exists because pi-ai BUILTIN catalog routes (`opencode` /
 * `opencode-go`) declare their endpoint on each catalog MODEL, not on the
 * provider profile, and that endpoint is vendor-controlled (`opencode.ai/...`).
 * A prefix written against a guessed host would silently stop matching the day
 * the vendor moves the path; naming the route is stable by construction.
 *
 * Matched rules merge their `staticHeaders` first; `dynamicHeaders` then
 * overwrite same-named static headers, but only when the dynamic source value
 * exists (currently the single supported source is `'sessionId'`, mirroring
 * pi-ai: no sessionId → no header). Unmatched baseURLs get zero changes, and
 * the input headers object is never mutated.
 * @module dsh-llm-openai-completions/adapter/headers
 */

/** The only dynamic source identifier currently supported. */
export const DYNAMIC_SOURCE_SESSION_ID = 'sessionId'

/** One scoped header rule. */
export interface HeaderRule {
  /**
   * Route ids this rule applies to (e.g. `['opencode-go']`). When present and
   * non-empty, a matching route id is sufficient — `baseURLPrefix` becomes an
   * additional arm rather than a requirement.
   */
  providers?: string[]
  /** The baseURL prefix this rule applies to (empty never matches). */
  baseURLPrefix: string
  /** Header name → dynamic source id; only `'sessionId'` is recognized. */
  dynamicHeaders?: Record<string, string>
  /** Header name → fixed value. */
  staticHeaders?: Record<string, string>
}

/**
 * Whether one rule applies to a request. Route-id membership wins; otherwise
 * the prefix must be non-empty and prefix-match the endpoint.
 * @param rule - the candidate rule.
 * @param baseURL - the resolved endpoint of the selected model.
 * @param provider - the route id (may be undefined for anonymous callers).
 * @returns whether the rule's headers apply.
 */
export function ruleMatches(rule: HeaderRule, baseURL: string, provider?: string): boolean {
  const named = rule.providers
  if (Array.isArray(named) && named.length > 0) {
    if (typeof provider === 'string' && provider.length > 0 && named.includes(provider)) return true
  }
  const prefix = rule.baseURLPrefix
  if (typeof prefix !== 'string' || prefix.length === 0) return false
  return baseURL.startsWith(prefix)
}

/**
 * Apply header rules for a request: static headers first, dynamic headers
 * (same-named ones win) only when their source value is present.
 * Pure function — returns a new headers object.
 * @param base - the headers to start from (never mutated).
 * @param rules - the live rule table.
 * @param baseURL - the resolved endpoint of the selected model.
 * @param sessionId - the session identity, when the caller has one.
 * @param provider - the route id, for `providers`-scoped rules.
 * @returns the input object itself when no rule matched.
 */
export function applyHeaderRules(
  base: Record<string, string>,
  rules: readonly HeaderRule[] | undefined,
  baseURL: string,
  sessionId: string | undefined,
  provider?: string,
): Record<string, string> {
  if (!rules || rules.length === 0) return base
  let merged: Record<string, string> | undefined
  for (const rule of rules) {
    if (!ruleMatches(rule, baseURL, provider)) continue
    merged ??= { ...base }
    for (const [name, value] of Object.entries(rule.staticHeaders ?? {})) {
      merged[name] = value
    }
    for (const [name, source] of Object.entries(rule.dynamicHeaders ?? {})) {
      if (source !== DYNAMIC_SOURCE_SESSION_ID) continue // unknown source: ignore
      if (sessionId === undefined || sessionId.length === 0) continue // no value → no header
      merged[name] = sessionId
    }
  }
  return merged ?? base
}
