# dsh-llm-openai-completions

> ✅ **0.3.0 复活（2026-10-05）。** 传输接管回归，带着 pi-ai 给不了的真功能：多模态真发（图片/音频/视频/PDF）+ 模态硬门禁、面向 dsh-promptbook 类消费方的 `llmOpenaiCompletions` 提示词源口子、凭据服务密钥，以及 `0.1.0-rc.8` – `0.2.1-rc.4` 全 rc 动态兼容。旧的 `settings.get` 世代架构已退役——判定为 `enabled && providers.includes(route)`（纯手工名单：逐路由勾选框就是真相），开关就在本插件自己的设置区。契约面：[AGENTS.md](./AGENTS.md)。

**定位**：作为 dsh-thinking-levels 可挂接的短路后端复活——按路由 `api` 声明**实装全部三种主流 API 格式**（OpenAI Chat Completions · Anthropic Messages · OpenAI Responses），主要为小米 MiMo 多模态打造：音视频与 PDF 真发。

## 说明文档 / README languages

[English](./README.md) · 中文 · [日本語](./README.ja.md) · [한국어](./README.ko.md) · [Deutsch](./README.de.md) · [Español](./README.es.md) · [Français](./README.fr.md) · [Italiano](./README.it.md) · [Русский](./README.ru.md) · [Português](./README.pt.md)

安装指南：[EN](./INSTALL.md) · [中文](./INSTALL.zh.md) · [日本語](./INSTALL.ja.md) · [한국어](./INSTALL.ko.md) · [DE](./INSTALL.de.md) · [ES](./INSTALL.es.md) · [FR](./INSTALL.fr.md) · [IT](./INSTALL.it.md) · [RU](./INSTALL.ru.md) · [PT](./INSTALL.pt.md) — [更新日志](./CHANGELOG.md)

**面向自定义网关的 OpenAI-completions 兼容传输接管**（vLLM / LM Studio / 自托管 OpenAI 代理）：插件对被接管路由短路 `llm/stream` 瀑布，用从不猜测的行为服务它们——数据面（baseURL / models / `reasoningEfforts` / `compat` / `input`）留在 **llm-pi-ai**，经 `settings.describe()` 实时读取。

- `system` **永远**是 `role: "system"`——自定义网关绝不收到 `developer`，开启思考也不会再触发 `Unexpected message role` 400（pi-ai 的 `detectCompat` 对非标准 URL 默认 `supportsDeveloperRole: true`，一旦模型带 `reasoningEfforts` 表就打挂所有自定义网关）。
- 思考由模型的 `compat.thinkingFormat` 驱动：
  - toggle 型模型（带 `reasoningEfforts` 表、无 `supportsReasoningEffort`）→ 恒发 `chat_template_kwargs.enable_thinking`（+ preserve），无视配置格式——裸 vLLM 的 Qwen3 模板只认这个
  - `qwen` → 顶层 `enable_thinking: boolean`（不发 `reasoning_effort`、不发预算）
  - `qwen-chat-template` → `chat_template_kwargs.enable_thinking`（+ preserve）
  - effort 型 → `reasoning_effort` 透传（Qwen3.8 风格）
- 接收侧拆分 Qwen3 风格 `</think>` 内容（vLLM 把思考渲染进 `content`、无 `reasoning_content` 字段）为 reasoning 块，并认 `reasoning_content` / `reasoning` / `reasoning_text` 三字段。
- 刻意不发 `thinking_budget`（避免截断意外）。

## 🎉 0.3.0 — 多模态真发 + 模态硬门禁

短路消费瀑布发生在宿主把 file 块投影成文本句柄**之前**，媒体以结构块抵达并直接编码上线——零宿主补丁、零句柄重建：

