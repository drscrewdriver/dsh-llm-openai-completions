# AGENTS.md — dsh-llm-openai-completions exposed seams and engineering discipline

For AI agents / consumers. Read this before modifying the plugin. Companion to the
README (installation, configuration) — this file is the CONTRACT surface.

## 1. The `llmOpenaiCompletions` service (prompt-source seam)

`apply` exposes the service via `ctx.provide("llmOpenaiCompletions", api)`. A consumer
declares `inject: ["llmOpenaiCompletions"]` (soft-coupled: guard for absence — the
service exists only while this plugin is composed).

### `listHostedModels(): Array<{ provider, id, name? }>`

Enumerates the models of the CURRENTLY taken-over routes (the manual `providers`
list, from the live section). Empty while the `enabled` switch is off —
honest by construction, because dispatch only rewrites prompts on taken-over routes.
**A consumer GUI's model list must use this source only** — non-hosted models get no
rewrite, so offering them a configuration entry would be governance decay.

### `registerPromptSource(source): () => void`

Registers the prompt source; returns its disposer. `source` shape:

```ts
{
  // Replace the whole system prompt; return undefined to leave it unchanged.
  resolveSystem({ provider, model, system }): string | undefined
  // Replace one tool's description; return undefined to leave it unchanged.
  resolveToolDescription({ provider, model, toolName, description }): string | undefined
}
```

**Semantic constraints (contract — do not violate):**

1. Zero behavior change when no source is registered — plain passthrough.
2. Text only: never touch a tool's `name`/`parameters` (historical `tool_use` blocks
   correlate by name).
3. `resolve*` must be a deterministic pure function of `(provider, model)` — byte-stable.
   The system prompt and tools sit at the head of the request prefix; instability is a
   full prompt-cache miss every turn. Dynamic fragments belong in a tail-append channel.
4. Scope guarantee: consulted only inside this transport's dispatch (taken-over routes).
   Out-of-domain models are structurally unreachable.
5. System prompt dual channel: loop requests carry the prompt as the leading `system`
   message (`options.system` undefined); one-shot calls carry it via `options.system`.
   The query input is the resolved channel text; the replacement is written back to the
   SAME channel.

## 2. Takeover judgment (single source of truth)

