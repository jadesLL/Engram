# 内置 Agent 控制台：Engram 原生界面 + 原生进程内引擎

> **2026-12 全面去 DSH 化升级**：内置 Agent 已从外部 `@deepseek-ai/dsh` 子进程全面重构为 **Engram 原生进程内专精引擎**（`server/src/assistant/nativeRuntime.ts` + `nativeConfig.ts` + `llmStream.ts` + `nativeTools.ts` + `webTools.ts` + `contextCompaction.ts`）。
> - **配置真源**：模型提供商、API Key、联网搜索（博查 / Tavily / Serper / Exa / SearXNG + 免 Key 公共网页检索兜底）与推理循环参数全部直存 SQLite（`native_agent_models` / `native_agent_search` / `native_agent_runtime`），首次启动自动一次性迁移旧 `$DSH_HOME` 凭据与配置。
> - **零子进程**：不再拉起 `dsh web` 或随包 `node.exe`，所有 `/api/agent-console/*` 路由保持与 Android / 鸿蒙端窄代理 100% 兼容，直接毫秒级读写 SQLite。
> - **真流式 + 专精工具**：原生多协议流式客户端直接推送逐字正文与思考流，`AbortController` 即时中断；工具层在进程内直连知识库、收集箱、核名、客户调研与讯飞办公本，只读模式直接从工具注册层屏蔽写操作。

## 演进背景

早期版本内置 Agent 曾依赖外部 `@deepseek-ai/dsh` 并把 DSH 的 Web 界面塞进 iframe：

- 在桌面端「在新标签打开」会被 Electron 的主进程收口到系统浏览器（没有 Engram 登录 cookie），显示「未授权」；
- 网页的交互、主题、滚动与 Engram 割裂，手机上更是没法用；
- DSH 设置里大量条目（外观、字号、快捷键、发送行为……）只服务于 DSH 自己的聊天界面，Engram 不用，却全都被搬进了设置页。

现在由 Engram 原生界面直接管理影响内置 Agent 行为的全部配置：
模型（官方 DeepSeek / 自定义提供商 / 密钥 / 模型目录与上下文/输出预算 / 思考强度）、搜索与工具（联网搜索服务商、推理循环与上下文治理、进程内直连能力清单）、高级（本地 JSONL 运行轨迹日志开关与引擎诊断）。
SQLite（`assistant/nativeConfig.ts`）是唯一配置真源：控制台里改完保存后，聊天抽屉、就地 AI、自动取标题、视频理解、梦境思考与客户调研在下一轮直接生效，不存在两套配置。

## 首启默认值（2026-11）

- **只填一个 Key**：没配模型时，聊天抽屉输入区上方直接显示「填入 API Key 就能开始用」——填 DeepSeek 官方 Key 保存即可开聊。保存复用 `PUT /api/agent-console/models/official`（手机端已窄代理，零原生改动），Key 直接写入本机 SQLite（`native_agent_models`），因此控制台里显示的「密钥已配置」与首启是同一份状态。
- **不打扰**：点卡片右上角「稍后」会在本机 `localStorage` 记一笔 `agentSetupDismissed`，之后不再弹；设置页齿轮入口始终在。
- **默认模型**：默认使用 `deepseek-official` / `deepseek-chat`（默认上下文窗口 1M），不需要用户先选模型即可开聊。
- **状态口径**：`GET /api/assistant/status` 返回 `modelConfigured`（SQLite `native_agent_models` / `DEEPSEEK_API_KEY` / 兼容旧 `agent_config` Key 任一命中即为 true），前端只在它为 `false` 时显示首启卡。

## 架构

```text
浏览器（Vue3 原生页面 /settings/agent-console）
  │  Engram 登录态 / Agent 令牌（桌面、网页）或同步成员令牌（手机经窄代理）
  ▼
Fastify：/api/agent-console/*（routes/agentConsole.ts）
  │  直接读写 SQLite 配置真源（assistant/nativeConfig.ts），零子进程、零 RPC 代理
  ▼
Engram 原生进程内引擎（assistant/nativeRuntime.ts）
  └─ 聊天 Agent、编辑器就地 AI、自动取标题、视频理解、梦境思考与客户调研共用同一份配置
```