- **图片** → `image_url` data-URI 段（多图保序、文本按源顺序交错）
- **音频** → `input_audio` 段（base64 + 格式）
- **视频** → `video_url` data-URI 段（内联上限 20 MB）
- **PDF** → OpenAI `file` 段
- **模态硬门禁**：发送前对全量历史的每个媒体块按模型 llm-pi-ai `input` 声明逐块校验；未声明模态被**大声拒绝**（`INVALID_REQUEST`，指明模态名），而不是静默降级成文本。
- 一次性调用（`session-title`）剥离媒体块且从不思考。
- 字节来自附件服务（`readImage` / `readFileStream`）；非视觉模型遇图依旧大声拒绝（`UNSUPPORTED_CONTENT`）。

## 🎉 0.3.0 — `llmOpenaiCompletions` 提示词源口子

`ctx.provide("llmOpenaiCompletions", { listHostedModels, registerPromptSource })`——与 dsh-llm-mimo 的 `llmMimo` 同款契约，面向 dsh-promptbook 类消费方：按 `(provider, model)` 替换**实际下发**的系统提示词与工具描述，确定性纯函数（缓存安全）、只改文本（绝不碰 `name`/`parameters`）、无注册源零行为。作用域保证：只在被接管路由的 dispatch 内生效。完整契约：[AGENTS.md §1](./AGENTS.md)。

## 三种线缆面（按路由 `api`）

| 面 | 端点 | 认证 | 思考 | 模态 |
|---|---|---|---|---|
| `openai-completions`（缺省） | `{base}/chat/completions` | Bearer | thinkingFormat 矩阵 | 图片/音频/视频/PDF |
| `anthropic-messages` | `{base}/v1/messages` | `x-api-key` + 版本头 | off/一次性 → disabled | **仅图片** |
| `openai-responses` | `{base}/responses` | Bearer | `reasoning.effort`（诚实折叠） | 图片/音频/视频/PDF |

- 每面：`max_tokens` = 请求值 → 模型行 → 路由默认 → 8192；leading system 消息提取进各面的 system 通道并从消息列表剥离。
- Anthropic 配对纪律：tool_use/tool_result 必须配对（破碎历史 = 大声 `INVALID_REQUEST`）；助手思考不回放（harness 无签名字段——严格弱于 chat 面）。
- Responses 边界：`stop` 丢弃（无 Responses 拼写）；reasoning 档位诚实折叠；真机探针校准待对 MiMo 端点执行。

## 接管判定（单一事实源）

```
takeover(route) = section.enabled === true
                  && section.providers.includes(route)
```

```yaml
# ~/.dsh/profiles/web/cordis.patch.yml（或 设置 → 插件 → dsh-llm-openai-completions）
llm-openai-completions:
  enabled: true
  providers:        # 接管名单——唯一真相（见下）
    - local-35b
```

- 开关与接管名单在本插件**自己的设置区**（`.volatile()`——运行时可改，宿主自动生成表单）。
- **dsh-thinking-levels 驱动两个字段**：它的 `takeover` 开关把 `{enabled}` 镜像写进本 section，其模型面板的逐路由接管勾选框直接写 `providers`——勾选框就是真相，dispatch、`listHostedModels` 与控制层门控读的是同一份集合。
- 关掉开关（或卸载插件）即原样回落 pi-ai——没有需要回退的 adapter 注册。
- 你的 llm-pi-ai 配置原样保留（一份共享配置；本适配器只读——字段全表：[docs/settings-spec.md](docs/settings-spec.md)，接管契约：[docs/takeover-spec.md](docs/takeover-spec.md)）：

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
            thinkingFormat: qwen        # 只发 enable_thinking，不发 reasoning_effort
```

## 采样参数（按路由钉值）

宿主的对话主循环**从不设** `temperature`，所以自定义网关会走自己的默认值——vLLM 是
`1.0`。部分量化 kernel 在这条路径上会采崩（实测某 NVFP4 + 投机解码的 vLLM 端点：
`temperature >= 0.15` 输出坍缩，`0` 正常）。`sampling` 表为**被接管的路由**钉一组采样值：

```yaml
llm-openai-completions:
  sampling:
    local-35/Qwen4-35B-A3B:      # 精确的 provider/model 键
      temperature: 0
      topP: 0.95
      topK: 20
      minP: 0.05
      repetitionPenalty: 1.05    # 1–2；1.0 为中性
      presencePenalty: 0.3       # 0–2；0.0 为中性
    local-35:                    # provider 级兜底（精确键优先）
      temperature: 0
