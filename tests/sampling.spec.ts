import { describe, expect, it } from 'vitest'
import {
  droppedSamplingKeys,
  resolveSampling,
  samplingFields,
  withSampling,
} from '../src/adapter/sampling.ts'
import type { SamplingConfig } from '../src/adapter/sampling.ts'

/**
 * The semantics locked here are the ones the feature stands on:
 * `provider/model` beats `provider`, `0` is a real value everywhere, and a
 * face that cannot carry a knob silently drops it (reported, not thrown).
 */

describe('resolveSampling — exact key, then provider fallback', () => {
  it('prefers the exact provider/model key', () => {
    const table: Record<string, SamplingConfig> = {
      'local-35/Qwen4-35B-A3B': { temperature: 0.3 },
      'local-35': { temperature: 0.9 },
    }
    expect(resolveSampling(table, 'local-35', 'Qwen4-35B-A3B')).toEqual({ temperature: 0.3 })
  })

  it('falls back to the provider-wide key', () => {
    const table: Record<string, SamplingConfig> = { 'local-35': { minP: 0.05 } }
    expect(resolveSampling(table, 'local-35', 'any-model')).toEqual({ minP: 0.05 })
  })

  it('lets an exact 0 beat a provider-wide 0.9', () => {
    const table: Record<string, SamplingConfig> = {
      'local-35/Qwen4-35B-A3B': { temperature: 0 },
      'local-35': { temperature: 0.9 },
    }
    expect(resolveSampling(table, 'local-35', 'Qwen4-35B-A3B')?.temperature).toBe(0)
  })

  it('resolves an unconfigured route to undefined', () => {
    expect(resolveSampling({}, 'local-35', 'm')).toBeUndefined()
    expect(resolveSampling(undefined, 'local-35', 'm')).toBeUndefined()
    expect(resolveSampling({ other: { temperature: 1 } }, 'local-35', 'm')).toBeUndefined()
  })

  it('treats an empty or non-object row as unconfigured', () => {
    const table = { 'local-35': {} as SamplingConfig } as Record<string, SamplingConfig>
    expect(resolveSampling(table, 'local-35', 'm')).toBeUndefined()
    const nullish = { 'local-35': null } as unknown as Record<string, SamplingConfig>
    expect(resolveSampling(nullish, 'local-35', 'm')).toBeUndefined()
  })
})

describe('withSampling — fill only an unset temperature', () => {
  it('keeps a caller temperature and returns the same reference', () => {
    const options: { temperature?: number } = { temperature: 0.7 }
    const out = withSampling(options, { temperature: 0 })
    expect(out.temperature).toBe(0.7)
    expect(out).toBe(options)
  })

  it('recognizes a caller temperature of 0 as already given', () => {
    const options: { temperature?: number } = { temperature: 0 }
    const out = withSampling(options, { temperature: 0.9 })
    expect(out.temperature).toBe(0)
    expect(out).toBe(options)
  })

  it('returns the same reference when nothing is configured', () => {
    const options: { temperature?: number } = {}
    const out = withSampling(options, undefined)
    expect(out).toBe(options)
    expect('temperature' in out).toBe(false)
  })

  it('injects a configured 0 (never eaten by a falsy test)', () => {
    const options: { temperature?: number } = {}
    const out = withSampling(options, { temperature: 0 })
    expect(out.temperature).toBe(0)
    expect(out).not.toBe(options)
  })
})

describe('samplingFields — face-filtered wire fragment', () => {
  const everything: SamplingConfig = { temperature: 0.7, topP: 0.95, topK: 20, minP: 0.05 }

  it('emits all four snake_case keys on openai-completions', () => {
    expect(samplingFields(everything, 'openai-completions')).toEqual({
      temperature: 0.7,
      top_p: 0.95,
      top_k: 20,
      min_p: 0.05,
    })
  })

  it('emits three keys on anthropic-messages (no min_p)', () => {
    const fields = samplingFields(everything, 'anthropic-messages')
    expect(fields).toEqual({ temperature: 0.7, top_p: 0.95, top_k: 20 })
    expect('min_p' in fields).toBe(false)
  })

  it('emits two keys on openai-responses (no top_k, no min_p)', () => {
    const fields = samplingFields(everything, 'openai-responses')
    expect(fields).toEqual({ temperature: 0.7, top_p: 0.95 })
    expect('top_k' in fields).toBe(false)
    expect('min_p' in fields).toBe(false)
  })

  it('keeps zero values for top_p / top_k / min_p', () => {
    const fields = samplingFields({ temperature: 0, topP: 0, topK: 0, minP: 0 }, 'openai-completions')
    expect(fields.top_p).toBe(0)
    expect(fields.top_k).toBe(0)
    expect(fields.min_p).toBe(0)
    expect(fields.temperature).toBe(0)
  })

  it('returns an empty fragment for undefined overrides', () => {
    expect(samplingFields(undefined, 'openai-completions')).toEqual({})
  })

  it('only emits the configured subset', () => {
    expect(samplingFields({ topK: 20 }, 'openai-completions')).toEqual({ top_k: 20 })
  })
})

describe('droppedSamplingKeys — honest reporting of face gaps', () => {
  const everything: SamplingConfig = { temperature: 0.7, topP: 0.95, topK: 20, minP: 0.05 }

  it('reports nothing for openai-completions', () => {
    expect(droppedSamplingKeys(everything, 'openai-completions')).toEqual([])
  })

  it('reports min_p for anthropic-messages', () => {
    expect(droppedSamplingKeys(everything, 'anthropic-messages')).toEqual(['min_p'])
  })

  it('reports top_k and min_p for openai-responses', () => {
    expect(droppedSamplingKeys(everything, 'openai-responses')).toEqual(['top_k', 'min_p'])
  })

  it('reports nothing when nothing is configured', () => {
    expect(droppedSamplingKeys(undefined, 'openai-responses')).toEqual([])
    expect(droppedSamplingKeys({ topP: 0.5 }, 'openai-responses')).toEqual([])
  })
})