- 配置真源：`main/server/src/assistant/nativeConfig.ts`（读写 SQLite `native_agent_models` / `native_agent_search` / `native_agent_runtime`，首次启动无感迁移历史 `$DSH_HOME` / 旧 `agent_config`）；
- 业务层：`main/server/src/routes/agentConsole.ts`（owner / Agent 令牌 / 同步成员令牌；统一维护乐观锁 `expectedRevision` 与模型/搜索/高级轨迹日志读写）；
- 轨迹与脱敏：`main/server/src/assistant/traceLog.ts` + `main/server/src/lib/redact.ts`（按日滚动 JSONL 轨迹，自动脱敏密钥/令牌/Cookie，仅落本机 `DATA_DIR/agent/traces/`）；
- 前端：`main/web/src/views/AgentConsoleView.vue` + `components/agentConsole/*` + `lib/agentConsoleApi.ts`；设置页入口卡在 `components/settings/AgentConsolePanel.vue`。

## 接口（owner / Agent 令牌 / 同步成员令牌）

> v1.5.1 起：Android 绑定中枢后，手机本机服务用同步成员令牌窄代理 `/api/agent-console/*`（以及视频配置 / 梦境 / 指南），手机只做配置界面，原生引擎与 Key 都在中枢。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/agent-console/status` | 原生引擎状态（恒常驻进程内，毫秒级返回 `Engram Native 1.0.0`） |
| POST | `/api/agent-console/restart` / `stop` | 兼容保留端点（原生引擎无需外部子进程重启，直接返回最新就绪状态） |
| GET | `/api/agent-console/models` | 归一化模型视图：默认模型、DeepSeek 官方卡、自定义提供商、可添加的声明式提供商、协议列表 |
| PUT | `/api/agent-console/models/default` | 保存默认模型（provider/model/reasoningEffort，reasoningEffort 为当前模型声明的档位名，默认 medium，带 expectedRevision） |
| PUT | `/api/agent-console/models/official` | 保存 DeepSeek 官方 Key / API 地址 / 模型目录 / 最大输出 token |
| PUT/DELETE | `/api/agent-console/models/providers/:id` | 新增/编辑/删除第三方或自定义提供商（含密钥与按模型 `contextWindow` / `maxTokens` / `reasoningEfforts` / `input`） |
| POST | `/api/agent-console/models/discover` | 拉取可用模型（网关返回 `context_length` / `context_window` / `max_tokens` 等元数据时一并预填；模型参数同时按 ZCode 规则预填） |
| POST | `/api/agent-console/models/resolve` | 按 ZCode 内置模型规则解析指定模型 ID + 协议 + Base URL，返回上下文窗口 / 最大输出 / 输入模态 / 思考档位与请求参数映射建议；规则源不可用时返回未匹配，不阻断手动填写 |
| GET | `/api/agent-console/plugins` | 搜索与工具配置卡（联网搜索 / 推理循环与上下文治理）+ 进程内能力清单 |
| PATCH | `/api/agent-console/plugins/config/:cardKey` | 保存联网搜索或推理循环配置（`web-search` / `agent-loop`） |
| PATCH | `/api/agent-console/plugins/toggle` | 开关内置能力（`native-web` / `native-doxent`） |
| GET | `/api/agent-console/advanced` | 本地运行轨迹日志（`sessionLog`）开关 + 引擎诊断信息（含 `traceDir`） |
| PUT | `/api/agent-console/advanced/session-log` | 持久化开启/关闭本地脱敏 JSONL 运行轨迹日志（带 `expectedRevision` 409 校验，默认关闭且永不上传） |
| GET | `/api/agent-console/settings/:ns` | 兜底：按 namespace（`web` / `agent-loop`）读原始配置视图（仅 owner） |

写接口支持 `expectedRevision` 乐观锁（读视图里返回），版本落后时服务端返回 409（`revision_conflict`），页面刷新后重试。

**模型的窗口与输出预算**：上下文窗口与最大输出 token 均可按模型单独设置，留空（或填 0）则分别沿用「搜索与工具 → 推理循环与上下文治理」里的「默认上下文窗口」（默认 1M，即 1000000 token）和「默认最大输出 Token」（默认 128K，即 128000 token）；官方 DeepSeek 默认模型目录的上下文窗口同样为 1M。所有 Token 输入框支持纯数字或带 K / M 单位（大小写均可，如 128k、1M、1.5M），保存时换算为整数 token，非法输入会给出提示而不是静默回退默认值；默认上下文窗口的有效范围为 16000–2000000，其余 Token 上限为 10M。窗口、输出上限与每模型思考强度档位映射都在 SQLite 真源（`native_agent_models`）、控制台读写接口、前端归一化与 `agent_model_config` 同步/YAML 解析中全程保留；聊天流式请求在 OpenAI Chat、OpenAI Responses、Anthropic Messages、Google Gemini generateContent（`google-generative-ai`）与 Google Interactions（`google-interactions`）五种协议下分别用它们作为窗口预算与输出上限默认值。

**ZCode 规则自动匹配（2026-12 起）**：内置 Agent 控制台的模型编辑器会在模型 ID 输入框失焦时，按 ZCode 开源仓库（`zai-org/ZCode`，Apache-2.0）的内置模型规则解析并自动补齐上下文窗口、最大输出 token、输入模态与思考强度档位。规则来源同时拉取两路并取 revision 更高者：① ZCode 控制面 `GET https://zcode.z.ai/api/v1/client/configs?app_version=<版本>&platform=<平台>` 下发的 `builtin_provider_config_json` 地址（再下载带 `revision` 的完整规则 JSON；实测控制面发布指针可能滞后于仓库）；② ZCode 开源仓库 main 分支的 `config/provider/zcode-builtin.json`（`raw.githubusercontent.com/zai-org/ZCode/main/...`，可用 `ENGRAM_ZCODE_RULES_GITHUB_URL` 改地址或用 `ENGRAM_ZCODE_RULES_DISABLE_GITHUB=1` 关闭）。服务端缓存在 `DATA_DIR/zcode-model-rules/`（`active.json` + `meta.json`），按控制面返回的 `clientConfigRefreshIntervalSeconds`（60–3600 秒，默认 1 小时）刷新，刷新失败保留 last-known-good 且绝不阻断手动保存。可用环境变量 `ENGRAM_ZCODE_RULES_URL` 直连镜像 / 反代的规则 JSON 或控制面地址（换源用，设置后只看该源），`ENGRAM_ZCODE_APP_VERSION` / `ENGRAM_ZCODE_PLATFORM` 控制面查询参数，默认 `4.2.4` / `win32-x64`。规则解析顺序与 ZCode 一致：`modelRules` → `modelApiRules` → `providerSiteRules` → `templateModelRules` → `builtinProviderModelRules`，模型名匹配忽略大小写、Base URL 经 URL 归一化，只取 Engram 运行时真正消费的字段；仅命中兜底 `.*` 通用规则时不覆盖用户手动配置（不会把未知模型改成“仅文本 + 通用思考映射”）。「获取可用模型」同样会按该规则预填新增模型。自动匹配填充的值仍只是模型配置的普通字段，保存后照常进入多端同步；用户手动修改思考档位档位名 / 发送值会清除对应自动映射，改回手动取值。

