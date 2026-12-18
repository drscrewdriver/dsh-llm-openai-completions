# dsh-llm-openai-completions

> ✅ **Revived as 0.3.0 (2026-10-05).** The transport takeover is back with real features pi-ai cannot offer: multimodal true-send (image/audio/video/PDF) with a modality hard gate, an `llmOpenaiCompletions` prompt-source seam for dsh-promptbook-class consumers, credentials-service keys, and full-rc dynamic compatibility across `0.1.0-rc.8` – `0.2.1-rc.4`. The old `settings.get`-era architecture is gone — the judgment is `enabled && providers.includes(route)` (pure manual membership: the per-route checkbox is the truth), and the switch lives in this plugin's own settings section. Contract surfaces: [AGENTS.md](./AGENTS.md).

**Positioning**: revived as a short-circuit backend that dsh-thinking-levels can drive — speaking **all three mainstream API formats** per route `api` declaration (OpenAI Chat Completions · Anthropic Messages · OpenAI Responses), built primarily for Xiaomi MiMo multimodal: true audio/video/PDF send.

## README languages / 说明文档

English · [中文](./README.zh.md) · [日本語](./README.ja.md) · [한국어](./README.ko.md) · [Deutsch](./README.de.md) · [Español](./README.es.md) · [Français](./README.fr.md) · [Italiano](./README.it.md) · [Русский](./README.ru.md) · [Português](./README.pt.md)

Install guides: [EN](./INSTALL.md) · [中文](./INSTALL.zh.md) · [日本語](./INSTALL.ja.md) · [한국어](./INSTALL.ko.md) · [DE](./INSTALL.de.md) · [ES](./INSTALL.es.md) · [FR](./INSTALL.fr.md) · [IT](./INSTALL.it.md) · [RU](./INSTALL.ru.md) · [PT](./INSTALL.pt.md) — [Changelog](./CHANGELOG.md)

**OpenAI-completions-compatible transport takeover for custom gateways** (vLLM / LM Studio / self-hosted OpenAI proxies): the plugin short-circuits the `llm/stream` waterfall for taken-over routes and serves them with behavior that never guesses — the data plane (baseURL / models / `reasoningEfforts` / `compat` / `input`) stays in **llm-pi-ai**, read live through `settings.describe()`.

