import { describe, expect, it } from 'vitest'
import { providerResolverOf } from '../src/adapter/config.ts'
import { Config, DEFAULT_CONFIG } from '../src/index.ts'
import { DEFAULT_DEGENERATION } from '../src/adapter/degeneration.ts'

/** The llm-pi-ai section a describe() read would return. */
const piAiOf = (section: unknown) => section as import('../src/adapter/identify.ts').PiAiSection
/** Compatibility stub factory: the old get-based face, now unwrapped at the call site. */
const settingsOf = (sections: Record<string, unknown>) => sections

describe('providerResolverOf — model capability resolution', () => {
  it('resolves baseURL and models from the llm-pi-ai section', () => {
    const settings = settingsOf({
      'llm-pi-ai': {
        providers: {
          'local-35b': {
            baseURL: 'http://192.168.100.242:8200/v1',
            models: [{ id: 'Qwen3.6-35B-A3B', input: ['text', 'image'] }],
          },
        },
      },
    })
    const info = providerResolverOf(piAiOf(settings['llm-pi-ai']))('local-35b')
    expect(info?.baseURL).toBe('http://192.168.100.242:8200/v1')
    expect(info?.models['Qwen3.6-35B-A3B']?.vision).toBe(true)
  })

  it('unknown provider resolves to undefined', () => {
    const settings = settingsOf({ 'llm-pi-ai': { providers: {} } })
    expect(providerResolverOf(piAiOf(settings['llm-pi-ai']))('nope')).toBeUndefined()
  })

  it('missing settings service resolves to undefined', () => {
    expect(providerResolverOf(undefined)('local-35b')).toBeUndefined()
  })

  it('a bare reasoningEfforts table is NOT effort-capable (Qwen3.6 toggle-only)', () => {
    const settings = settingsOf({
      'llm-pi-ai': {
        providers: {
          'local-35b': {
            baseURL: 'http://host/v1',
            models: [{
              id: 'Qwen3.6-35B-A3B',
              reasoningEfforts: { off: null, high: 'high' },
              compat: { thinkingFormat: 'qwen' },
            }],
          },
        },
      },
    })
    const model = providerResolverOf(piAiOf(settings['llm-pi-ai']))('local-35b')?.models['Qwen3.6-35B-A3B']
    expect(model?.supportsReasoningEffort).toBe(false)
    expect(model?.thinkingFormat).toBe('qwen')
    expect(model?.reasoningEfforts).toEqual({ off: null, high: 'high' })
  })

  it('explicit compat.supportsReasoningEffort marks an effort-capable model (Qwen3.8)', () => {
    const settings = settingsOf({
      'llm-pi-ai': {
        providers: {
          'local-35b': {
            baseURL: 'http://host/v1',
            models: [{
              id: 'Qwen3.8-27B',
              reasoningEfforts: { off: null, high: 'high', max: 'max' },
              compat: { supportsReasoningEffort: true, thinkingFormat: 'openai' },
            }],
          },
        },
      },
    })
    const model = providerResolverOf(piAiOf(settings['llm-pi-ai']))('local-35b')?.models['Qwen3.8-27B']
    expect(model?.supportsReasoningEffort).toBe(true)
  })

  it('model without input inherits the route defaultInput (vision gateway, pi-ai fallback)', () => {
    const settings = settingsOf({
      'llm-pi-ai': {
        providers: {
          'local-35b': {
            baseURL: 'http://host/v1',
            defaultInput: ['text', 'image'],
            models: [{ id: 'Qwen3.6-35B-A3B' }],
          },
        },
      },
    })
    const model = providerResolverOf(piAiOf(settings['llm-pi-ai']))('local-35b')?.models['Qwen3.6-35B-A3B']
    expect(model?.vision).toBe(true)
  })

  it('model with an explicit text-only input overrides a vision defaultInput', () => {
    const settings = settingsOf({
      'llm-pi-ai': {
        providers: {
          'local-35b': {
            baseURL: 'http://host/v1',
            defaultInput: ['text', 'image'],
            models: [{ id: 'Qwen3.6-35B-A3B', input: ['text'] }],
          },
        },
      },
    })
    const model = providerResolverOf(piAiOf(settings['llm-pi-ai']))('local-35b')?.models['Qwen3.6-35B-A3B']
    expect(model?.vision).toBe(false)
  })

  it('model without compat inherits the route compat (thinkingFormat)', () => {
    const settings = settingsOf({
      'llm-pi-ai': {
        providers: {
          'local-35b': {
            baseURL: 'http://host/v1',
            compat: { thinkingFormat: 'qwen', supportsReasoningEffort: false },
            models: [{ id: 'Qwen3.6-35B-A3B' }],
          },
        },
      },
    })
    const model = providerResolverOf(piAiOf(settings['llm-pi-ai']))('local-35b')?.models['Qwen3.6-35B-A3B']
    expect(model?.thinkingFormat).toBe('qwen')
    expect(model?.supportsReasoningEffort).toBe(false)
  })
})

describe('degeneration config surface', () => {
  it('keeps DEFAULT_CONFIG.degeneration in lockstep with DEFAULT_DEGENERATION', () => {
    // Two write points, one truth: the zod default and the code default must be
    // field-for-field identical, or a settings row and a bare dispatch disagree.
    expect(DEFAULT_CONFIG.degeneration).toEqual(DEFAULT_DEGENERATION)
  })

  it('declares both structural keys on the schema with the measured defaults', () => {
    // The settings form is generated from the schema, so a key missing here is
    // a knob the user cannot reach even though the policy honours it.
    const nodes = (Config as unknown as { dict: { degeneration: { dict: Record<string, { meta?: { default?: number } }> } } })
      .dict.degeneration.dict
    expect(nodes.minPeriodChars?.meta?.default).toBe(DEFAULT_DEGENERATION.minPeriodChars)
    expect(nodes.minUnitLines?.meta?.default).toBe(DEFAULT_DEGENERATION.minUnitLines)
    expect(DEFAULT_DEGENERATION.minPeriodChars).toBe(48)
    expect(DEFAULT_DEGENERATION.minUnitLines).toBe(3)
  })
})
