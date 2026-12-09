import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { apply } from '../src/index.ts'

/**
 * Registration-level proof of the double-mount fix (issue #1).
 *
 * One process can mount this plugin twice — dshmarket's hot-mount tree and the
 * profile bundle layer resolve two module instances — and the host refuses the
 * second `read_video` insert with `tool "read_video" is already registered`.
 * `apply()` must therefore not abort activation, must register `read_video`
 * exactly once, and must keep every OTHER registration failure loud.
 *
 * `apply` is synchronous and its only mount-time host interaction is the tools
 * registration, so a hand-built ctx (the `tests/dispatch.spec.ts` pattern) is
 * enough: the probe, the fallback, and the rethrow are all observable here.
 */

function config() {
  return { enabled: false, providers: [], modalFallback: 'refuse' as const, extraInputs: {}, sampling: {}, videoTool: true, headerRules: [] }
}

/** Hand-built ctx: only `tools` is served, everything else is absent. */
function ctxWith(tools: unknown, debug: string[]): Context {
  return {
    get: (key: string) => key === 'tools' ? tools : undefined,
    inject: () => {},
    on: () => {},
    provide: () => {},
    logger: {
      info: () => {},
      warn: () => {},
      debug: (message: string, ...args: unknown[]) => { debug.push(`${message} ${args.map(String).join(' ')}`) },
    },
  } as unknown as Context
}

/** Stand-in for the host ToolsService: insert refuses a duplicate name, `get` reads it back. */
function hostLikeTools(): { tools: { register: (definition: { name?: unknown }) => unknown; get: (name: string) => unknown }; register: ReturnType<typeof vi.fn> } {
  const registered = new Map<string, unknown>()
  const register = vi.fn((definition: { name?: unknown }) => {
    const name = String(definition.name)
    if (registered.has(name)) throw new Error(`tool "${name}" is already registered (for a per-agent variant pass a scope)`)
    registered.set(name, definition)
    return () => { registered.delete(name) }
  })
  return { tools: { register, get: (name: string) => registered.get(name) }, register }
}

describe('read_video registration — single mount', () => {
  it('registers exactly once and keeps the tool definition intact', () => {
    const register = vi.fn()
    const debug: string[] = []
    expect(() => apply(ctxWith({ register }, debug), config())).not.toThrow()
    expect(register).toHaveBeenCalledTimes(1)
    const definition = register.mock.calls[0]![0] as { name?: unknown; execute?: unknown }
    expect(definition.name).toBe('read_video')
    expect(typeof definition.execute).toBe('function')
  })

  it('stays a silent no-op when no tools service is mounted', () => {
    const debug: string[] = []
    expect(() => apply(ctxWith(undefined, debug), config())).not.toThrow()
    expect(debug.join('\n')).toContain('no tools service mounted')
  })
})

describe('read_video registration — double mount (issue #1)', () => {
  it('skips when the service already knows read_video (probe path)', () => {
    const register = vi.fn()
    const debug: string[] = []
    const tools = { register, get: (name: string) => name === 'read_video' ? { name } : undefined }
    expect(() => apply(ctxWith(tools, debug), config())).not.toThrow()
    expect(register).not.toHaveBeenCalled()
    expect(debug.join('\n')).toContain('already registered')
  })

  it('two mounts on one host-like service register read_video once and never throw', () => {
    const { tools, register } = hostLikeTools()
    const first: string[] = []
    const second: string[] = []
    expect(() => apply(ctxWith(tools, first), config())).not.toThrow()
    expect(() => apply(ctxWith(tools, second), config())).not.toThrow()
    expect(register).toHaveBeenCalledTimes(1)
    expect(first.join('\n')).not.toContain('already registered')
    expect(second.join('\n')).toContain('already registered')
  })
})

describe('read_video registration — duplicate-error fallback (hosts without get)', () => {
  it('swallows the global-layer duplicate error wording', () => {
    const register = vi.fn(() => { throw new Error('tool "read_video" is already registered (for a per-agent variant pass a scope)') })
    const debug: string[] = []
    expect(() => apply(ctxWith({ register }, debug), config())).not.toThrow()
    expect(register).toHaveBeenCalledTimes(1)
    expect(debug.join('\n')).toContain('already registered')
  })

  it('swallows the scoped-layer duplicate error wording', () => {
    const register = vi.fn(() => { throw new Error('tool "read_video" is already registered in this scope') })
    const debug: string[] = []
    expect(() => apply(ctxWith({ register }, debug), config())).not.toThrow()
    expect(debug.join('\n')).toContain('already registered')
  })

  it('rethrows any non-duplicate registration failure (fail loud)', () => {
    const boom = new TypeError('tool "read_video" must declare output { type: "object" }')
    const register = vi.fn(() => { throw boom })
    const debug: string[] = []
    expect(() => apply(ctxWith({ register }, debug), config())).toThrow(boom)
    expect(debug.join('\n')).not.toContain('already registered')
  })

  it('rethrows a duplicate-looking error that names a DIFFERENT tool', () => {
    const register = vi.fn(() => { throw new Error('tool "read_image" is already registered') })
    expect(() => apply(ctxWith({ register }, []), config())).toThrow(/read_image/)
  })

  it('a throwing get() probe falls through to the register/catch path', () => {
    const { tools, register } = hostLikeTools()
    const toolsWithThrowingGet = {
      register: tools.register,
      get: () => { throw new Error('get() is not supported by this host line') },
    }
    const debug: string[] = []
    expect(() => apply(ctxWith(toolsWithThrowingGet, debug), config())).not.toThrow()
    expect(register).toHaveBeenCalledTimes(1)
    expect(debug.join('\n')).toContain('no usable get() probe')
  })
})