- `system` is **always** `role: "system"` — a custom gateway never receives `developer`, so the `Unexpected message role` 400 is gone even when thinking is enabled (pi-ai's `detectCompat` defaults `supportsDeveloperRole: true` for non-standard URLs, which breaks every custom gateway once a `reasoningEfforts` table marks the model as reasoning).
- Thinking is driven by the model's `compat.thinkingFormat`:
  - toggle models (`reasoningEfforts` table, no `supportsReasoningEffort`) → `chat_template_kwargs.enable_thinking` (+ preserve) — always, regardless of the configured format, because that is what bare vLLM Qwen3 templates honor
  - `qwen` → top-level `enable_thinking: boolean` (no `reasoning_effort`, no budget)
  - `qwen-chat-template` → `chat_template_kwargs.enable_thinking` (+ preserve)
  - effort-capable → `reasoning_effort` passthrough (Qwen3.8-style)
- The receive side splits Qwen3-style `</think>` content (vLLM renders thinking into `content` with no `reasoning_content` field) into a reasoning block, and reads `reasoning_content` / `reasoning` / `reasoning_text`.
- No `thinking_budget` is sent (deliberate: avoid truncation surprises).

## 🎉 0.3.0 — Multimodal true-send with a modality hard gate

The short-circuit consumes the waterfall **before** the host projects file blocks to text handles, so media arrives structural and is encoded for the wire — no host patches, no file-handle reconstruction:

- **image** → `image_url` data-URI parts (multi-image count and order preserved, text interleaved in source order)
- **audio** → `input_audio` parts (base64 + format)
- **video** → `video_url` data-URI parts (20 MB inline cap)
- **PDF** → OpenAI `file` parts
- **Modality hard gate**: every media block in the full history is checked against the model's llm-pi-ai `input` declaration before anything is read or sent; an undeclared modality is refused loudly (`INVALID_REQUEST`, naming the modality) instead of being silently degraded to text.
- One-shot calls (`session-title`) strip media blocks and never think.
- Bytes come from the attachment service (`readImage` / `readFileStream`); non-vision models still reject images loudly (`UNSUPPORTED_CONTENT`).

## 🎉 0.3.0 — The `llmOpenaiCompletions` prompt-source seam

`ctx.provide("llmOpenaiCompletions", { listHostedModels, registerPromptSource })` — the same contract dsh-llm-mimo exposes as `llmMimo`, for dsh-promptbook-class consumers: replace the **actually dispatched** system prompt and tool descriptions per `(provider, model)`, deterministically (cache-safe), text-only (never `name`/`parameters`), zero behavior with no source registered. Scope guarantee: consulted only on taken-over routes. Full contract: [AGENTS.md §1](./AGENTS.md).

## Three wire faces (per-route `api`)

| face | endpoint | auth | thinking | modalities |
|---|---|---|---|---|
| `openai-completions` (default) | `{base}/chat/completions` | Bearer | thinkingFormat matrix | image/audio/video/pdf |
| `anthropic-messages` | `{base}/v1/messages` | `x-api-key` + version header | off/one-shot → disabled | **image only** |
| `openai-responses` | `{base}/responses` | Bearer | `reasoning.effort` (honest fold) | image/audio/video/pdf |

- Every face: `max_tokens` = request value → model row → route default → 8192; the leading system message is extracted into the face's system channel and stripped from the message list.
- Anthropic pairing discipline: tool_use/tool_result must pair (broken history = loud `INVALID_REQUEST`); assistant thinking is not replayed (no signature in the harness — strictly weaker than the chat face).
- Responses boundaries: `stop` dropped (no Responses spelling); reasoning effort folds honestly; probe calibration pending against real MiMo endpoints.

## Takeover judgment (single source of truth)

```
takeover(route) = section.enabled === true
                  && section.providers.includes(route)
```

```yaml
# ~/.dsh/profiles/web/cordis.patch.yml (or Settings → Plugins → dsh-llm-openai-completions)
llm-openai-completions:
  enabled: true
  providers:        # the takeover list — the single truth (see below)
    - local-35b
```

- The switch and the takeover list live in **this plugin's own settings section** (`.volatile()` — runtime-editable, host-generated form).
- **dsh-thinking-levels drives both fields**: its `takeover` switch mirrors `{enabled}` into this section, and its model panel's per-route takeover checkbox writes `providers` directly — the checkbox is the truth, so dispatch, `listHostedModels`, and the control layer's gating all read one set.
- Disabling the switch (or unmounting the plugin) falls through to pi-ai unchanged — no adapter registration to unwind.
- Your llm-pi-ai config stays as-is (one shared config; this adapter only reads it — full field table: [docs/settings-spec.md](docs/settings-spec.md), takeover contract: [docs/takeover-spec.md](docs/takeover-spec.md)):

```yaml
llm-pi-ai:
  providers:
    local-35b:
      api: openai-completions
      baseURL: http://192.168.100.242:8200/v1
      models:
        - id: Qwen3.6-35B-A3B
          reasoningEfforts: { off: null, high: 'high' }
          compat:
            thinkingFormat: qwen        # enable_thinking only, no reasoning_effort
```

## Sampling overrides (per-route)

The harness's main chat loop never sets a `temperature`, so a custom gateway applies its
own default — vLLM's is `1.0`. Some quantized kernels sample catastrophically from that
path (measured on one NVFP4 + speculative-decoding vLLM endpoint: `temperature >= 0.15`
collapses the output, `0` is sane). The `sampling` table pins sampling values for
**taken-over routes only**:

```yaml
llm-openai-completions:
  sampling:
    local-35/Qwen4-35B-A3B:      # exact provider/model key
      temperature: 0
      topP: 0.95
      topK: 20
      minP: 0.05
      repetitionPenalty: 1.05    # 1–2; 1.0 = neutral
      presencePenalty: 0.3       # 0–2; 0.0 = neutral
    local-35:                    # provider-wide fallback (exact key wins)
      temperature: 0
```

Semantics:

- Keyed by `provider/model`, then `provider` — the same shape as `extraInputs`.
- `temperature` fills in **only when the caller left it unset**. An explicit caller
  value, including `0`, always wins; routes you do not configure are untouched.
- `topP` / `topK` / `minP` have no host field at all, so they apply whenever configured.
  `0` is a legal value for them and is sent verbatim — no truthiness filtering; in most
  implementations `0` means "disable this truncation".
- `repetitionPenalty` (range 1–2; vLLM / llama.cpp / SGLang; `> 1` suppresses tokens already
  present) and `presencePenalty` (range 0–2; OpenAI-compatible additive form) are the
  per-route **repeat-penalty baseline / floor**: sent on every request when configured,
  including the first healthy one. `1.0` / `0.0` are the neutral ("off") values; leave a key
  empty to send nothing. `repetitionPenalty: 0` is out of range and rejected — use `1.0` or
  omit it. The two knobs are **not interchangeable** — different math, different backends.
  Neither is part of the OpenAI API itself; configure one only for a backend that documents it.
- Face capability wins over configuration: `topK` is not sent on `openai-responses`, and
  `minP` / `repetitionPenalty` / `presencePenalty` are sent only on `openai-completions`
  (the Anthropic Messages and Responses APIs define none of them). Dropped knobs show up in
  the plugin's debug log as `sampling resolved=… face=… keys=… dropped=…` — a capability
  gap, not a config error, so the same table stays reusable across faces.
- **The configured repeat penalties are a floor, not a one-shot initial value.** Automatic
  escalation only raises them above that baseline:
  `effective = max(base, min(cap, base + step × level))`, where `base` is your configured
  value (neutral when unset), `step` is `0.05 / 0.3`, `cap` is `1.1 / 0.6`, and there are at
  most two levels. A configured value above the cap (for example `1.2 / 0.8`) is kept as-is
  and never pulled down. A key left unset participates at its neutral value when the other
  one is boosted.
- **Degeneration escalation is transient and per route.** When the guard trips on a route,
  its next requests carry the escalated `repetitionPenalty` / `presencePenalty` for 10 minutes,
  or until a completion on that route finishes healthy. After that they return to the
  configured baseline (not to "no penalty"). Escalation never persists to config: it is
  in-memory state on the adapter instance, keyed by `provider/model`. The failure message
  reports the effective `repetition_penalty` / `presence_penalty`, the `auto level`, and says
  `unchanged at ceiling` when no further raise is possible (at the cap or already above it).

Suggested starting point for the observed `local-35/Qwen4-35B-A3B-NVFP4` route (keep the
existing `temperature: 0.05`, `minP: 0.05`): `repetitionPenalty: 1.05`, `presencePenalty: 0.3`.
The first trip then raises to `1.1 / 0.6`. If tool-call JSON or reasoning quality degrades,
lower to `1.02 / 0.1` or keep only `repetitionPenalty: 1.05`; do not start above `1.1 / 0.6`.
Leave other routes unset until they show the same loop; `presence_penalty` is ignored by
llama.cpp server, so pick values per actual backend.

### Known-bad endpoints: two recipes

For a quantized endpoint whose random-sampling path is broken:

```yaml
# Recipe A (recommended, deterministic): greedy end to end — the only setting
# that was repeatedly verified stable.
sampling:
  local-35/Qwen4-35B-A3B:
    temperature: 0

# Recipe B (when you need randomness): keep the temperature, bypass the broken
# sampler with minP. (topK: 1 also stops the collapse — it is equivalent to
# greedy — but greedy can loop on longer answers; measured.)
sampling:
  local-35/Qwen4-35B-A3B:
    temperature: 0.7
    minP: 0.05        # minP 0.5 already rescued output in the measurement; start low
```

**Counter-example (measured):** on that endpoint neither `topP` (down to `0.01`) nor
`topK: 20` rescues the collapse — only `topK: 1` and `minP` do. Do not assume "a few more
constraints will fix it".

## Degeneration guard

A local quantized route occasionally **degenerates** mid-generation into a prefix-amplification
loop: it keeps re-emitting an ever-growing prefix of its own sentence, which reads as

```
NowNow I INowNow I understand theNow I understand theNow I understand the...
```

The measured sample spends 1230 characters saying that one sentence; the worst session record
found in the wild emitted **1.66 MB** of it in a single turn. **No transport mechanism can see
this**: every HTTP call succeeded and the stream ended with a normal `stop`, so no retry policy
ever fires. The only layer that can see it is the one reading the token stream — so the guard
lives there.

Two measured signals, over the trailing 1200-char window: `deflate(bytes)/chars` (compressibility)
and the fraction of 5-gram positions that repeat. Both must trip: `zip ≤ 0.16` **and**
`repeat ≥ 0.85`, and nothing is judged before 800 chars:

| sample (scored length) | zip | repeat | exact period | unit lines | verdict |
| --- | --- | --- | --- | --- | --- |
| degenerate (this bug, 1200) | 0.097 | 0.920 | none | — | trip: prefix-amplification |
| table repeated 8x (1024) | 0.123 | 0.877 | 128 | 4 | pass: structured-template |
| checklist repeated 8x (1016) | 0.080 | 0.926 | 127 | 5 | pass: structured-template |
| `{"k":"v"},` repeated 60x (600) | 0.032 | 0.983 | 10 | 1 | trip: short-loop |
| `I will keep going. ` repeated (1200) | 0.027 | 0.984 | 19 | 1 | trip: short-loop |
| `package-lock.json` (1200) | 0.172 | 0.793 | — | — | pass: signal below both thresholds |
| ordinary prose (1200) | 0.361 | 0.415 | — | — | pass: signal below both thresholds |

Those two signals are necessary but **not sufficient**, and an earlier version of this guard
claimed otherwise: its "legitimate" fixtures were 640 and 508 chars, shorter than `minChars`, so
they were never judged and the zero-false-positive claim was an empty test. At a length the guard
actually scores, the repeated table trips *both* thresholds — it is less compressible but more
repetitive than the degenerate sample, so no threshold can admit one and reject the other.

Structure is the discriminator. Once both signals trip, the window's **exact repeat period** (KMP
prefix function, zero mismatch) and that period's **non-empty line count** decide:

