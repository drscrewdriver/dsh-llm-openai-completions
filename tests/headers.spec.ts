import { describe, expect, it } from 'vitest'
import { applyHeaderRules, DYNAMIC_SOURCE_SESSION_ID } from '../src/adapter/headers.ts'
import type { HeaderRule } from '../src/adapter/headers.ts'

describe('applyHeaderRules', () => {
  const base = { 'content-type': 'application/json' }

  it('injects static + dynamic headers on prefix match', () => {
    const rules: HeaderRule[] = [{
      baseURLPrefix: 'https://api.opencode.ai',
      staticHeaders: { 'x-static': 'v1' },
      dynamicHeaders: { 'x-opencode-session': DYNAMIC_SOURCE_SESSION_ID },
    }]
    const out = applyHeaderRules(base, rules, 'https://api.opencode.ai/v1', 'sess-1')
    expect(out['x-static']).toBe('v1')
    expect(out['x-opencode-session']).toBe('sess-1')
    expect(out['content-type']).toBe('application/json')
  })

  it('leaves headers untouched when the prefix does not match', () => {
    const rules: HeaderRule[] = [{ baseURLPrefix: 'https://other.example', staticHeaders: { 'x-static': 'v1' } }]
    expect(applyHeaderRules(base, rules, 'https://api.opencode.ai/v1', 'sess-1')).toEqual(base)
  })

  it('skips the dynamic header when sessionId is missing', () => {
    const rules: HeaderRule[] = [{ baseURLPrefix: 'https://api.opencode.ai', dynamicHeaders: { 'x-opencode-session': DYNAMIC_SOURCE_SESSION_ID } }]
    expect(applyHeaderRules(base, rules, 'https://api.opencode.ai/v1', undefined)).toEqual(base)
  })

  it('dynamic header overwrites a same-named static header', () => {
    const rules: HeaderRule[] = [{
      baseURLPrefix: 'https://api.opencode.ai',
      staticHeaders: { 'x-opencode-session': 'static-fallback' },
      dynamicHeaders: { 'x-opencode-session': DYNAMIC_SOURCE_SESSION_ID },
    }]
    expect(applyHeaderRules(base, rules, 'https://api.opencode.ai', 'sess-9')['x-opencode-session']).toBe('sess-9')
  })

  it('empty prefix never matches', () => {
    const rules: HeaderRule[] = [{ baseURLPrefix: '', staticHeaders: { 'x-static': 'v1' } }]
    expect(applyHeaderRules(base, rules, 'https://anything.example', 'sess-1')).toEqual(base)
  })

  it('ignores unknown dynamic sources', () => {
    const rules: HeaderRule[] = [{ baseURLPrefix: 'https://api.opencode.ai', dynamicHeaders: { 'x-evil': 'process.env' } }]
    expect(applyHeaderRules(base, rules, 'https://api.opencode.ai', 'sess-1')).toEqual(base)
  })

  it('does not mutate the input headers object', () => {
    const rules: HeaderRule[] = [{ baseURLPrefix: 'https://api.opencode.ai', staticHeaders: { 'x-static': 'v1' } }]
    const snapshot = { ...base }
    applyHeaderRules(base, rules, 'https://api.opencode.ai', 'sess-1')
    expect(base).toEqual(snapshot)
  })
})
