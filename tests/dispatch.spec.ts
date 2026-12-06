import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'

/**
 * Dispatch-level proof of the opencode-go bugfix. The unit test on
 * `isTransportServable` only proves the predicate; this test proves the
 * `llm/stream` listener actually PASSES THROUGH a listed but unservable
 * catalog route to pi-ai (`next`) instead of snatching it and throwing
 * NO_ADAPTER. The transport is mocked so a wrong decision is observable
 * without any network I/O.
 */
function ctxWith(describeValue: Array<{ ns: string; value: unknown; revision: number }>, capture: (fn: unknown) => void): Context {
  return {
    get: (key: string) => key === 'settings' ? { describe: () => describeValue } : undefined,
    inject: () => {},
    on: (evt: string, fn: unknown) => { if (evt === 'llm/stream') capture(fn) },
    provide: () => {},
    logger: { info: () => {}, debug: () => {}, warn: () => {} },
  } as unknown as Context
}

type StreamHandler = (options: Record<string, unknown>, next: () => AsyncIterable<string>) => AsyncIterable<string>

describe('llm/stream dispatch — servability guard', () => {
  it('opencode-go listed but unservable (no provider-level baseURL) passes through to pi-ai', async () => {
    vi.resetModules()
    const takenOver = vi.fn(async function* () { yield 'TRANSPORT' })
    vi.doMock('../src/adapter/adapter.ts', () => ({
      OpenAiCompletionsAdapter: class { stream = takenOver },
    }))
    const { apply } = await import('../src/index.ts')
    let handler: StreamHandler | undefined
    const ctx = ctxWith([
      { ns: 'llm-openai-completions', value: { enabled: true, providers: ['opencode-go'] }, revision: 1 },
      // pi-ai builtin catalog: endpoint lives on each MODEL, none at provider level.
      { ns: 'llm-pi-ai', value: { providers: { 'opencode-go': { models: [{ id: 'deepseek-v4.1-flash' }] } } }, revision: 1 },
    ], (fn) => { handler = fn as StreamHandler })
    apply(ctx, { enabled: true, providers: ['opencode-go'], modalFallback: 'refuse', extraInputs: {}, sampling: {}, videoTool: false, headerRules: [] })

    const next = vi.fn(async function* () { yield 'PI_AI' })
    const chunks: string[] = []
    for await (const chunk of handler!({ provider: 'opencode-go', model: 'deepseek-v4.1-flash', messages: [] }, next)) chunks.push(chunk)

    expect(chunks).toEqual(['PI_AI'])
    expect(next).toHaveBeenCalledTimes(1)
    expect(takenOver).not.toHaveBeenCalled()
    vi.doUnmock('../src/adapter/adapter.ts')
  })

  it('a listed custom gateway WITH a provider-level baseURL is still taken over', async () => {
    vi.resetModules()
    const takenOver = vi.fn(async function* () { yield 'TRANSPORT' })
    vi.doMock('../src/adapter/adapter.ts', () => ({
      OpenAiCompletionsAdapter: class { stream = takenOver },
    }))
    const { apply } = await import('../src/index.ts')
    let handler: StreamHandler | undefined
    const ctx = ctxWith([
      { ns: 'llm-openai-completions', value: { enabled: true, providers: ['custom'] }, revision: 1 },
      { ns: 'llm-pi-ai', value: { providers: { custom: { api: 'openai-completions', baseURL: 'http://192.168.100.242:8200/v1', models: [{ id: 'm' }] } } }, revision: 1 },
    ], (fn) => { handler = fn as StreamHandler })
    apply(ctx, { enabled: true, providers: ['custom'], modalFallback: 'refuse', extraInputs: {}, sampling: {}, videoTool: false, headerRules: [] })

    const next = vi.fn(async function* () { yield 'PI_AI' })
    const chunks: string[] = []
    for await (const chunk of handler!({ provider: 'custom', model: 'm', messages: [] }, next)) chunks.push(chunk)

    expect(chunks).toEqual(['TRANSPORT'])
    expect(takenOver).toHaveBeenCalledTimes(1)
    expect(next).not.toHaveBeenCalled()
    vi.doUnmock('../src/adapter/adapter.ts')
  })
})