| # | condition | verdict |
| --- | --- | --- |
| 1 | `zip > maxZip` or `repeat < minRepeat` | pass (not enough signal) |
| 2 | no exact period | trip `prefix-amplification` |
| 3 | period < `minPeriodChars` (48) | trip `short-loop` |
| 4 | unit has ≥ `minUnitLines` (3) non-empty lines | pass `structured-template` |
| 5 | otherwise | trip `verbatim-unit-loop` |

The amplification loop has no period at all (it re-enters its sentence at a shifting seam), which
is exactly why it is separable from a repeated table. Tool-call arguments
(`tool-call-delta.argumentsDelta`) are a third judged channel: a loop inside a function's JSON
renders nothing, so only this layer can see it.

On a trip the dispatch fails with `DEGENERATE` — it never rewrites or patches model output
(that would be a guess). Nothing durable was produced, so a retry is safe and sensible: add
`DEGENERATE` to the route's retryable codes and it retries automatically.

```yaml
llm-pi-ai:
  providers:
    local-35:
      retryPolicy:
        mode: normal
        maxRetries: 2
        retryableCodes: [DEGENERATE, EMPTY_RESPONSE, TIMEOUT, TRANSPORT]
```

The guard is tunable (normally unnecessary):

```yaml
llm-openai-completions:
  degeneration:
    enabled: true
    windowChars: 1200     # trailing window the metrics score
    minChars: 800         # no verdict below this many chars
    maxZip: 0.16          # compressibility floor
    minRepeat: 0.85       # 5-gram repeat ceiling
    minPeriodChars: 48    # a repeat unit shorter than this is a loop, not a template
    minUnitLines: 3       # non-empty lines a repeat unit needs to count as a template
    maxBlockChars: 200000 # hard per-block size ceiling
```