```

语义：

- 键形状为 `provider/model` → `provider` 兜底，与 `extraInputs` 完全一致。
- `temperature` **只在调用方没给值时补**。调用方显式传了就尊重它（`0` 也算显式给值）；
  没配置的路由请求体零改动。
- `topP` / `topK` / `minP` 宿主根本没有对应字段，因此配置了即生效。`0` 同样是合法值、
  原样发送、不会被真值判定吃掉；多数实现里 `0` 表示「关闭该截断」。
- `repetitionPenalty`（范围 1–2；vLLM / llama.cpp / SGLang 扩展，`> 1` 压制已在上下文中的
  token）与 `presencePenalty`（范围 0–2；OpenAI 兼容的加性惩罚）是**按路由配置的重复惩罚
  基线/下限**：配置后每个请求都发送，包括第一次健康请求。`1.0` / `0.0` 是中性（关闭）值；
  留空则该键不发送。`repetitionPenalty: 0` 越界会被拒绝——请用 `1.0` 或留空。两者
  **不可互换**：数学不同、后端支持也不同。两者都不属于 OpenAI 官方字段，只给文档里确实
  声明支持的后端配置。
- **face 能力优先于配置**：`topK` 在 `openai-responses` 面不发送，`minP` /
  `repetitionPenalty` / `presencePenalty` 只在 `openai-completions` 面发送（Anthropic
  Messages 与 Responses 两个 API 都不定义它们）。被丢弃的键会出现在插件 debug 日志
  `sampling resolved=… face=… keys=… dropped=…` 里——这是能力差异而非配置错误，
  所以同一张表可以跨 face 复用。
- **配置的重复惩罚是下限，不是一次性的起始值**：自动升档只会在基线之上抬高——
  `effective = max(base, min(cap, base + step × level))`。`base` 是你配置的值（未配置时取
  中性值），`step` 为 `0.05 / 0.3`，`cap` 为 `1.1 / 0.6`，最多两档。配置值高于 cap（例如
  `1.2 / 0.8`）时原样保留、绝不被拉低。只配一个键时，另一个键按中性值参与升档。
- **退化升档是临时的、按路由生效的**：守卫在某条路由上判到退化后，该路由随后 10 分钟内的
  请求会带着升档后的 `repetitionPenalty` / `presencePenalty`；该路由一次健康完成即清除
  升档，随后回到**配置的基线**（而不是回到「无惩罚」）。升档只存在适配器实例的内存里、
  按 `provider/model` 键控，**从不写回配置**。失败文案会给出本次有效的
  `repetition_penalty` / `presence_penalty` 与 `auto level`；已到上限或基线高于上限、
  无法再升时明确写 `unchanged at ceiling`。

对本次出问题的 `local-35/Qwen4-35B-A3B-NVFP4` 路由，建议从 `repetitionPenalty: 1.05`、
`presencePenalty: 0.3` 起步（保留现有 `temperature: 0.05`、`minP: 0.05`）；第一次 trip 后
自动升到 `1.1 / 0.6`。若 tool-call JSON 或推理质量出现退化，先降到 `1.02 / 0.1` 或只保留
`repetitionPenalty: 1.05`，不要一上来超过 `1.1 / 0.6`。非 NVFP4 路由先留空；`presence_penalty`
会被 llama.cpp server 忽略，请按实际后端选择。

### 已知坏端点：两组推荐配置

对「随机采样路径已坏」的量化端点：

```yaml
# 方案 A（推荐，确定性）：全链路贪心——唯一被反复验证稳定的档位。
sampling:
  local-35/Qwen4-35B-A3B:
    temperature: 0

