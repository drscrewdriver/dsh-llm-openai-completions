# Changelog

## 0.4.15

- **修复双挂载激活中断（issue #1）**：同一进程里插件被挂载两次时（dshmarket hot-mount 树 +
  profile bundle 层，两条解析路径各拿一份模块实例），宿主对第二个 `read_video` 插入抛
  `tool "read_video" is already registered`，异常打断整个 `apply()`，插件其余能力
  （takeover 监听、prompt-source seam、headerRules）一并失效。
- **注册改为幂等**：先探测宿主 `tools.get('read_video')`——"是否已注册"这个事实归 service
  所有，所以探测跨模块实例有效（模块级 latch 无效，正因为它按实例各自为政）；探到已注册就跳过
  并留 debug 日志。没有 `get` 的宿主（peer 低至 `0.1.0-rc.2`）退回异常兜底。
- **兜底必须窄**：只有 `is already registered` + 工具名同时命中才吞（全局层
  `(for a per-agent variant…)` 与作用域层 `in this scope` 两种文案都识别）；schema 校验、
  保留名之类的真实注册失败原样 rethrow——宿主契约变化不会被静默吞掉。
- 单次挂载路径逐字节不变：同一 `buildVideoTool` 调用、同一 `videoTool` 运行时 gate、同一
  else 分支，工具定义与 disposer 语义未动。
- 测试：新增 `tests/read-video-registration.spec.ts`（9 例：两种文案、fail loud、双挂载只注册
  一次、`get` 抛错时退回兜底）；全套 191/191 绿。回滚验证：把注册块还原成无条件
  `register` 后该 spec 5 例失败。
- **已知限制**：第二个挂载跳过注册后不持有 disposer。若第一个挂载（hot 树）先被卸载，
  `read_video` 会随之消失，直到下一次挂载。彻底解决需要 refcount 所有权，属生命周期改造，
  不在本次修复范围。

## 0.4.14

- **新增 `sampling` 配置面**（按 `provider/model`，`provider` 级兜底）：四个子键
  `temperature` / `topP` / `topK` / `minP`，只作用于本插件接管的路由。背景：宿主主对话
  路径从不设 `temperature`，自定义网关于是回落到自己的默认值（vLLM 是 `1.0`），
  部分量化 kernel 在这条路径上会输出坍缩。
- **语义分离**：`temperature` 仅在调用方未给值时补（调用方显式传值——含 `0`——一律尊重）；
  `topP` / `topK` / `minP` 宿主无对应字段，配置即生效。四个参数都按 `typeof === 'number'`
  判定，`0` 真的会发到 wire 上。
- **按 face 过滤**：`topK` 在 `openai-responses` 面不发送；`minP` 只在
  `openai-completions` 面发送（Anthropic Messages 与 Responses 两个 API 都不定义
  `min_p`）。这是能力差异而非配置错误，故静默丢弃并在 debug 日志
  `sampling resolved=… face=… keys=… dropped=…` 里点名（未配置时也打，便于对账）。
- **三条 face 全部接通**：`serialize.ts` / `anthropic.ts` / `responses.ts` 各加第 4 个
  可选参数（默认 `{}`，既有调用点与用例逐字节不变）。
- 文档：README / README.zh 新增「采样参数」章节与两组已知坏端点配方（方案 A `temperature: 0`；
  方案 B `temperature: 0.7 + minP`），并写明反例——`topP` 与 `topK: 20` 救不了该坍缩。
- 测试：新增 `tests/sampling.spec.ts`（19 例）、`tests/sampling-config.spec.ts`（12 例）、
  `tests/sampling-wire.spec.ts`（8 例，真实 adapter + stub fetch 断言请求体）；全套 181/181 绿。

## 0.4.13

- **headerRules 现在对 pi-ai 原生路由也生效**（opencode-go 修复）：新增
  `llm-pi-ai/request-headers` waterfall 监听，在 **每一条** pi-ai 推理调用上按同一张
  `headerRules` 表注入头（此前只在被 take-over 的 dispatch 里生效）。
  根因：`opencode` / `opencode-go` 是 pi-ai BUILTIN catalog provider，endpoint 声明在
  **每个 catalog model** 的 `baseUrl` 上（`https://opencode.ai/inference/go`），
  provider profile 里没有 `baseURL`，于是 `isTransportServable()` 为 false、
  路由永不 take-over、in-adapter 的 header 规则表对它们成了死配置——
  而 OpenCode 恰恰要求每次调用带 `x-opencode-session` 路由头。
