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

现在改成「Engram 按 DSH 的版式重画一份配置界面」，只复刻影响聊天 Agent 行为的部分：
模型（提供商 / 密钥 / 模型目录）、插件（内置插件配置 + 实验性插件开关 + 插件清单）、Agent 预设、高级（Session Log、诊断）。
DSH 仍是唯一配置真源：控制台里改的模型/插件，聊天抽屉下一轮对话直接生效，不存在两套配置。

## 首启默认值（2026-11）

- **只填一个 Key**：没配模型时，聊天抽屉输入区上方直接显示「填入 API Key 就能开始用」——填 DeepSeek 官方 Key 保存即可开聊。保存复用 `PUT /api/agent-console/models/official`（手机端已窄代理，零原生改动），Key 写进 dsh 凭据文件，因此控制台里显示的「密钥已配置」与首启是同一份状态。
- **不打扰**：点卡片右上角「稍后」会在本机 `localStorage` 记一笔 `agentSetupDismissed`，之后不再弹；设置页齿轮入口始终在。
- **默认模型**：沿用 dsh bundle 默认（`deepseek-official` / `deepseek-flash`，模型目录内声明文本 + 图片），不需要用户先选模型。
- **默认预设**：用户没在控制台选过、DSH 也没标 `isDefault` 时，按「标准模式」展示（`assistant/agentPresets.ts` 的 `pickDefaultPresetId`）。聊天运行时（SDK）不挂 web preset，preset 只影响控制台 / 网页工作台的新任务。
- **状态口径**：`GET /api/assistant/status` 新增 `modelConfigured`（旧配置 Key / `DEEPSEEK_API_KEY` / dsh 凭据文件任一命中即为 true），前端只在它为 `false` 时显示首启卡。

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

- 传输层：`main/server/src/assistant/agentConsoleRpc.ts`（token→cookie 兑换、Host/Origin 围栏、401 重兑换一次、错误归一化、revision 冲突映射 409）；
- 业务层：`main/server/src/routes/agentConsole.ts`（owner / Agent 令牌 / 同步成员令牌；归一化 DSH 的 settings / credentials / llm / pluginManager / agentPresets 返回）；
- 前端：`main/web/src/views/AgentConsoleView.vue` + `components/agentConsole/*` + `lib/agentConsoleApi.ts`；设置页入口卡在 `components/settings/AgentConsolePanel.vue`（不再有 iframe）；
- 原来同源反向代理 `/agent-console/*`（含 WebSocket）与 iframe 路径仍保留在服务端，供诊断/兜底和兼容，但默认界面不再使用。

## 接口（owner / Agent 令牌 / 同步成员令牌）