**请求参数映射（Option Map）**：ZCode 规则的 `reasoningLevel.map` 与 `maxOutputTokens.map` 是受限 CEL 表达式（字面量、变量、对象、数组、比较 / 逻辑 / 算术与条件表达式，无函数调用 / 成员访问 / IO），求值结果作为 JSON Merge Patch 叠加到协议请求体上（`null` 删除字段、对象递归合并、数组整体替换；思考与最大输出两条映射写同一路径时会显式报冲突）。模型配置可额外保存 `reasoningLevelMap` / `maxOutputTokensMap`（随 `agent_model_config` 同步）；配置了思考映射时不再走旧的 `reasoning_effort` / Anthropic budget 发送逻辑，而是按所选档位名生成对应协议字段（如 OpenAI Chat 的 `thinking` / `reasoning_effort`、Responses 的 `reasoning.effort`、Anthropic 的 `thinking` / `output_config.effort`、Gemini 的 `generationConfig.thinkingConfig.thinkingLevel` / `generation_config.thinking_level`），最大输出映射则改写各协议输出上限字段。兼容网关 400 拒绝映射字段时 OpenAI Chat 会先退回旧 `reasoning_effort` 路径（保留最大输出映射）重试；Anthropic 继续复用现有的思考字段无损降级重试。