```
takeover(route) = section.enabled === true
                  && section.providers.includes(route)
```
Pure manual membership — the per-route takeover checkbox in dsh-thinking-levels'
model panel writes `providers` directly, so dispatch, `listHostedModels`, and the
control layer's gating read one set (the checkbox is the truth). The identification
functions (`isCustomOpenAiGateway` / `declaresThinking`, same-origin port of
dsh-thinking-levels') remain exported as pure utilities with tests locking their
semantics, but no longer feed the judgment.

- The `enabled` flag and the `providers` list live in THIS plugin's settings section
  (`.volatile()` — the host generates the form). dsh-thinking-levels drives both: its
  `takeover` switch mirrors `{enabled}` (identity-gated), and its model panel's
  per-route takeover checkbox writes `providers` directly. The judgment is computed
  here and read back by thinking-levels (`takeoverRoutesOf`) for its effort-injection
  gating and toggle folding. Direct edits to this section are the same truth the
  checkbox reads — no second source exists.
- The data plane (baseURL / models / reasoningEfforts / compat / input) is and stays in
  the `llm-pi-ai` namespace, read per request through `settings.describe()`. No plugin
  may copy it — llm-pi-ai is the single source of truth.
- Identification utilities (`isCustomOpenAiGateway` / `declaresThinking`) share origin
  with dsh-thinking-levels' `takeover-sync.ts`; both repos' unit tests
  lock the semantics. Change them in sync.

## 2b. Three wire faces (per-route `api` selection)

pi-ai's `api` field names exactly three protocols — the transport speaks all of
them and picks per route:

| face | endpoint | auth | system | thinking | modalities |
|---|---|---|---|---|---|
| `openai-completions` (default) | `{base}/chat/completions` | Bearer | `role:"system"` message | thinkingFormat matrix | image/audio/video/pdf |
| `anthropic-messages` | `{root}/v1/messages` (root gains `/v1` when missing) | `x-api-key` + `anthropic-version: 2023-06-01` | top-level `system` (leading message extracted AND stripped) | effort off/one-shot → `thinking:{type:"disabled"}`, else enabled | **image only** (MiMo drops the rest silently) |
| `openai-responses` | `{base}/responses` | Bearer | top-level `instructions` (same extract+strip) | `reasoning.effort`: minimal/low/medium native, xhigh/max→high, on/off omitted | image/audio/video/pdf (probe-calibrate) |

- **max_tokens chain (every face)**: `options.maxTokens ?? model row maxTokens ?? route defaultMaxTokens ?? 8192` — the per-request value always wins.
- **anthropic pairing discipline**: every tool_use must be answered by a
  tool_result in the next turn; broken history is a loud `INVALID_REQUEST`.
- **anthropic thinking replay**: assistant history replays text + tool_use
  only — the harness reasoning block has no signature field, and an unsigned
  thinking block is rejected (strictly weaker than the chat face's
  reasoning_content passback on tool-call turns).
- **responses boundaries**: `options.stop` has no Responses spelling (dropped);
  reasoning effort folds honestly (no invented tiers). SSE event family:
  `output_item.added` / `output_text.delta` / `function_call_arguments.delta` /
  `response.completed(usage)` / `response.failed` — probe calibration pending
  against real MiMo endpoints.

## 3. Dispatch behavior

- Listener: `llm/stream`, `{ prepend: true, global: true }` — outermost, crosses the
  fiber boundary (LlmRuntime originates the waterfall from its own fiber). Takeover =
  `yield* adapter.stream(options); return` (pi-ai never sees the request); passthrough
  = `yield* next()`.
- Wire: `system` is ALWAYS `role: "system"`; thinking per the model's
  `compat.thinkingFormat` (toggle models always `chat_template_kwargs.enable_thinking`);
  no `thinking_budget`; receive side splits Qwen3-style `</think>` and reads
  `reasoning_content` / `reasoning` / `reasoning_text`.
- Credentials: `credentials.resolve(credentialRef(apiKeyEnv))`, launch environment as
  fallback; absence is a loud `MISSING_CREDENTIAL`.
- Multimodal true-send: image → `image_url` data URI, audio → `input_audio`,
  video → `video_url` (20 MB inline cap), PDF → OpenAI `file` part. Bytes come from the
  attachment service (`readImage` / `readFileStream`).
- **Modality gate**: before anything is read or sent, every media block in the FULL
  history is checked against the model's llm-pi-ai `input` declaration; an undeclared
  modality is refused loudly (`INVALID_REQUEST`, naming the modality). The gate replaces
  the host's silent projection-to-text with an explicit refusal on taken-over routes.
  The declaration is a capability claim — check the endpoint's actual support before
  checking a modality (e.g. some gateways reject PDF outright).
- One-shot calls (`purpose: 'session-title'`) strip media blocks and never think.
- Non-media file attachments (e.g. `.txt`) have no cross-gateway wire shape; on
  taken-over routes they degrade to a text placeholder (their content remains reachable
  through the file tools).

## 4. Engineering discipline

- Plugin = standalone git repo; breaking the plugin = revert the plugin repo and
  redeploy — never touch the instance state.
- **Verification discipline**: dispatch-time rewrites (prompt source) must NOT be
  verified against the trajectory system-prompt panel (it renders assembly-time
  persistent prompts, not the wire). Use behavioral discrimination (a discriminative
  system prompt: have the model self-check a tool prefix and answer by the result).
  The trajectory panel only verifies assembly-layer artifacts.
- Peer contract: `@deepseek-ai/dsh-*` packages are runtime-provided (never
  `dependencies`); `peerDependencies` keep the FULL 16-rc enum (0.1.0-rc.2 … 0.2.1-rc.1, see
  `scripts/audit-host-faces.mjs`). **The two `engines.dsh` write points do NOT use the enum**
  (2026-11-14 bounds migration): they carry the bounded range `>=0.1.0-rc.2 <0.3.0`, matching
  the `dsh-date-wrapper` / `dsh-cookie-cleaner` shape. Peers must stay enumerated because
  npm/pnpm resolve without `includePrerelease` (a range there would only hit the floor cell +
  stable releases and ERESOLVE on the intervening rcs); the host gate evaluates with
  `includePrerelease: true`, so the range is the correct declaration there.
  Version-conditionality lives in the code: shape-detected settings faces, the
  ToolCallId/CallId shim, feature-detected attachment reads. Widen either side only with
  the audit + a host-matrix run.
- `settings.get(ns)` does not exist on any supported host — reads go through
  `describe()` (`src/settings-read.ts`); writes through `settings.update(ns, patch)`
  with schema validation at the write site.

## 5. Header injection seam (headerRules)

Config field `headerRules` (volatile, default `[]`): header rules applied on
**two** paths from one table — inside this transport's own dispatch for
taken-over routes (after the face auth headers, immediately before `fetch`),
and on the `llm-pi-ai/request-headers` waterfall for **every** pi-ai inference
call, including routes this plugin does not serve.

```ts
{
  providers: ['opencode-go'],                        // route-id arm (see below)
  baseURLPrefix: 'https://api.opencode.ai',          // prefix arm (startsWith)
  staticHeaders: { 'x-title': 'my-app' },            // merged first
  dynamicHeaders: { 'x-opencode-session': 'sessionId' } // overwrite same-named static; only source is 'sessionId'
}
```

A rule matches when EITHER arm matches: the request's route id is listed in
`providers`, or `baseURL.startsWith(baseURLPrefix)` (an empty prefix never
matches). The route-id arm exists because pi-ai BUILTIN catalog providers
(`opencode` / `opencode-go`) declare their endpoint on each catalog MODEL
(`model.baseUrl`), so the profile has no provider-level `baseURL`,
`isTransportServable()` is false, and those routes are never taken over — the
in-dispatch arm alone is dead config for exactly the routes that need
`x-opencode-session` most. The vendor owns those endpoints (`opencode.ai/...`),
so a hardcoded prefix would silently stop matching if the path moves; naming
the route is stable by construction.

Semantics (`src/adapter/headers.ts`, pure & unit-tested):
- an empty prefix never matches and an empty/absent `providers` list names
  nothing; unmatched requests get zero changes;
- static headers merge first, dynamic headers overwrite same-named static ones;
- a dynamic header is written only when `input.sessionId` exists (mirrors
  pi-ai: no sessionId → no header); unknown dynamic sources are ignored;
- the input headers object is never mutated; the waterfall listener returns the
  original `Headers` instance when nothing matched (zero-rule = passthrough).
- Callers (bypass plugins) pass `sessionId` through `llm/stream`; the rule
  table lives only here — single source of truth.

