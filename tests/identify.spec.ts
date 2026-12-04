import { describe, expect, it } from 'vitest'
import {
  declaresThinking,
  identifyTakeoverProviders,
  isCustomOpenAiGateway,
  isTransportServable,
  takeoverRouteSet,
  type PiAiSection,
} from '../src/adapter/identify.ts'

const customThinkingProvider = {
  local35b: {
    api: 'openai-completions',
    baseURL: 'http://192.168.100.242:8200/v1',
    models: [
      { id: 'Qwen3.6-35B-A3B', reasoningEfforts: { off: null, high: 'high' } },
    ],
  },
}

describe('isCustomOpenAiGateway', () => {
  it('explicit api: openai-completions is custom', () => {
    expect(isCustomOpenAiGateway({ api: 'openai-completions', baseURL: 'http://x/v1' })).toBe(true)
  })

  it('a non-official baseURL without api field is custom', () => {
    expect(isCustomOpenAiGateway({ baseURL: 'http://192.168.100.242:8200/v1' })).toBe(true)
  })

  it('official hosts are not custom', () => {
    expect(isCustomOpenAiGateway({ baseURL: 'https://api.openai.com/v1' })).toBe(false)
    expect(isCustomOpenAiGateway({ baseURL: 'https://api.deepseek.com/v1' })).toBe(false)
    expect(isCustomOpenAiGateway({ baseURL: 'https://openrouter.ai/api/v1' })).toBe(false)
  })

  it('a route with neither api nor baseURL is not custom (catalog route)', () => {
    expect(isCustomOpenAiGateway({ models: [] })).toBe(false)
    expect(isCustomOpenAiGateway(undefined)).toBe(false)
  })
})

describe('declaresThinking', () => {
  it('true when a model carries a reasoningEfforts table', () => {
    expect(declaresThinking(customThinkingProvider.local35b)).toBe(true)
  })

  it('false when reasoningEfforts is false (thinking off)', () => {
    expect(declaresThinking({ models: [{ id: 'm', reasoningEfforts: false }] })).toBe(false)
  })

  it('false when no models or no table', () => {
    expect(declaresThinking({ models: [{ id: 'm' }] })).toBe(false)
    expect(declaresThinking({ models: [] })).toBe(false)
    expect(declaresThinking(undefined)).toBe(false)
  })
})

describe('identifyTakeoverProviders', () => {
  it('finds custom + thinking providers only', () => {
    const section: PiAiSection = {
      providers: {
        ...customThinkingProvider,
        xiaomi: { apiKeyEnv: 'XIAOMI_API_KEY', models: [{ id: 'mimo-v2.5' }] },
        official: { baseURL: 'https://api.deepseek.com/v1', models: [{ id: 'm', reasoningEfforts: { high: 'high' } }] },
        customNoThink: { api: 'openai-completions', baseURL: 'http://y/v1', models: [{ id: 'm' }] },
      },
    }
    expect(identifyTakeoverProviders(section)).toEqual(['local35b'])
  })

  it('scans modelOverrides for thinking declaration', () => {
    const section: PiAiSection = {
      providers: {
        overridesOnly: {
          api: 'openai-completions',
          baseURL: 'http://z/v1',
          modelOverrides: { m: { reasoningEfforts: { high: 'high' } } },
        },
      },
    }
    expect(identifyTakeoverProviders(section)).toEqual(['overridesOnly'])
  })

  it('empty when the section is absent or has no providers', () => {
    expect(identifyTakeoverProviders(undefined)).toEqual([])
    expect(identifyTakeoverProviders({})).toEqual([])
  })
})

