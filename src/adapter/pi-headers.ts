/**
 * Transport-level header injection seam for EVERY pi-ai route.
 *
 * `headers.ts` applies the same rule shape inside this plugin's own dispatch,
 * which only ever runs for taken-over routes. That leaves a structural gap for
 * pi-ai BUILTIN catalog routes such as `opencode` / `opencode-go`: their
 * endpoint is declared on each catalog MODEL (`model.baseUrl`), so the profile
 * carries no provider-level `baseURL`, `isTransportServable()` is false, the
 * route is never taken over, and the in-adapter rule table is dead config for
 * exactly the routes that need it most (OpenCode requires a per-conversation
 * `x-opencode-session` routing header on every call).
 *
 * The host exposes `llm-pi-ai/request-headers` — a waterfall that runs for
 * every pi-ai inference call with the RESOLVED `model.baseUrl`, whoever owns
 * the route. Registering the same rule table there closes the gap without
 * taking the route over: pi-ai keeps serving the request, it just carries the
 * headers the endpoint demands.
 *
 * Semantics are deliberately identical to `applyHeaderRules()` (prefix match,
 * static first, dynamic overwrite, no value → no header, no match → no change)
 * so one configuration table has one meaning on both paths.
 * @module dsh-llm-openai-completions/adapter/pi-headers
 */

import { applyHeaderRules } from './headers.ts'
import type { HeaderRule } from './headers.ts'

/** The routing metadata the `llm-pi-ai/request-headers` waterfall hands over. */
export interface PiRequestHeaderContext {
  readonly provider?: string
  readonly model?: string
  readonly sessionId?: string
  readonly purpose?: string
  /** Resolved endpoint of the model selected for this call. */
  readonly baseURL?: string
}

/**
 * Apply the rule table to a WHATWG `Headers` instance.
 *
 * The waterfall hands listeners a `Headers` object (not a plain record), so
 * this adapter converts, delegates the decision to the pure rule evaluator,
 * and converts back. Returning the INPUT instance unchanged when nothing
 * matched keeps the no-rule case allocation-free and indistinguishable from a
 * listener that never ran.
 * @param headers - the fresh per-dispatch headers from pi-ai.
 * @param rules - the live rule table.
 * @param context - routing metadata (only `baseURL` and `sessionId` are read).
 * @returns the same instance when no rule matched, else a new `Headers`.
 */
export function applyHeaderRulesToHeaders(
  headers: Headers,
  rules: readonly HeaderRule[] | undefined,
  context: PiRequestHeaderContext,
): Headers {
  if (!rules || rules.length === 0) return headers
  const baseURL = typeof context.baseURL === 'string' ? context.baseURL : ''
  if (baseURL.length === 0) return headers
  // Fold the current headers into a plain record so the SAME evaluator decides
  // both paths; header names keep their original casing (HTTP is case-blind,
  // and pi-ai's own writers use the profile's spelling).
  const flat: Record<string, string> = {}
  headers.forEach((value, name) => {
    flat[name] = value
  })
  const merged = applyHeaderRules(flat, rules, baseURL, context.sessionId, context.provider)
  if (merged === flat) return headers // no rule matched — leave the instance alone
  const next = new Headers()
  for (const [name, value] of Object.entries(merged)) next.set(name, value)
  return next
}