**思考强度**：每个官方 / 自定义模型都可以在模型行里添加、删除、上移 / 下移思考强度档位。每行由「档位名 → 发送值」组成：档位名是该模型对外的逻辑名称（可自定义，如 `minimal` / `low` / `high` / `xhigh` / `max` / 中文名称），发送值是选中该档位后实际发给模型 API 的参数值（例如档位名 `超高` → 发送值 `max`）；发送值留空表示该档位不发送思考参数，档位列表为空表示该模型不支持思考强度。档位按从低到高排列并保留用户声明顺序；档位名仅支持中文、字母、数字、点、下划线与短横线，最长 40 字，发送值最长 200 字。配置字段 `reasoningEfforts` 形状与 DSH 一致（有序对象 `{ 档位名: 发送值 }`），兼容 ZCode 风格的档位数组和 DSH `false` 空集写法；旧配置未声明该字段时默认 `low / medium / high`，显式空对象 / `false` 表示不发送思考强度。

内置 Agent 控制台「默认模型 → 思考强度」只列出当前默认模型声明的档位名（按声明顺序，标准名称带中文说明，自定义名称原样显示），默认 `medium`；保存默认模型时把档位名写入 `default.reasoningEffort`（默认模型本身仍不随同步下发）。切换模型、保存默认模型与解析任一模型端点时都会从当前模型的档位里回落到受支持档位：目标档位存在就用它；期望档与模型档位都是已知名称时取不超过目标的最高档（都更高则取最低档）；否则取模型声明的第一档。模型端点同时携带选中的档位名 `reasoningEffort` 与该档位映射出的真实发送值 `reasoningEffortValue`，模型不支持任何档位时不携带这两项。流式客户端用真实发送值构造协议字段：OpenAI Chat 写入 `reasoning_effort`，OpenAI Responses 写入 `reasoning.effort`；Anthropic Messages 把发送值换算成 extended thinking 预算（数字按 token 预算，`minimal` / `low` → 2048、`medium` → 4096、`high` / `xhigh` / `max` → 8192），发送值留空或为 `off` / `none` / `disabled` 时发送 `thinking: { type: 'disabled' }`，未知字符串则不发送思考字段。兼容网关不支持对应字段或思考参数时会自动降级重发。

**Agent 对话内的模型与思考强度（全局记住）**：`GET /api/assistant/models` 返回每个模型声明的档位名 `options[].reasoningEfforts`（按模型声明顺序，空数组表示不发送强度）、控制台默认模型/强度（`default` / `defaultReasoningEffort` / `default.reasoningEffort`），以及本机记住的全局选择 `preference`（`{ provider?, model?, reasoningEffort? }`，空对象 = 用户从未选过，此时用控制台默认）。聊天抽屉与 AI 首页输入区提供「模型」与「思考」下拉：下拉只列真实模型与当前模型支持的档位，**没有「跟随默认」伪选项**；模型触发条完整显示 `提供商 · 模型名`（空间不够时工具条换行而不是截字），档位标签统一「中文（原始档位名）」格式（如 `思考：低（low）`、`思考：中（medium）`、`思考：高（high）`、`思考：超高（xhigh）`、`思考：最高（max）`，自定义档位名原样显示），模型不支持任何档位时整个强度下拉隐藏。用户选择后经 `PUT /api/assistant/chat-preference`（体为 `{ provider?, model?, reasoningEffort? }`，`{}` 清空记忆）写入本机 SQLite `settings` 的 `chat_model_preference`，不参与多端同步：换会话、新建对话、从首页提问、重启软件都保持上次选择；只有从未选过时才用控制台默认（改了控制台默认，未选过的部分跟着走；已选过的部分不变）。运行时的用户对话轮次（非系统会话）在每轮开始前读取全局记忆并按当前模型声明的档位回落（`reasoningEffort` 不支持时落到受支持档位）；梦境思考 / 任务看板 / 客户调研等系统会话仍用控制台默认，不受聊天输入区选择影响。`PATCH /api/assistant/sessions/:id` 的 `model` 字段保留兼容旧客户端：仍写会话行 `assistant_sessions.model_route`（支持 `{ provider, model, reasoningEffort? }`、仅 `reasoningEffort` 与 `null`），同时把选择同步进全局 `chat_model_preference`（`null` 清空记忆）。在设置页保存默认模型 / 思考强度后，聊天抽屉与 AI 首页的模型目录会立即刷新，不需要等缓存过期。

## 手机端（Android）：经中枢窄代理远程配置（v1.5.1）