# 方案 B（需要随机性时）：保留温度，用 minP 绕开坏采样路径
#（topK: 1 也能止坍缩——它等价于贪心——但贪心在长回答上会陷入重复循环，已实测。）
sampling:
  local-35/Qwen4-35B-A3B:
    temperature: 0.7
    minP: 0.05        # 实测 minP=0.5 已能救；先从低值开始再调
```

**反例（实测）**：在该端点上，`topP`（一路调到 `0.01`）与 `topK: 20` **都救不了**
坍缩，只有 `topK: 1` 与 `minP` 有效。不要以为「多配几个约束就好了」。

## 退化回环守卫（degeneration）

本地量化路由偶尔会在生成中途**退化**成「前缀增殖」回环——反复重吐自己句子的一个不断变长的前缀，
读起来是：

```
NowNow I INowNow I understand theNow I understand theNow I understand the...
```

实测样本 1230 字符只说了这一句话；本机会话记录里最坏的一条，一轮吐了 **1.66 MB** 同样的东西。
**没有任何传输层机制能发现它**：每次 HTTP 调用都成功，流以正常的 `stop` 结束，重试策略永远看不见。
唯一能看见的，就是正在读 token 流的这一层——所以守卫装在这里。

判定用两个实测信号（尾部 1200 字符窗口内）：`deflate(bytes)/chars`（压缩率）与 5-gram 重复位置占比。
两个都越线才判退化，阈值 `zip ≤ 0.16` 且 `repeat ≥ 0.85`，且累计至少 800 字符才开始判：

| 样本（实际判长） | zip | repeat | 精确周期 | 单元行数 | 结论 |
| --- | --- | --- | --- | --- | --- |
| 退化（本 bug，1200） | 0.097 | 0.920 | 无 | — | trip: prefix-amplification |
| 表格重复 8 次（1024） | 0.123 | 0.877 | 128 | 4 | pass: structured-template |
| 清单重复 8 次（1016） | 0.080 | 0.926 | 127 | 5 | pass: structured-template |
| `{"k":"v"},` 重复 60 次（600） | 0.032 | 0.983 | 10 | 1 | trip: short-loop |
| `I will keep going. ` 重复（1200） | 0.027 | 0.984 | 19 | 1 | trip: short-loop |
| `package-lock.json`（1200） | 0.172 | 0.793 | — | — | pass: 两阈值均未越线 |
| 正常散文（1200） | 0.361 | 0.415 | — | — | pass: 两阈值均未越线 |

这两个信号是**必要但不充分**的，本守卫的上一版却断言它们足够：当时用的「合法样本」只有 640 与
508 字符，短于 `minChars`，从未被真正判过，所谓「零误报」是空判。按守卫实际会判的长度重测，
重复的表格**两条阈值全都越线**——它比退化样本更不可压缩、同时更重复，任何阈值都分不开两者。

真正的判据是结构。两条信号都越线后，改由窗口的**精确重复周期**（KMP 前缀函数，零失配）与
该周期内的**非空行数**决定：

| 步 | 条件 | 结论 |
| --- | --- | --- |
| 1 | `zip > maxZip` 或 `repeat < minRepeat` | pass（信号不足） |
| 2 | 无精确周期 | trip `prefix-amplification` |
| 3 | 周期 < `minPeriodChars`（48） | trip `short-loop` |
| 4 | 单元非空行数 ≥ `minUnitLines`（3） | pass `structured-template` |
| 5 | 其余 | trip `verbatim-unit-loop` |

前缀增殖回环**根本没有周期**（它每次从不同接缝重入自己的句子），这正是它与重复表格可分的理由。
工具参数（`tool-call-delta.argumentsDelta`）是第三条受判通道：函数 JSON 里的回环不渲染任何东西，
只有这一层看得见。

一旦判定，本次生成以 `DEGENERATE` 失败中止——**不重写、不修补**模型输出（那才是猜）。因为什么都没产出，
重试是安全且合理的：把 `DEGENERATE` 加进该路由的重试码即可自动重试。

```yaml
llm-pi-ai:
  providers:
    local-35:
      retryPolicy:
        mode: normal
        maxRetries: 2
        retryableCodes: [DEGENERATE, EMPTY_RESPONSE, TIMEOUT, TRANSPORT]