- **规则形状扩展**：`headerRules[]` 新增 `providers?: string[]`（按路由 id 匹配）。
  catalog 路由的 endpoint 由厂商控制（`opencode.ai/...`），写死前缀会在厂商改路径时
  静默失效；按路由 id 命名则结构稳定。`baseURLPrefix` 仍是独立的匹配臂，
  二者命中其一即应用；两臂都空/不匹配则零改动。
- 语义不变：静态头先合并、动态头覆盖同名静态头、无值不写头、不匹配不改动、
  不修改输入对象。空规则表时监听器是纯 passthrough（且返回原 `Headers` 实例）。
- 测试：新增 `tests/pi-headers.spec.ts`（6 例，锁 route-id 匹配 / 前缀匹配 /
  同实例返回 / 无 sessionId 不写头）；全套 142/142 绿。

## 0.4.10

- **i18n**：新增葡萄牙语（pt-BR）locale——`locale/` 十语元数据文件（既有 zh/en/ja/ko/fr/de/it/ru/es + 新增 pt）、`package.json` files/exports 接入 `./locale/*.json`、`README.pt.md`/`INSTALL.pt.md` 镜像与全部 README/INSTALL 双向导航链接；`dsh.plugin.json` description 补 `pt` 键。
- 说明：0.4.9 已发布但仓库未同步版本号，本次直接跳至 0.4.10。

## 0.4.8 (2026-11-14)

- **宿主声明改有界区间（版本上下限改造）**：两处 `engines.dsh`（`package.json` / `dsh.plugin.json`）
  由逐 rc 精确枚举改为 `>=0.1.0-rc.2 <0.3.0`——下限＝原枚举起点，上限不含 0.3 线；0.2.x 线上
  后续新 rc 无需重发版即可安装。
- **peer 不动**：三个 `@deepseek-ai/dsh-*` peer 仍逐 rc 枚举（npm/pnpm 解析不带
  `includePrerelease`，peer 写区间会漏中间 rc 导致 ERESOLVE）。`AGENTS.md` 契约句同步改写。
- 纯元数据发版，代码零改动；vitest 122/122 绿。

## 0.4.7 (2026-11-01)

- 版本号推进（本版 CHANGELOG 条目缺失，据 package.json 与 dist-tag 对账为已发布版）。

## 0.4.6 (2026-10-28)

- hosts: 追加 `0.2.1-rc.4` 声明面枚举（18→19 档；dsh-* peer 三包 credentials/launch-environment/llm 均 npm 实测 rc.4 在版；rc.3→rc.4 全段 9 commits 仅触 ACP/MCP stdout 诊断与 UI tooltip，本插件不消费该面，代码零改动纯元数据发版；农场 rc.4 格挂账待命）

## 0.4.5 (2026-10-24)

- hosts: 追加 `0.2.1-rc.3` 声明面枚举（17→18 档；rc.2→rc.3 契约面零断裂——host-matrix 14 列配对探针复核 + source-analysis v0.2.1-rc.3 四件套，本插件不触 ctx.web provider 钉选/模型标签槽/startSession 调用面，代码零改动，纯元数据发版）
## 0.4.4 (2026-10-18)