The debug log names the evidence:
`degenerated into a repetition loop: short-loop in arguments after 812 chars (zip=0.134, repeat=0.878, period=19, unitLines=1)`.

## Preview

Live screenshot — **powered together with dsh-thinking-levels**: the custom model's "thinkable"
level dropdown (Default / Off / On). It demonstrates the capability-detection → takeover chain:

<figure>
  <img style="max-width:100%" alt="Custom model thinking-level dropdown (Qwen3.6-35B-A3B, options Default/Off/On): the detection + takeover chain — the dsh-thinking-levels capability card writes input/reasoningEfforts/compat on the llm-pi-ai model entry, then the dsh-llm-openai-completions adapter reads them and takes over the wire behavior (compat.thinkingFormat: qwen→enable_thinking, effort-capable→reasoning_effort passthrough)" src="assets/自定义模型的可思考.png" />
  <figcaption>Joint capability card + takeover chain with dsh-thinking-levels: one shared llm-pi-ai config — the <strong>card detects</strong> (writes input/reasoningEfforts/compat), the <strong>transport takes over the wire</strong> (sends enable_thinking / reasoning_effort per compat.thinkingFormat).</figcaption>
</figure>

## Install

Host compatibility: **every rc from `0.1.0-rc.8` through `0.2.1-rc.4`**, version-conditional in code (shape-detected settings faces, a `ToolCallId`/`CallId` shim, credentials → launch-environment → `process.env` key resolution). See the [install guide](./INSTALL.md) for all routes:

```bash
# npm (recommended)
dsh plugin --profile web add dsh-llm-openai-completions -w
# local tgz
dsh plugin --profile web add /path/to/dsh-llm-openai-completions-0.3.0.tgz -w
dsh web
```

## Known limitations

- **PDF support is endpoint-dependent** (MiMo chat rejects it outright; some relays accept it) — the `input` declaration is a capability claim; check your endpoint before declaring `pdf`.
- **Non-media file attachments** (e.g. `.txt`) have no cross-gateway wire shape; on taken-over routes they degrade to a text placeholder (content stays reachable through the file tools).
- **No `thinking_budget`** (deliberate).
- The thinking-level **selector** still comes from the model's reasoning metadata (llm-pi-ai + dsh-thinking-levels); this transport controls the wire behavior only.
- Restart `dsh web` after install; the takeover listener composes at boot.

## Development

```bash
npm install
npm run typecheck   # tsc --noEmit
npm test            # vitest (config / identify / serialize / sse / translate / prompt-source / version-conditional)
npm run build       # tsc → lib/
node scripts/audit-host-faces.mjs   # 15-rc dependency-surface audit
```

## Upstream proposal

This plugin doubles as a reference implementation for the llm-pi-ai / pi-ai
compatibility gaps: custom URLs should default `supportsDeveloperRole: false`,
the receive side should split `</think>` content, `compat` should expose
`supportsDeveloperRole` for gateways that genuinely support it — and the host
projection layer could grow the same capability-aware file-block gate this
plugin applies per route.