- **能力位**：`GET /api/runtime/capabilities` 的 `features.agentConsole` / `features.videoConfig` 在桌面与 Docker 恒为 true；Android 本机服务在「已绑定中枢」时为 true，未绑定为 false（设置页「Agent 与自动化」整域隐藏，直接访问 `/settings/agent-console` 显示「请先在 多端同步 绑定中枢」）。`agentAdmin` 在手机上仍为 false：外部接入 / Agent 令牌不出现。
- **路由**：`EngramLocalServer.kt` 新增 `/api/agent-console/*` 窄代理（含新增的 `POST /api/agent-console/models/resolve`）+ `GET/PUT /api/settings/video-config` + 4 条 `/api/assistant/dream*` + `GET /api/guide`；均先过本机登录态，再以同步成员令牌转发中枢（`proxyAgent` / `proxyHub`）。
- **鉴权**：BFF 的 preHandler 从 `requireAuth` 改为 `requireAssistantAccess`（owner / Agent 令牌 / 同步成员令牌）；`/agent-console/*` 反代与旧 iframe 路径仍 owner-only。
- **安全**：手机能改中枢的模型 / 插件 / 预设 / 视频模型，但读不到任何 Key 明文（`credentials/describe` 只回 configured）；详见 `docs/ANDROID.md` 的「Agent 与自动化配置」。

## 视频理解模型（默认 DashScope / qwen3.8-omni-flash）

> 2026-11 起：「视频理解模型」不再由 Engram 单独维护 Base URL / API Key / 模型名，改为复用「内置 Agent 控制台 → 模型」里同一份 dsh 模型配置。
> 提供商与模型由 Engram 预置，用户只需要在控制台模型页填一个 DashScope API Key。

- **预置的默认提供商**：`dashscope`（显示名「阿里云百炼（DashScope）」）、OpenAI 兼容地址 `https://dashscope.aliyuncs.com/compatible-mode/v1`、模型 `qwen3.8-omni-flash`、凭据引用 `DASHSCOPE_API_KEY`；常量与只读解析都在 `server/src/lib/videoModel.ts`。
- **播种机制**（`server/src/assistant/videoModelDefaults.ts`）：第一次打开「设置 → Agent 与自动化 → 视频理解模型」时（`GET /api/settings/video-config` 或 `GET /api/inbox/video-status`），若 dsh 配置里还没有视频提供商，服务端先确保控制台在跑（`ensureConsole`），用 `settings/describe` 读 `llm-pi-ai` 当前的 providers，再用 `settings/mutate` 把 `providers.dashscope` 写进 dsh 的 web profile——之后控制台模型页就能直接看到这张卡。
  - **幂等**：Engram 设置里记 `video_provider_seeded=1`；dsh 配置里已有 `dashscope` 或已有带 `qwen3.8-omni-flash` 的提供商时直接跳过，不覆盖用户自己配的。
  - **冲突与失败**：revision 冲突（409）会重读一次再写；写失败不落标记，下次打开面板 / 保存开关时重试——控制台暂时起不来时 `GET` 的 `status` 会带 `seedError`，但不阻塞页面读取。
  - **只写提供商、不写 Key**：播种内容只有 displayName / api / apiKeyEnv / baseURL / models，Key 始终由用户在控制台里填。