> v1.5.1 起：Android 绑定中枢后，手机本机服务用同步成员令牌窄代理 18 条 `/api/agent-console/*`（以及视频配置 / 梦境 / 指南），手机只做配置界面，dsh 进程与 Key 都在中枢。`/agent-console/*` 同源反代仍是 owner-only（新界面不再使用）。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/agent-console/status` | 控制台状态；默认确保 dsh web 已启动 |
| POST | `/api/agent-console/restart` / `stop` | 重启 / 停止后台 dsh 控制台 |
| GET | `/api/agent-console/models` | 归一化模型视图：默认模型、DeepSeek 官方卡、自定义提供商、可添加的声明式提供商、协议列表 |
| PUT | `/api/agent-console/models/default` | 保存默认模型（provider/model/reasoningEffort，reasoningEffort 为当前模型声明的档位名，默认 medium，带 expectedRevision） |
| PUT | `/api/agent-console/models/official` | 保存 DeepSeek 官方 Key / API 地址 / 模型目录 / 最大输出 token |
| PUT/DELETE | `/api/agent-console/models/providers/:id` | 新增/编辑/删除第三方或自定义提供商（含密钥与按模型 `contextWindow` / `maxTokens` / `reasoningEfforts` / `input`） |
| POST | `/api/agent-console/models/discover` | 拉取可用模型（网关返回 `context_length` / `context_window` / `max_tokens` 等元数据时一并预填） |
| GET | `/api/agent-console/plugins` | 插件卡（子智能体/网页搜索/Agent 循环/终端）+ 实验性插件 + 插件清单 |
| PATCH | `/api/agent-console/plugins/config/:cardKey` | 保存某个内置插件配置卡（web-search 的开关与动态字段在服务端归一化） |
| PATCH | `/api/agent-console/plugins/toggle` | 实验性插件/插件包开关（setBundleEnabled / setPluginEnabled） |
| GET | `/api/agent-console/presets` | Agent 预设列表 + 当前默认 |
| PUT | `/api/agent-console/presets/default` | 设为默认（settings.update `agent-preset-registry`.selectedDefault） |
| GET | `/api/agent-console/presets/:id` | 读一个预设的 YAML 组合（agentPresets/read） |
| GET | `/api/agent-console/advanced` | Session Log 开关 + 诊断信息 |
| PUT | `/api/agent-console/advanced/session-log` | 保存 Session Log 上传开关 |
| GET | `/api/agent-console/settings/:ns` | 兜底：按 namespace 读原始设置视图（schema+value+revision） |

所有写接口都带 `expectedRevision`（读视图里返回），DSH 报修改冲突时 BFF 映射为 409，页面刷新后重试。

**模型的窗口与输出预算**：上下文窗口与最大输出 token 均可按模型单独设置，留空（或填 0）则分别沿用「搜索与工具 → 推理循环与上下文治理」里的「默认上下文窗口」（默认 1M，即 1000000 token）和「默认最大输出 Token」（默认 128K，即 128000 token）；官方 DeepSeek 默认模型目录的上下文窗口同样为 1M。所有 Token 输入框支持纯数字或带 K / M 单位（大小写均可，如 128k、1M、1.5M），保存时换算为整数 token，非法输入会给出提示而不是静默回退默认值；默认上下文窗口的有效范围为 16000–2000000，其余 Token 上限为 10M。窗口、输出上限与每模型思考强度档位映射都在 SQLite 真源（`native_agent_models`）、控制台读写接口、前端归一化与 `agent_model_config` 同步/YAML 解析中全程保留；聊天流式请求在 OpenAI Chat、OpenAI Responses、Anthropic Messages 三种协议下分别用它们作为窗口预算与 `max_tokens` / `max_output_tokens` 默认值。

**思考强度**：每个官方 / 自定义模型都可以在模型行里添加、删除、上移 / 下移思考强度档位。每行由「档位名 → 发送值」组成：档位名是该模型对外的逻辑名称（可自定义，如 `minimal` / `low` / `high` / `xhigh` / `max` / 中文名称），发送值是选中该档位后实际发给模型 API 的参数值（例如档位名 `超高` → 发送值 `max`）；发送值留空表示该档位不发送思考参数，档位列表为空表示该模型不支持思考强度。档位按从低到高排列并保留用户声明顺序；档位名仅支持中文、字母、数字、点、下划线与短横线，最长 40 字，发送值最长 200 字。配置字段 `reasoningEfforts` 形状与 DSH 一致（有序对象 `{ 档位名: 发送值 }`），兼容 ZCode 风格的档位数组和 DSH `false` 空集写法；旧配置未声明该字段时默认 `low / medium / high`，显式空对象 / `false` 表示不发送思考强度。

内置 Agent 控制台「默认模型 → 思考强度」只列出当前默认模型声明的档位名（按声明顺序，标准名称带中文说明，自定义名称原样显示），默认 `medium`；保存默认模型时把档位名写入 `default.reasoningEffort`（默认模型本身仍不随同步下发）。切换模型、保存默认模型与解析任一模型端点时都会从当前模型的档位里回落到受支持档位：目标档位存在就用它；期望档与模型档位都是已知名称时取不超过目标的最高档（都更高则取最低档）；否则取模型声明的第一档。模型端点同时携带选中的档位名 `reasoningEffort` 与该档位映射出的真实发送值 `reasoningEffortValue`，模型不支持任何档位时不携带这两项。流式客户端用真实发送值构造协议字段：OpenAI Chat 写入 `reasoning_effort`，OpenAI Responses 写入 `reasoning.effort`；Anthropic Messages 把发送值换算成 extended thinking 预算（数字按 token 预算，`minimal` / `low` → 2048、`medium` → 4096、`high` / `xhigh` / `max` → 8192），发送值留空或为 `off` / `none` / `disabled` 时发送 `thinking: { type: 'disabled' }`，未知字符串则不发送思考字段。兼容网关不支持对应字段或思考参数时会自动降级重发。

**Agent 对话内的会话级思考强度**：`GET /api/assistant/models` 返回每个模型声明的档位名 `options[].reasoningEfforts`（按模型声明顺序，空数组表示不发送强度）、控制台默认强度 `defaultReasoningEffort`，以及按默认模型档位回落后的 `default.reasoningEffort`。聊天抽屉与 AI 首页输入区提供「思考」下拉，只列当前模型声明的档位（标准三档显示低 / 中 / 高，自定义档位名原样显示）；模型不支持任何档位时整个下拉隐藏。选择随本机会话行 `assistant_sessions.model_route` 保存（`{ provider, model, reasoningEffort? }`，不参与多端同步），下一次发起的轮次生效，正在运行的一轮保留启动时的强度；模型解析优先使用会话路由里的 `reasoningEffort`，缺省沿用控制台默认强度并同样按模型声明的档位回落。`PATCH /api/assistant/sessions/:id` 的 `model` 支持 `reasoningEffort`（任意合法档位名：仅支持中文、字母、数字、点、下划线与短横线，非法值返回 400）；服务端落库前会按模型档位校验并回落，模型明确不支持任何档位时剔除该字段，避免切换到不支持强度的模型后残留旧档位。旧客户端只传 `{ provider, model }` 时整体替换路由（等同清除旧强度），传 `model: null` 则清空会话覆盖、跟随控制台默认模型与默认强度。在「跟随默认模型」状态下调整强度时，会落成「当前默认模型 + 所选强度」的显式会话路由。

## 手机端（Android）：经中枢窄代理远程配置（v1.5.1）

- **能力位**：`GET /api/runtime/capabilities` 的 `features.agentConsole` / `features.videoConfig` 在桌面与 Docker 恒为 true；Android 本机服务在「已绑定中枢」时为 true，未绑定为 false（设置页「Agent 与自动化」整域隐藏，直接访问 `/settings/agent-console` 显示「请先在 多端同步 绑定中枢」）。`agentAdmin` 在手机上仍为 false：外部接入 / Agent 令牌不出现。
- **路由**：`EngramLocalServer.kt` 新增 18 条 `/api/agent-console/*` 窄代理 + `GET/PUT /api/settings/video-config` + 4 条 `/api/assistant/dream*` + `GET /api/guide`；均先过本机登录态，再以同步成员令牌转发中枢（`proxyAgent` / `proxyHub`）。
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

### 对话内切换模型（2026-11-29）

聊天输入框左下角有「本对话模型」下拉：选项来自 `GET /api/assistant/models`（官方目录 + 自定义
提供商 + 当前有效默认模型，纯读 profile patch 与 dump-config，不启动控制台进程）。选择写入会话行
`assistant_sessions.model_route`（`PATCH /api/assistant/sessions/:id` 的 `model` 字段；`null` = 跟随
默认模型），聊天运行时下一轮 `acquireRuntime` 时按它覆盖默认模型——模型变了就回收旧进程、用新会话 id
重开，历史仍由 Engram 侧拼接。会话级这一列**不参与会话同步**，各端各用各的；手机经窄代理读写中枢会话。

## 模型配置多端同步（2026-11）

> 起因：用户报「视频理解模型的 API Key 多端同步没有生效」——视频理解复用控制台的 dsh 模型配置，而这份配置原先按设计不进同步（旧版 `USER-GUIDE` 的「同步范围之外」一节）。
> 用户确认后，把「内置 Agent 控制台 → 模型」里的提供商 / 官方 DeepSeek 配置 / 相关 API Key 纳入多端同步的**设置**分类，视频理解随之在每端可用。完整契约见 [`AGENT-MODEL-SYNC.md`](./AGENT-MODEL-SYNC.md)。
> **2026-11-29 起**：默认模型（`agent-default-model`）与对话模型不再同步——各端自己选默认模型，对话里切换的模型只存本机会话行。
> **2026-12-31 起**：每个模型提供商（官方 DeepSeek 与每个自定义提供商）可单独勾选「同步」（默认勾选）；取消同步后该提供商及其全部模型 / Key 只留本机并从其它同步设备移除，重新勾选恢复。

- **同步什么**：自定义提供商（`config.providers.*`：displayName / api / baseURL / apiKeyEnv / models[含 id / name / contextWindow / maxTokens / input]）、官方 DeepSeek 配置（apiKeyEnv / baseURL / maxTokens / models），以及**只被这些已勾选同步的提供商引用到的** Key。**同步粒度为整个模型提供商**：未勾选「同步」的提供商（官方或自定义）及其全部模型 / Key 只留在当前设备，不上传；重新勾选后整体恢复同步。**默认模型不同步**（每端按自己的控制台选择跑，取消某提供商同步也不会改写本机默认模型）；插件 / Agent 预设 / 权限模式 / dsh 的其它凭据仍各端自配。
- **走哪条管道**：偏好项 `agent_model_config`（JSON 字符串，`version: 1`），归属「设置」分类——设置 → 多端同步 → 同步内容 里关掉「设置」就不再收发；分类开关按设备保存。`video_config` 的开关同样登记进偏好项，两端开着视频理解才一致。
- **合并口径：并集 + 提供商墓碑 + 本机不同步提供商保护**。本机独有内容保留；同 provider id / 同 Key 引用远端胜；`official` 远端有值才覆盖；`default` 恒为空（不同步，旧载荷里的 default 也会被丢弃）。**删除提供商与取消提供商同步都跨端生效**：在模型面板删除提供商、或取消某提供商（含官方 DeepSeek，墓碑 key 为 `deepseek-official`）的「同步」时，BFF 写 `removedProviders[id]` 墓碑并立即镜像；其它端收到后把该提供商连同它专用的 Key 一起移除（官方配置及其不再引用的 Key 同样移除）。**本机标为 `sync: false` 的提供商不会被远端墓碑删除**（只保留在自己设备并从同步载荷省略）；远端仍列出该提供商或本机重新勾选「同步」后对应墓碑作废并恢复同步。应用远端后只把同步投影（不含本机不同步提供商与对应 Key）写回偏好，并用 digest（`agent_model_sync_digest`）抑制回声——只有「合并结果与远端不同」时才回推一次，收敛即停。取消同步也不改写本机默认模型。注意：群组里未升级的一端仍会按并集把它还持有的提供商推回来，删除语义要各端都更新后才完整。
- **写入本机的方式**：模型配置保存在原生 SQLite 的 `native_agent_models`（旧 `$DSH_HOME` 文件在首次读取时一次性迁移，兼容路径保留文件级读写单测）。同步回调直接写本机配置，不启动子进程、**不碰本机 `default`**；本机提供商的 `sync: false` 标记随配置保留。写失败不打断同步轮：payload 暂存设置 `agent_model_sync_pending`，下次启动 / 读取 / 保存时重试。
- **视频侧回退**：视频解析先读本机 dsh 配置，缺 Key（或本机根本没有 dashscope 提供商）时用同步设置里的 `providers.dashscope` + 对应 Key 补上——对端只同步到了配置、dsh 还没重读时视频理解也能直接用。面板按 `status.keySource` 显示「本机控制台已配置 / 来自多端同步（本机未配置）/ 未配置」，只显示来源、不显示 Key。
- **手机端**：不参与、也不落模型 Key——Kotlin 侧不加这些 preference key，未知 key 按现有逻辑跳过；手机上看到的是中枢那份配置与状态（窄代理），视频提炼与聊天都在中枢执行。
- **安全**：任何接口都不回显 Key（沿用 `hasKey` / `keySource`）；同步日志只记偏好项的中文名「内置 Agent 模型配置」、不记值。同步数据里含 Key 明文，只发给同步群组内的设备——群组设备本身互信（能改对方模型指向），与既有同步模型一致。

## DSH 侧用到的 Remote endpoint

- 设置：`settings/describe|update|mutate|replace`
- 凭据：`credentials/describe|set|unset`（密钥只写不读，返回只有 configured/writable）
- 模型：`llm/listProviders|listConfigurableProviders|discoverModels`、`session/modelCatalog`
- 插件：`pluginManager/listBundles|listPlugins|setBundleEnabled|setPluginEnabled`、`pluginInventory/list`
- 预设：`agentPresets/list|read|select`
- 关键命名空间：`agent-default-model`、`llm-deepseek`、`llm-pi-ai`、`agent-preset-registry`、`subagent`、`agent-loop`、`web`/`web-search-deepseek`/`web-deepseek-api`、`pwsh-sandbox`（Linux 为 `bash-sandbox`）、`session-log-deepseek`

## 运行前提：桌面端必须用「真实 Node」拉 dsh（未变）

桌面端的内嵌 server 跑在 Electron 的纯 Node 模式里（`ELECTRON_RUN_AS_NODE=1`，`process.execPath` 是 Engram.exe）。
dsh 的 `node-addon-require-builtin` 只认 Electron 43/44/44.7/45 的 V8 指纹，Electron 36 直接被拒绝：

```text
dsh: host preparation failed: node-addon-require-builtin unsupported:
Unsupported/no-context (unsupported Electron runtime fingerprint: ...)
```

于是控制台进程「提前退出（code 1）」，聊天运行时同理（Docker 里 server 本身是真实 Node，不受影响）。
修复保持在 `server/src/assistant/agentNode.ts`：安装包带 `resources/node/node.exe`，源码模式用系统/便携 Node；
真实 Node 读不了 asar，所以 `desktop/package.json` 的 `asarUnpack` 含 `server/**`，dsh 入口在
`app.asar.unpacked/server/node_modules/@deepseek-ai/dsh/lib/bin.js`（`bundledDshExecutable()` 负责映射）。
原生控制台只改「浏览器这一侧的 UI」，这条运行时约束不变。

## 前端落位

- 路由：`/settings/agent-console`（`Home.vue` 的 `isActive('/settings')` 前缀匹配，自动保留 `settings-open` 布局）；
- 设置页：`AgentConsolePanel.vue` 只留状态条 + 「打开控制台」+ 刷新/重启/停止（桌面端不显示「在新标签打开」，因为 Electron 会把 window.open 交给系统浏览器）；
- 页面两栏：左侧「模型 / 插件 / Agent 预设 / 高级」，右侧对应面板；浅深主题、窄屏横向 tab；
- 文案照 DSH 简体中文（插件卡名称、提示语等），配色/字体用 Engram 主题变量。

## 验证

- Docker verify（build+typecheck+test）通过；隔离预览里打开 设置 → Agent 与自动化 →「内置 Agent 控制台」：
  状态「运行中」、四个分组可切换、模型页能读到 DeepSeek 提供商与模型目录、插件页 4 张配置卡和实验性开关可读写、
  预设页能切默认；控制台进程重启后页面能自动恢复（BFF 会重新兑换 cookie）。
- 桌面端另有一条必须单独走的验收（真实 Node 拉 dsh）：用隔离的 `ENGRAM_USER_DATA` / `ENGRAM_LOCAL_PORT`
  启动真实 Electron 窗口，打开原生控制台，状态栏「运行中」且能保存模型；server 日志有
  `[agent] dsh 运行时 Node：…resources\\node\\node.exe` 与 `dsh web: …` 启动行。