describe('takeoverRouteSet — the dispatch judgment (pure manual membership)', () => {
  it('disabled switch takes over nothing (null)', () => {
    expect(takeoverRouteSet(false, ['local35b'])).toBeNull()
  })

  it('enabled takes over exactly the servable manual list (the checkbox is the truth, gated by servability)', () => {
    const piAi: PiAiSection = {
      providers: {
        local35b: { api: 'openai-completions', baseURL: 'http://192.168.100.242:8200/v1', models: [{ id: 'm' }] },
        'manual-route': { api: 'openai-completions', baseURL: 'http://gw/m1', models: [{ id: 'm' }] },
      },
    }
    expect(takeoverRouteSet(true, ['local35b', 'manual-route'], piAi)).toEqual(new Set(['local35b', 'manual-route']))
  })

  it('auto-identified routes are NOT implicitly taken over (explicit opt-in only)', () => {
    expect(takeoverRouteSet(true, [])).toEqual(new Set())
  })

  it('filters out listed-but-unservable routes at the judgment itself (opencode-go catalog provider)', () => {
    const piAi: PiAiSection = {
      providers: {
        // pi-ai builtin catalog: endpoint on each MODEL, none at provider level.
        'opencode-go': { models: [{ id: 'deepseek-v4.1-flash' }] },
        custom: { api: 'openai-completions', baseURL: 'http://192.168.100.242:8200/v1', models: [{ id: 'm' }] },
      },
    }
    // Both listed; only the servable custom gateway survives the judgment.
    expect(takeoverRouteSet(true, ['opencode-go', 'custom'], piAi)).toEqual(new Set(['custom']))
    // FAIL-CLOSED: without the data plane servability cannot be verified, so
    // nothing is taken over and pi-ai serves everything natively. The old
    // assertion ("pure manual set preserved") locked a fail-open bypass of
    // the servable gate — a bug, not a contract.
    expect(takeoverRouteSet(true, ['opencode-go', 'custom'])).toEqual(new Set())
  })

  it('third-party registerAdapter routes (our-free-model / workbuddy / trae) are excluded from takeover — source-boundary fixture', () => {
    // Real third-party route ids (dsh-our-free-model / dsh-workbuddy-connect /
    // dsh-connect-trae) injected via ctx.llm.registerAdapter. They are listed
    // in the manual providers list (old data / user paste), but their profiles
    // live in the plugins' OWN settings namespaces — never in the llm-pi-ai
    // data plane. Product boundary (user-confirmed 2026-12-04): this transport
    // never touches third-party routes; they pass to their own adapters.
    const manualProviders = [
      'our-free-model', 'our-free-model-region', 'workbuddy', 'trae', 'trae-global', 'qoder',
      'custom', // the user's genuine llm-pi-ai data-plane gateway
    ]
    const piAi: PiAiSection = {
      providers: {
        custom: { api: 'openai-completions', baseURL: 'http://192.168.100.242:8200/v1', models: [{ id: 'm' }] },
        // NOTE: no profile for any third-party route — they are not on this data plane.
      },
    }
    expect(takeoverRouteSet(true, manualProviders, piAi)).toEqual(new Set(['custom']))
    // Fail-closed still holds with third-party ids listed and no data plane.
    expect(takeoverRouteSet(true, manualProviders)).toEqual(new Set())
  })
})

describe('isTransportServable — dispatch guards pi-ai builtin catalog routes', () => {
  it('opencode-go / opencode: no provider-level baseURL (endpoint lives on each model) -> NOT servable', () => {
    // Mirrors llm-pi-ai's catalog: `piProvider.baseUrl` is undefined; the
    // address sits on every catalog model. Listing such a route for takeover
    // must pass it through to pi-ai instead of throwing NO_ADAPTER.
    expect(isTransportServable({ models: [{ id: 'deepseek-v4.1-flash' }] })).toBe(false)
    expect(isTransportServable({ env: ['OPENCODE_API_KEY'] })).toBe(false)
    expect(isTransportServable(undefined)).toBe(false)
  })

  it('a custom gateway with a provider-level baseURL IS servable', () => {
    expect(isTransportServable({ api: 'openai-completions', baseURL: 'http://192.168.100.242:8200/v1' })).toBe(true)
  })

  it('empty or non-string baseURL is NOT servable', () => {
    expect(isTransportServable({ baseURL: '' })).toBe(false)
    expect(isTransportServable({ baseURL: 123 })).toBe(false)
  })
})