- **用户只需要填一个 Key**：控制台模型页的 dashscope 卡填 DashScope API Key 即完成；Engram 设置页的面板只剩「启用开关 + 去控制台配置模型与 API Key 入口 + 当前模型展示」，Base URL / API Key / 模型名输入框与「测试连通性」按钮都已移除（后端 `POST /api/inbox/video-test` 仍在，保留给旧 Web 包与诊断）。
- **解析（纯读文件，不启动 dsh）**：提供商来自 `$DSH_HOME/profiles/web/cordis.patch.yml` 顶层 `llm-pi-ai` 的 `config.providers.*`，Key 来自 `$DSH_HOME/.credentials.yaml` 的 `refs.<apiKeyEnv>`（取不到再回退同名环境变量）。本机缺 Key（或本机根本没有 dashscope 提供商）时回落到多端同步下来的模型配置，见下方「模型配置多端同步」。提供商优先 `dashscope`，否则找含 `qwen3.8-omni-flash` 的那个；模型优先 `qwen3.8-omni-flash`，没有就用该提供商的第一个模型。
- **视频理解与成文分开取模型**：视频理解仍只挑 dashscope / qwen3.8-omni-flash（不读 `agent-default-model`）；**成文阶段跟随控制台的默认模型**（读 `agent-default-model`：官方 provider 沿用旧 Key，自定义 provider 用其 baseURL / `.credentials.yaml` 的 Key；控制台默认模型不可用时回退旧 `agent_config`，再回退视频模型跑纯文本）。聊天 Agent 的默认模型也是同一个，不再“两边互不覆盖”。
- **接口**：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/settings/video-config` | `{ settings: { video_config }, status }`；顺带幂等播种，失败时 `status.seedError` 带原因 |
| PUT | `/api/settings/video-config` | 只认 `video_config.enabled`（旧客户端带来的 baseUrl / apiKey / model 等字段一律忽略）；开关变化后补一次幂等播种 |
| GET | `/api/inbox/video-status` | 同款 `status` + `browserAvailable` / `platform`（收集箱页面用，同样触发播种；播种失败时另有顶层 `seedError`） |
| POST | `/api/inbox/video-test` | 用当前解析到的模型发一次最小文本请求；不看总开关，也不接受 baseUrl / apiKey 覆盖 |

- **status 字段**：`configured`（开关打开且模型 / Key 齐全）、`enabled`、`provider`、`providerName`、`baseUrl`、`model`、`hasKey`、`missing`、`keySource`（`local` = 本机控制台已配置 / `synced` = 来自多端同步、本机未配置 / `none` = 未配置；2026-11 新增，可选 `keyFromNode` 给出来源设备，旧服务端没有该字段时前端按 `hasKey` 降级）；另带旧面板固定值 `maxTokens: 4096`、`quality: 64`（720P）、`douyinBrowser: false`，兼容 v1.5.x 旧 Web 包。任何接口都不回显 API Key（面板只显示 Key 来源）。
- **视频管线**：`pipeline/inboxVideo.ts` 是两段式——第一段用解析到的视频模型（`lib/videoModelClient.ts` 固定走 OpenAI 兼容 chat/completions，视频是厂商扩展的 `video_url` 内容块，`maxTokens=32768`，截断时用已生成的 partial 继续）把视频/多图记成「观看笔记」；第二段用控制台默认文本模型（`completeText`，`maxTokens=32768`；候选链：显式注入 → 控制台 `agent-default-model` → 旧 `agent_config` → 视频模型纯文本兜底）按文章规范成文。正文不夹 `[mm:ss]`，需要定位看文末「视频时间点」；封面与 `frame:MM:SS` 关键帧由服务端落成页面资产（ffmpeg 运行时按需下载，失败只放封面；抽帧后 `lib/videoImageAlign.ts` 会把同一小节的段落和候选帧交给视频模型，选最匹配的段落与截图并把图移到该段之后，都不匹配就移除），抖音图文原图归档到文末附图。B站 CC 字幕不经过视频模型，直接进第二段成文。B站下载清晰度固定 720P，抖音浏览器兜底固定关闭。
- **相关文件**：`lib/videoModel.ts`（只读解析 + 默认提供商常量）、`assistant/videoModelDefaults.ts`（幂等播种）、`lib/videoConfig.ts`（`video_config` 只存 `{ enabled }`，默认开启；status 汇总）、`routes/videoConfig.ts`、`routes/inbox.ts`（video-status / video-test）、`lib/videoModelClient.ts`、`lib/editorModel.ts`（成文模型候选链）、`lib/videoArticle.ts`（正文去时间戳/时间点/来源收口）、`lib/ffmpegRuntime.ts` + `lib/videoFrames.ts` + `lib/videoImageAlign.ts`（运行时下载、抽帧与图-文对齐）、`lib/pageAssets.ts`（图片资产）、`pipeline/inboxVideo.ts`；前端面板 `web/src/components/settings/VideoPanel.vue`。

## 聊天运行时的模型路由（2026-11-08）

聊天抽屉走 dsh 的 SDK（`@deepseek-ai/dsh-sdk-client`），而 SDK 的 `initialize` **必须**显式带
`provider` / `model`：不带时它会兜底成 `deepseek-official` + `deepseek-v4-flash`。那个 id
不在模型目录里，dsh 对目录外模型一律按纯文本处理（`inputModalities: ['text']`），于是
MCP/工具结果里的图片被投影成占位文本（`model "..." does not declare image input`），控制台里
给模型勾的「图片」也永远不生效——控制台的 `agent-default-model` 设置只被 dsh 网页端与 headless 读，
dsh 0.2.x（含 0.2.2）的 SDK 会话不读它。

因此聊天运行时启动前会用 `dsh --profile web --dump-config` 读一次「有效默认模型」，再显式交给 SDK
（`assistant/agentModelRoute.ts`）：

- 用户在控制台保存过默认模型 → profile patch 顶层 `agent-default-model` 的 config 生效；
- 没保存过 → dsh 自带 bundle 默认值（`deepseek-flash`，目录里声明了文本 + 图片）；
- 读不到（dsh 版本变化 / dump 失败）→ 回退 SDK 默认路由，聊天照常可用，只是没有目录里的能力位；
- 控制台改了默认模型或模型目录 → profile patch 内容变化 → 运行时配置指纹变化 → 下一轮自动重开
  （dump 结果按指纹缓存，不会每轮起子进程）。

所以「模型目录里勾图片」只对目录中的模型条目有效，**还要把控制台的默认模型指向该条目**，
聊天抽屉才会真的能读图片与截图。

### 对话内切换模型（2026-11-29；2027-01-01 改为全局记住）

聊天输入框左下角的「模型」与「思考」下拉来自 `GET /api/assistant/models`（官方目录 + 自定义提供商 +
本机记住的全局选择 `preference`，不启动控制台进程）。选择经 `PUT /api/assistant/chat-preference` 写入本机
SQLite `settings` 的 `chat_model_preference`，用户选过的模型与思考强度在换会话、新建对话、重启软件后都
保持，只有从未选过时才用控制台默认模型/强度。会话行 `assistant_sessions.model_route` 仍由旧客户端
`PATCH /api/assistant/sessions/:id` 的 `model` 字段写入并兼容读写，但用户会话运行时以全局记忆为准
（每轮开始解析一次，正在运行的一轮不受影响）。该偏好**不参与多端同步**；手机经窄代理读写中枢口径。

## 模型配置多端同步（2026-11）

> 起因：用户报「视频理解模型的 API Key 多端同步没有生效」——视频理解复用控制台的 dsh 模型配置，而这份配置原先按设计不进同步（旧版 `USER-GUIDE` 的「同步范围之外」一节）。
> 用户确认后，把「内置 Agent 控制台 → 模型」里的提供商 / 官方 DeepSeek 配置 / 相关 API Key 纳入多端同步的**设置**分类，视频理解随之在每端可用。完整契约见 [`AGENT-MODEL-SYNC.md`](./AGENT-MODEL-SYNC.md)。
> **2026-11-29 起**：默认模型（`agent-default-model`）与对话模型不再同步——各端自己选默认模型，对话里切换的模型只存本机会话行。
> **2026-12-31 起**：每个模型提供商（官方 DeepSeek 与每个自定义提供商）可单独勾选「同步」（默认勾选）；取消同步后该提供商及其全部模型 / Key 只留本机并从其它同步设备移除，重新勾选恢复。

- **同步什么**：自定义提供商（`config.providers.*`：displayName / api / baseURL / apiKeyEnv / models[含 id / name / contextWindow / maxTokens / input]）、官方 DeepSeek 配置（apiKeyEnv / baseURL / maxTokens / models），以及**只被这些已勾选同步的提供商引用到的** Key。**同步粒度为整个模型提供商**：未勾选「同步」的提供商（官方或自定义）及其全部模型 / Key 只留在当前设备，不上传；重新勾选后整体恢复同步。**默认模型不同步**（每端按自己的控制台选择跑，取消某提供商同步也不会改写本机默认模型）；插件 / Agent 预设 / 权限模式 / dsh 的其它凭据仍各端自配。
- **走哪条管道**：偏好项 `agent_model_config`（JSON 字符串，`version: 1`），归属「设置」分类——设置 → 多端同步 → 同步内容 里关掉「设置」就不再收发；分类开关按设备保存。`video_config` 的开关同样登记进偏好项，两端开着视频理解才一致。
- **合并口径：并集 + 提供商墓碑 + 本机不同步提供商保护**。本机独有内容保留；同 provider id / 同 Key 引用远端胜；`official` 远端有值才覆盖；`default` 恒为空（不同步，旧载荷里的 default 也会被丢弃）。**删除提供商与取消提供商同步都跨端生效**：在模型面板删除提供商、或取消某提供商（含官方 DeepSeek，墓碑 key 为 `deepseek-official`）的「同步」时，BFF 写 `removedProviders[id]` 墓碑并立即镜像；其它端收到后把该提供商连同它专用的 Key 一起移除（官方配置及其不再引用的 Key 同样移除）。**本机标为 `sync: false` 的提供商不会被远端墓碑删除**（只保留在自己设备并从同步载荷省略）；远端仍列出该提供商或本机重新勾选「同步」后对应墓碑作废并恢复同步。应用远端后只把同步投影（不含本机不同步提供商与对应 Key）写回偏好，并用 digest（`agent_model_sync_digest`）抑制回声——只有「合并结果与远端不同」时才回推一次，收敛即停。取消同步也不改写本机默认模型。注意：群组里未升级的一端仍会按并集把它还持有的提供商推回来，删除语义要各端都更新后才完整。
- **写入本机的方式**：模型配置保存在原生 SQLite 的 `native_agent_models`（旧 `$DSH_HOME` 文件在首次读取时一次性迁移，兼容路径保留文件级读写单测）。同步回调直接写本机配置，不启动子进程、**不碰本机 `default`**；本机提供商的 `sync: false` 标记随配置保留。写失败不打断同步轮：payload 暂存设置 `agent_model_sync_pending`，下次启动 / 读取 / 保存时重试。
- **视频侧回退**：视频解析先读本机 SQLite 原生模型配置，缺 Key（或本机根本没有 dashscope 提供商）时用同步设置里的 `providers.dashscope` + 对应 Key 补上。面板按 `status.keySource` 显示「本机控制台已配置 / 来自多端同步（本机未配置）/ 未配置」，只显示来源、不显示 Key。
- **手机端**：不参与、也不落模型 Key——Kotlin 侧不加这些 preference key，未知 key 按现有逻辑跳过；手机上看到的是中枢那份配置与状态（窄代理），视频提炼与聊天都在中枢执行。
- **安全**：任何接口都不回显 Key（沿用 `hasKey` / `keySource`）；同步日志只记偏好项的中文名「内置 Agent 模型配置」、不记值。同步数据里含 Key 明文，只发给同步群组内的设备——群组设备本身互信（能改对方模型指向），与既有同步模型一致。

## 原生进程内引擎优势与权限收敛

- **零外部子进程与零 Node ABI 耦合**：内置 Agent 直接运行在 Engram 服务进程内（Electron `ELECTRON_RUN_AS_NODE=1` 与 Docker Node 均原生运行），不再携带随包 `resources/node/node.exe`，也不再整棵解包 `server/**`。
- **两档真实权限模式**：收敛为「允许知识库读写（默认，`danger-full-access`）」与「只读（`read-only`）」（旧版 `workspace-write` 无感映射为读写）；只读模式下直接从工具注册表剥离所有写工具、核名写操作、调研建单与外设命令。
- **本地结构化运行轨迹（JSONL）**：高级面板提供「记录本地结构化运行轨迹」开关（默认关闭，持久化于 `native_agent_runtime.sessionLogEnabled`）；开启后按日写入 `DATA_DIR/agent/traces/YYYY-MM-DD.jsonl`（单文件 20 MB 自动滚动、默认保留 14 天），记录每轮步数、用量、重试、压缩与工具耗时，所有 API Key / Bearer / Cookie / Engram 令牌均在落盘前统一脱敏，永不上传。

## 前端落位

- 路由：`/settings/agent-console`（`Home.vue` 的 `isActive('/settings')` 前缀匹配，自动保留 `settings-open` 布局）；
- 设置页：`AgentConsolePanel.vue` 提供引擎状态与「打开控制台」入口；
- 页面两栏：左侧「模型 / 搜索与工具 / 高级」，右侧对应面板；浅深主题、窄屏横向 tab；配色/字体统一使用 Engram 主题变量。

## 验证

- Docker 离线 `verify-feature.sh`（build + typecheck + test）通过，含 `routes/agentConsole.test.ts`、`assistant/traceLog.test.ts` 与 `assistant/goldenEval.test.ts` 8 场景金标准端到端评测。
