import { describe, expect, it } from 'vitest'
import { applyHeaderRulesToHeaders } from '../src/adapter/pi-headers.ts'
import type { HeaderRule } from '../src/adapter/headers.ts'

const OPENCODE: HeaderRule[] = [{
  providers: ['opencode-go'],
  baseURLPrefix: '',
  dynamicHeaders: { 'x-opencode-session': 'sessionId' },
}]

describe('applyHeaderRulesToHeaders', () => {
  it('injects the session header for a route-scoped rule on a catalog endpoint', () => {
    // opencode-go's real catalog endpoint: model-level, NOT the provider profile.
    const headers = applyHeaderRulesToHeaders(
      new Headers({ 'content-type': 'application/json' }),
      OPENCODE,
      { provider: 'opencode-go', baseURL: 'https://opencode.ai/inference/go', sessionId: 'sess-1' },
    )
    expect(headers.get('x-opencode-session')).toBe('sess-1')
    expect(headers.get('content-type')).toBe('application/json')
  })

  it('still matches a plain baseURL prefix rule', () => {
    const rules: HeaderRule[] = [{ baseURLPrefix: 'https://api.opencode.ai', staticHeaders: { 'x-title': 'app' } }]
    const headers = applyHeaderRulesToHeaders(
      new Headers(),
      rules,
      { provider: 'something-else', baseURL: 'https://api.opencode.ai/v1', sessionId: 's' },
    )
    expect(headers.get('x-title')).toBe('app')
  })

  it('returns the SAME Headers instance when nothing matches', () => {
    const original = new Headers({ a: 'b' })
    const out = applyHeaderRulesToHeaders(original, OPENCODE, { provider: 'other', baseURL: 'https://x.example', sessionId: 's' })
    expect(out).toBe(original)
  })

  it('returns the same instance for an empty rule table', () => {
    const original = new Headers({ a: 'b' })
    expect(applyHeaderRulesToHeaders(original, [], { baseURL: 'https://opencode.ai/inference/go' })).toBe(original)
  })

  it('omits the dynamic header when the request has no sessionId', () => {
    const headers = applyHeaderRulesToHeaders(
      new Headers(),
      OPENCODE,
      { provider: 'opencode-go', baseURL: 'https://opencode.ai/inference/go' },
    )
    expect(headers.get('x-opencode-session')).toBeNull()
  })

  it('does not inject when the route is unnamed and the endpoint does not match', () => {
    const headers = applyHeaderRulesToHeaders(
      new Headers(),
      [{ baseURLPrefix: 'https://api.opencode.ai', staticHeaders: { 'x-title': 'app' } }],
      { provider: 'opencode-go', baseURL: 'https://opencode.ai/inference/go' },
    )
    expect(headers.get('x-title')).toBeNull()
  })
})
