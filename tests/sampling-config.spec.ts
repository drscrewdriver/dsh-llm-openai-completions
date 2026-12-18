import { describe, expect, it } from 'vitest'
import { isVolatile } from '@deepseek-ai/cosmokit'
import { Config, DEFAULT_CONFIG } from '../src/index.ts'

/**
 * The settings face of the `sampling` table. Two properties must hold: `0` is
 * a real value (never replaced by a default), and the range bounds reject
 * nonsense loudly (a schema miss would only surface as a gateway 400 later).
 *
 * Every field of the composition-entry schema is `.volatile()`, so a parsed
 * row arrives as a live ref — unwrap it before asserting on the values.
 */

type Rows = Record<string, Record<string, number | undefined>>

const liveValue = (value: unknown): unknown => isVolatile(value) ? value.get() : value

const rows = (sampling: unknown): Rows => liveValue(
  (Config({ sampling } as never) as unknown as { sampling: unknown }).sampling,
) as Rows

const rejects = (sampling: unknown, pattern: RegExp) => {
  expect(() => rows(sampling)).toThrow(pattern)
}

describe('sampling config schema', () => {
  it('defaults to an empty table and matches DEFAULT_CONFIG', () => {
    expect(rows(undefined)).toEqual({})
    expect(rows({})).toEqual({})
    expect(DEFAULT_CONFIG.sampling).toEqual({})
  })

  it('keeps temperature: 0', () => {
    expect(rows({ a: { temperature: 0 } }).a.temperature).toBe(0)
  })

  it('keeps topP: 0', () => {
    expect(rows({ a: { topP: 0 } }).a.topP).toBe(0)
  })

  it('keeps topK: 0', () => {
    expect(rows({ a: { topK: 0 } }).a.topK).toBe(0)
  })

  it('keeps minP: 0', () => {
    expect(rows({ a: { minP: 0 } }).a.minP).toBe(0)
  })

  it('rejects temperature below 0', () => {
    rejects({ a: { temperature: -0.1 } }, /temperature/)
  })

  it('rejects temperature above 2', () => {
    rejects({ a: { temperature: 2.1 } }, /temperature/)
  })

  it('rejects topP above 1', () => {
    rejects({ a: { topP: 1.1 } }, /topP/)
  })

  it('rejects minP above 1', () => {
    rejects({ a: { minP: 1.1 } }, /minP/)
  })

  it('rejects a negative topK', () => {
    rejects({ a: { topK: -1 } }, /topK/)
  })

  it('allows configuring just one sub-key', () => {
    const row = rows({ a: { minP: 0.05 } }).a
    expect(row.minP).toBe(0.05)
    expect(row.temperature).toBeUndefined()
    expect(row.topP).toBeUndefined()
    expect(row.topK).toBeUndefined()
  })

  it('parses a full four-key row verbatim', () => {
    const row = rows({ 'local-35/Qwen4-35B-A3B': { temperature: 0.7, topP: 0.95, topK: 20, minP: 0.05 } })['local-35/Qwen4-35B-A3B']
    expect(row).toEqual({ temperature: 0.7, topP: 0.95, topK: 20, minP: 0.05 })
  })

  it('accepts and persists repetitionPenalty / presencePenalty', () => {
    const row = rows({ 'local-35/Qwen4-35B-A3B': { repetitionPenalty: 1.05, presencePenalty: 0.3 } })['local-35/Qwen4-35B-A3B']
    expect(row.repetitionPenalty).toBe(1.05)
    expect(row.presencePenalty).toBe(0.3)
  })

  it('accepts the neutral penalty values 1.0 / 0.0', () => {
    const row = rows({ a: { repetitionPenalty: 1, presencePenalty: 0 } }).a
    expect(row.repetitionPenalty).toBe(1)
    expect(row.presencePenalty).toBe(0)
  })

  it('accepts the inclusive penalty bounds', () => {
    const row = rows({ a: { repetitionPenalty: 2, presencePenalty: 2 } }).a
    expect(row.repetitionPenalty).toBe(2)
    expect(row.presencePenalty).toBe(2)
  })

  it('rejects repetitionPenalty below 1', () => {
    rejects({ a: { repetitionPenalty: 0.99 } }, /repetitionPenalty/)
  })

  it('rejects repetitionPenalty above 2', () => {
    rejects({ a: { repetitionPenalty: 2.01 } }, /repetitionPenalty/)
  })

  it('rejects presencePenalty below 0', () => {
    rejects({ a: { presencePenalty: -0.01 } }, /presencePenalty/)
  })

  it('rejects presencePenalty above 2', () => {
    rejects({ a: { presencePenalty: 2.01 } }, /presencePenalty/)
  })
})
