/**
 * Live A/B probe: does the `sampling` table actually reach the wire, and does
 * it rescue an endpoint whose random-sampling path is broken?
 *
 * It drives the REAL adapter (built lib) against the local vLLM gateway, so
 * the request body is exactly what a taken-over dispatch would POST —
 * temperature injection, top_p/top_k/min_p pass-through included. Each group
 * runs three times; the report is characters / finish reason / maximum 3-gram
 * repetition (a collapse shows up as a very short answer with a repeated tail).
 *
 * Usage: node scripts/probe-sampling-live.mjs [baseURL]
 */
import { OpenAiCompletionsAdapter } from '../lib/adapter/adapter.js'
import { PromptSourceRegistry } from '../lib/adapter/prompt-source.js'

const BASE_URL = process.argv[2] ?? process.env.PROBE_BASE_URL ?? 'http://192.168.100.242:8200/v1'
const MODEL = process.env.PROBE_MODEL ?? 'Qwen4-35B-A3B'
const PROVIDER = 'local-35'
const RUNS = 3
const MAX_TOKENS = 60

const PROMPT = '用中文写一段关于秋天傍晚的景物描写，不要标题，不要解释。'

const CAPABILITY = {
  thinkingFormat: 'qwen-chat-template',
  supportsReasoningEffort: false,
  reasoningEfforts: {},
  input: ['text'],
  vision: false,
}

/** Each group: a caller temperature (null = the caller leaves it unset) plus a sampling row. */
const GROUPS = [
  { id: 'A', label: 'temp=0.7 (control)', callerTemp: 0.7, row: {} },
  { id: 'B', label: 'temp=0.7 + topK=20', callerTemp: 0.7, row: { topK: 20 } },
  { id: 'C', label: 'temp=0.7 + topP=0.01', callerTemp: 0.7, row: { topP: 0.01 } },
  { id: 'D', label: 'temp=0.7 + minP=0.5', callerTemp: 0.7, row: { minP: 0.5 } },
  { id: 'E', label: 'temp=0.7 + topK=1', callerTemp: 0.7, row: { topK: 1 } },
  { id: 'F', label: 'caller unset, sampling temperature=0 (recipe A)', callerTemp: null, row: { temperature: 0 } },
]

/** Longest repeated 3-gram run in a text (collapse detector). */
function maxTrigramRepeat(text) {
  const grams = []
  for (let i = 0; i + 3 <= text.length; i += 1) grams.push(text.slice(i, i + 3))
  const seen = new Map()
  let worst = 0
  for (const gram of grams) {
    const count = (seen.get(gram) ?? 0) + 1
    seen.set(gram, count)
    if (count > worst) worst = count
  }
  return worst
}

/** One dispatch through the real adapter; returns text, finish reason and the body it sent. */
async function run(group) {
  let sentBody
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    sentBody = JSON.parse(init.body)
    return realFetch(url, init)
  }
  const adapter = new OpenAiCompletionsAdapter(
    (id) => id === PROVIDER
      ? { baseURL: BASE_URL, face: 'openai-completions', models: { [MODEL]: CAPABILITY } }
      : undefined,
    () => undefined,
    async () => undefined,
    new PromptSourceRegistry(),
    () => ({
      modalFallback: 'refuse',
      extraInputs: {},
      headerRules: [],
      // Scoped to the exact route, the shape users configure.
      sampling: { [`${PROVIDER}/${MODEL}`]: group.row },
    }),
  )
  const options = {
    provider: PROVIDER,
    model: MODEL,
    messages: [{ role: 'user', content: [{ type: 'text', text: PROMPT }] }],
    maxTokens: MAX_TOKENS,
    reasoningEffort: 'off',
    ...group.callerTemp === null ? {} : { temperature: group.callerTemp },
  }
  let text = ''
  let finish = 'unknown'
  for await (const chunk of adapter.stream(options)) {
    if (chunk.type === 'text-delta') text += chunk.text
    else if (chunk.type === 'finish') finish = chunk.reason?.kind ?? 'unknown'
  }
  globalThis.fetch = realFetch
  return { text, finish, body: sentBody }
}

const results = []
for (const group of GROUPS) {
  for (let i = 1; i <= RUNS; i += 1) {
    try {
      const { text, finish, body } = await run(group)
      results.push({
        group: group.id,
        label: group.label,
        run: i,
        chars: text.length,
        finish,
        rep3: maxTrigramRepeat(text),
        wire: ['temperature', 'top_p', 'top_k', 'min_p']
          .filter((k) => k in (body ?? {})).map((k) => `${k}=${body[k]}`).join(' '),
        sample: text.slice(0, 24).replace(/\s+/gu, ' '),
      })
    } catch (error) {
      results.push({ group: group.id, label: group.label, run: i, error: String(error?.message ?? error) })
    }
  }
}

const pad = (v, n) => String(v ?? '').padEnd(n)
console.log(`${pad('grp', 4)}${pad('run', 4)}${pad('chars', 7)}${pad('finish', 9)}${pad('rep3', 5)}${pad('wire', 42)}sample`)
for (const r of results) {
  if (r.error !== undefined) {
    console.log(`${pad(r.group, 4)}${pad(r.run, 4)}ERROR ${r.error}`)
    continue
  }
  console.log(`${pad(r.group, 4)}${pad(r.run, 4)}${pad(r.chars, 7)}${pad(r.finish, 9)}${pad(r.rep3, 5)}${pad(r.wire, 42)}${r.sample}`)
}