- hosts: 追加 0.2.1-rc.2 声明面枚举（34/34 @deepseek-ai/* 宿主 peer 逐包 npm 实测 rc.2 在版；本插件不触 ctx.web provider 与 conversation.input.model.label 槽，代码零改动，纯元数据发版；农场 rc.2 格挂账待命）

## 0.4.3 — 宿主 0.2.1-rc.1 补上界（2026-10-17）

### 变更

- **装载判据补齐 `0.2.1-rc.1`**：`engines.dsh`、三个 `@deepseek-ai/dsh-*` peer、`dsh.plugin.json` engines
  统一改为全 16 线精确枚举（`0.1.0-rc.2 … 0.2.1-rc.1`，逐 rc 单列，禁区间/caret）。
- **devDependencies 三 peer 改钉 `0.2.1-rc.1`**：typecheck 真跑在 rc.1 API 上，消除 devDeps 假绿盲区。
- 补 `publishConfig.registry`（钉死 https://registry.npmjs.org）。
- README/INSTALL 兼容句与 `scripts/audit-host-faces.mjs` 矩阵随移至 16 线。
- 无代码行为改动：LLM 序列化面（`options.messages`、`llmOpenaiCompletions` 接缝、`enable_thinking` /
  `</think>` split）在 rc.1 下 typecheck+build+test 全绿，未见断裂。

## 0.4.2 — 视频工具与形状降级（2026-10-13）

### 新增

- **`read_video` 工具**（`src/video-tool.ts`）：把本地视频文件作为原生 file block 附进会话上下文，
  下一轮以 `video_url` data-URI part 交给被接管的模型。工具本身不发 API —— 视频随会话自己的
  模型流量走，计费、凭据、历史留在同一处。定义是手写的编译期 JSON-Schema 子集（与
  `@deepseek-ai/dsh-tools` 的 `defineTool` 同形），所以**不新增 dsh-tools 依赖、peer/engines 矩阵不动**。
  开关 `videoTool`（volatile，默认开）。
- **`modalFallback: 'refuse' | 'mask'`**（`src/adapter/mask.ts`）：当会话历史里有目标模型在选中
  wire face 上带不动的媒体块时，`mask` 用确定性 meta 文本替换它们而不是拒请求；`refuse`（默认）
  保留硬闸。mask 是**请求局部**的：会话历史仍保留结构化块，切回可承载媒体的模型即恢复原生查看。
  执行次序是重点：mask 跑在 `adapter.stream()` 里 **`enforceModalities` 之前**，所以被 mask 的请求
  仍然要过闸（此前把 mask 放在 `serializeRequest` 里是死代码，因为闸先抛异常）。

### 修复

- 双清单同步：`dsh.plugin.json` 停在 `0.4.0` 而 `package.json` 已到 `0.4.1-beta.4`，现两面 `0.4.2`。

### 验证

- `tsc --noEmit` 0 错；vitest 12 文件 / 122 例全绿（含新增 `tests/mask.spec.ts`）；`npm run build` 退 0。
- 兼容性矩阵未动：`engines.dsh` 与 peer 仍为全 15 线枚举（`0.1.0-rc.2 … 0.2.0-rc.2`）。

## 0.4.0 — Three wire faces（已发布，npm `latest` 曾指此版）

- **Per-route wire face from the pi-ai `api` declaration** — the transport now
  speaks all three protocols pi-ai can configure: `openai-completions`
  (default, unchanged), `anthropic-messages`, and `openai-responses`.
- **anthropic-messages face** (mimo-reference): `{base}/v1/messages`,
  `x-api-key` + `anthropic-version` headers, top-level `system` (the leading
  system message is extracted AND stripped — F2), required `max_tokens` with
  the every-request-first chain `options.maxTokens ?? model row ?? route
  default ?? 8192` (F1), `thinking:{type}` mapped from the effort (off /
  one-shot → disabled), tools as `input_schema`, strict tool_use/tool_result
  pairing (broken history = loud `INVALID_REQUEST`), full SSE event family
  (thinking/signature/input_json deltas, message_start/delta usage).
- **openai-responses face** (spec-full, probe calibration pending):
  `{base}/responses`, `instructions`, input items with multimodal parts
  (input_text / input_image / input_audio / input_file pdf), assistant
  tool-call history as `function_call` + tool results as
  `function_call_output` (both host message shapes), honest
  `reasoning.effort` folding (xhigh/max→high; on/off omit), SSE family
  (output_item.added / output_text.delta / function_call_arguments.delta /
  response.completed with usage / response.failed).
- **Face×modality gate intersection**: a modality must be declared by the
  model AND carryable by the face (anthropic = image only — MiMo silently
  drops the rest); refusals name the face.
- Known boundaries: assistant thinking is not replayed on the anthropic face
  (harness reasoning blocks carry no signature — strictly weaker than the
  chat face's reasoning_content passback); `options.stop` has no Responses
  spelling and is dropped; responses wire shapes await live MiMo probe
  calibration.
- max_tokens/model-row symmetry fix also applies to the chat face unchanged
  (options.maxTokens has always won there).


## 0.3.0 — Revival (unreleased)

> **Back from the dead (2026-10-05).** The 2026-10-01 discontinuation was about the
> retired short-circuit *bridge* in dsh-thinking-levels — the official llm-pi-ai compat
> face replaced it for basic wire fixes. This revival is a different deal: the transport
> comes back as a **feature-bearing takeover** (multimodal true-send, modality gate,
> prompt-source seam) that pi-ai cannot offer, with dsh-thinking-levels' takeover gating
> reading this plugin's judgment. The 2026-10-01 notice below is historical.

### Revival — transport takeover, modernized

- **Short-circuit listener, dual-flag**: `llm/stream` with `{ prepend: true, global: true }`.
  The old build registered fiber-locally and never saw LlmRuntime-originated waterfalls on
  current hosts; `global` crosses the fiber boundary. Takeover short-circuits pi-ai
  (`adapter.stream` without `next()`); anything else passes through untouched.
- **Judgment, single source of truth**: `enabled && (manual providers ∪ auto-identified)`
  where auto-identified = custom openai-completions gateway AND thinking declared — the
  identification functions are a same-origin port of dsh-thinking-levels' `takeover-sync.ts`
  (both repos' tests lock the semantics). The switch and manual list live in this plugin's
  own settings section (`.volatile()` — runtime-editable, host-generated form); the
  data plane stays in llm-pi-ai, read per request through `settings.describe()` — the
  0.1.7+ read channel (the old `settings.get(ns)` / `settings.register` faces no longer
  exist on any supported host, which is what killed the original architecture).
- **Multimodal true-send**: the short-circuit consumes the waterfall BEFORE the host
  projects file blocks to text handles, so image / audio / video / PDF blocks arrive
  structural and are encoded (`image_url` / `input_audio` / `video_url` / OpenAI `file`
  data-URI parts) from attachment-service bytes (`readImage` / `readFileStream`), with a
  20 MB inline cap on video. No host patches, no file-handle reconstruction.
- **Modality hard gate**: undeclared modalities are refused BEFORE send
  (`INVALID_REQUEST`, naming the modality) — silent loss is replaced by an explicit
  refusal on taken-over routes. One-shot calls (`session-title`) strip media and never think.
- **The `llmOpenaiCompletions` prompt-source seam** (contract in AGENTS.md, mirroring
  dsh-llm-mimo's llmMimo): `listHostedModels()` + `registerPromptSource()` let a
  dsh-promptbook-class consumer replace the actual system prompt and tool descriptions
  per (provider, model), with cache-safe determinism and a no-source passthrough.
- **Credentials service**: `apiKeyEnv` resolves through `credentials.resolve(credentialRef(…))`
  with launch-environment fallback and a loud `MISSING_CREDENTIAL` — no more bare
  `process.env`.
- **Host lines**: FULL 15-rc enum (0.1.0-rc.2 … 0.2.0-rc.2) at all three gate points (engines,
  dsh.plugin.json, peers) — cross-line ranges are a semver false claim. Version
  conditionality in code: settings dual read channel (describe() on 0.1.7+, get(ns)
  before), legacy own-section registration (≤ 0.1.6, so the namespace stays visible to
  dsh-thinking-levels), ToolCallId/CallId import shim (0.1.0/0.1.1 lines),
  credentials → launch-environment → process.env resolution chain; `ToolCallId` import fixed for the 0.2.0 line; serializer
  handles both message shapes (0.1.x user-embedded tool results and 0.2.0 `role: 'tool'`
  messages).

### 2026-10-01 — Delisted / Discontinued (historical)

- **This project was discontinued and delisted from the maintained plugin set**:
  `dsh-thinking-levels` no longer needed it, so it was no longer maintained. npm stayed
  at **0.1.0** (published 2026-08-29); the local 0.2.0 line (vision / image input) was
  never published. Superseded by the 0.3.0 revival above.


The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-08-30

### 🎉 Major Feature — Vision/Image Input (major capability update, not a long-tail fix)

> A model that declares vision capability in its config (`input` contains `image`, written by the
> dsh-thinking-levels capability card as `['text','image']`) can now **receive user-uploaded images —
> single or multiple** — on this adapter. This closes the previous hard `UNSUPPORTED_CONTENT` ceiling
> and enables true vision workflows on custom OpenAI-completions gateways (vLLM Qwen-VL / LM Studio).

### Added
- **Vision-model image serialization**: user `image` content blocks are rendered as OpenAI-compatible
  multi-part `content` arrays with `image_url` data-URI parts (`data:<mediaType>;base64,<…>`),
  preserving **multi-image count and order** and interleaving text parts in the source order.
- **Attachment-aware byte resolution**: image bytes are resolved at runtime through an injected,
  lazily-resolved attachment store (`readImage` → base64), never during plugin apply.
- **Non-vision models still reject loudly**: a model that does **not** declare image input keeps
  throwing `UNSUPPORTED_CONTENT` on images — nothing is silently dropped.

### Breaking (internal only)
- `serializeMessages` / `serializeRequest` are now **async** and take an optional image source;
  `OpenAiCompletionsAdapter` gained a lazy attachment-store lookup parameter. No external callers.

## [0.1.0] - 2025-01-01

### Added
- OpenAI-completions-compatible adapter for custom gateways (vLLM / LM Studio / self-hosted proxies)
- `system` role always maps to `role: "system"` — eliminates `Unexpected message role` 400 on custom gateways
- Thinking driven by `compat.thinkingFormat` (qwen / qwen-chat-template / effort-capable modes)
- `</think>` content split on receive side — thinking text extracted to reasoning block
- Configuration in llm-pi-ai settings section
- Settings spec and takeover control spec documentation