```

守卫可调（一般不必）：

```yaml
llm-openai-completions:
  degeneration:
    enabled: true
    windowChars: 1200     # 判据窗口（尾部字符）
    minChars: 800         # 少于这么多字符不判
    maxZip: 0.16          # 压缩率下限
    minRepeat: 0.85       # 5-gram 重复占比上限
    minPeriodChars: 48    # 周期短于此一律算短回环，不算模板
    minUnitLines: 3       # 周期单元至少这么多非空行才算结构化模板
    maxBlockChars: 200000 # 单块字符硬上限（超了直接判退化）
```

调试日志会打印判定依据：`degenerated into a repetition loop: short-loop in arguments after 812 chars (zip=0.134, repeat=0.878, period=19, unitLines=1)`。

## 预览

实况截图——**与 dsh-thinking-levels 联动**：自定义模型的"可思考"档位下拉（默认/关/开），演示能力检测 → 接管链路：

<figure>
  <img style="max-width:100%" alt="自定义模型思考档位下拉（Qwen3.6-35B-A3B，默认/关/开）：检测 + 接管链路——dsh-thinking-levels 能力卡在 llm-pi-ai 模型条目写入 input/reasoningEfforts/compat，本适配器读取并接管线缆行为（compat.thinkingFormat: qwen→enable_thinking，effort 型→reasoning_effort 透传）" src="assets/自定义模型的可思考.png" />
  <figcaption>能力卡 + 接管链路：一份共享 llm-pi-ai 配置——<strong>卡片检测</strong>（写入 input/reasoningEfforts/compat），<strong>传输接管线缆</strong>（按 compat.thinkingFormat 发 enable_thinking / reasoning_effort）。</figcaption>
</figure>

## 安装

宿主兼容：**`0.1.0-rc.8` 至 `0.2.1-rc.4` 的每个 rc**，代码内按版本条件兼容（形状检测的 settings 面、`ToolCallId`/`CallId` shim、凭据 credentials → 启动环境 → `process.env` 三级链）。全部安装途径见[安装指南](./INSTALL.zh.md)：

```bash
# npm（推荐）
dsh plugin --profile web add dsh-llm-openai-completions -w
# 本地 tgz
dsh plugin --profile web add /路径/dsh-llm-openai-completions-0.3.0.tgz -w
dsh web
```

## 已知边界

- **PDF 支持因端点而异**（MiMo chat 直接 400，部分中转接受）——`input` 声明是能力声明；勾选 `pdf` 前先确认你的端点。
- **非媒体文件附件**（如 `.txt`）没有跨网关线缆形状；被接管路由上退化为文本占位（内容仍可经文件工具读取）。
- **不发 `thinking_budget`**（刻意）。
- 思考档位**选择器**仍来自模型推理元数据（llm-pi-ai + dsh-thinking-levels）；本传输只管线缆行为。
- 安装后重启 `dsh web`；接管监听在 boot 时组合。

## 开发

```bash
npm install
npm run typecheck   # tsc --noEmit
npm test            # vitest（config / identify / serialize / sse / translate / prompt-source / version-conditional）
npm run build       # tsc → lib/
node scripts/audit-host-faces.mjs   # 15-rc 依赖面审计
```

## 上游建议

本插件同时是 llm-pi-ai / pi-ai 兼容缺口的参考实现：自定义 URL 应默认 `supportsDeveloperRole: false`、接收侧应拆分 `</think>` 内容、`compat` 应为真正支持它的网关暴露 `supportsDeveloperRole`——宿主投影层也可以长出与本插件按路由施加的同等的能力感知 file 块门禁。
