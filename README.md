<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="main/docs/brand/engram-lockup-dark.svg" />
    <img src="main/docs/brand/engram-lockup-light.svg" alt="Engram" width="360" />
  </picture>
</p>

<p align="center">
  <strong>把文档、对话和灵感整理成可检索、可追溯的个人知识库</strong><br />
  <sub>本地优先 · Markdown 权威存储 · 支持 Windows、Android 与 Docker 自托管</sub>
</p>

<p align="center">
  <a href="#工作原理">工作原理</a> ·
  <a href="#功能一览">功能一览</a> ·
  <a href="#三端与下载">三端与下载</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#详细文档">详细文档</a> ·
  <a href="./CHANGELOG.md">更新日志</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="main/docs/readme/workspace-preview-dark.svg" />
    <img src="main/docs/readme/workspace-preview-light.svg" alt="Engram 工作区界面一览" width="100%" />
  </picture>
</p>

## 工作原理

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="main/docs/readme/workflow-dark.svg" />
    <img src="main/docs/readme/workflow-light.svg" alt="Engram 从碎片到可追溯知识的工作流" width="100%" />
  </picture>
</p>

- **基础零 Key 可用**：文档存储、全文检索、双链编辑、知识图谱与多端同步完全不依赖模型 API Key。
- **内置 + 外部 Agent 通用**：填入自己的 Key 即可使用内置聊天抽屉，也可通过 `engram` CLI + Skill 接入 Claude Code、Codex、dsh、ZCode、Kimi Code 等外部 Agent，写入统一受原文引文门禁校验。

## 功能一览

| 模块 | 核心能力 |
|---|---|
| AI 首页 | 进来先提问：按最近库状态生成推荐问题；提问框左下角可选本对话使用的模型，输入问题后直接开一条新对话并打开内置 Agent（与左下角 ✨ 同一界面）。桌面端以三栏工作台展开：左栏在「知识库 / 历史对话」间切换（提问后直接停在历史对话，刚开的会话就在第一行），中栏是对话，右栏跟着 Agent 的写入实时显示被改页面的正文并定位到改动段落（可收起）；在文章、设置等页面把停靠的对话点「全屏」也是同一页工作台。从工作台左栏或侧栏打开一篇文档时，Agent 自动收成右侧并排继续可用，不会自己关掉。右上角可随时切回可编辑的卡片概览。 |
| 知识库侧栏 | 概念 / 实体 / 归档 / 原始资料四个分区支持名称、更新时间、创建时间及正倒序独立排序，默认按「创建时间倒序」（最新创建在前）；排序选择持久保存在本机数据库（localStorage 仅作首屏缓存），软件更新、重启或端口回退后仍沿用你的选择。支持满窗分栏扫描与一键折叠。 |
| 历史对话 | 支持置顶、自定义分组与手动拖拽排序：会话可拖进不同分组、调整组内顺序，排序方式可选「最近更新 / 最早创建 / 手动排序」；分组可新建、改名、删除（删除后组内会话退回未分组）。置顶、分组与手动顺序随会话多端同步。 |
| 收集箱与资料 | 接收任意文件、网页原件与 B站/抖音视频/图文链接（支持直接粘贴各平台含标题与提示文字的分享文案，自动识别筛选链接并支持多链接点选）；按体裁自动区分高保真整理与结构化提炼（PDF 双栏还原/去页眉页脚、Word 表格与内嵌图保留、PPT 段落/表格/演讲备注、网页代码块/引用/懒加载图、长文档上下文串联与统稿），每次点提炼（单条/批量/重试/图片让 Agent 处理）都会弹窗选择本次提炼模型（不预设默认项、不预选，候选来自内置 Agent 控制台已配置模型，支持视频的带「可看视频」标记，内容含视频时优先只列支持视频的模型；选中的模型同步成为内置 Agent 当前模型，对话栏立即显示并与实际使用一致）、B站「字幕优先 / 画面优先」策略切换、长视频自动分段理解与纯音频专用 ASR 转写，审阅后入库并支持重转；分类管理文档/对话/灵感。交给内置 Agent 提炼时，对话里以「收集箱提炼」任务卡展示请求、以「提炼结果卡」承接产物：可在对话原位一键入库提炼稿（不是对话沉淀）、先看原文或提炼稿全文，入库后一键打开已入库页面。 |
| 编辑与阅读 | 所见即所得 Markdown、表格工具条、`[[双链]]` 补全、可拖动且只在本编辑区内移动的悬浮语音输入（右键 / 长按可改快捷键、换麦克风与识别引擎）；在正文任意位置让 AI 写：插入点先让出一段空位并显示待写入效果（橙色待写入条），回复像打字一样实时在这块位置落成正文，写完自动排版且一步可撤销；输入过的就地 AI 面板会钉在原位置，可继续追问，切页再回来仍在，只有点「关闭」才结束。支持导出 PDF 与整篇长图。 |
| Agent 与自动化 | 原生进程内知识库 Agent 引擎 + `engram` CLI：零外部子进程、逐字流式输出与即时取消（流式中上翻阅读不被拉回、离开底部即出回底箭头、一键回到底部恢复跟随），支持 OpenAI / Anthropic / DeepSeek / Google Gemini（generateContent 与 Interactions）等协议模型与多模态看图；模型 ID 失焦或获取可用模型时会按 ZCode 远程规则自动匹配上下文窗口、输出上限、输入模态与思考档位，并按协议写入请求参数映射，内置 DeepSeek / 博查 / Tavily / Serper / Exa / SearXNG 联网搜索及免 Key 公共网页检索兜底；支持对话内切换模型与思考强度（聊天抽屉和 AI 首页的模型/思考强度选择全局记住并即时生效：点击后立即更新显示、按序串行落盘、不被下拉刷新回写，刚切换就发送会先等落盘完成；收集箱提炼选定模型也写入这份全局记忆。选过一次后换对话、新建对话、重启软件都保持上次选的模型与档位；从未选过才用控制台默认。下拉只列真实模型与当前模型支持的档位、没有「跟随默认」伪选项，档位统一显示「中文（原始档位名）」如 `低（low）`/`高（high）`/`最高（max）` 并支持自定义档位名，模型名完整显示不截断）、自定义模型提供商按模型配置上下文窗口与最大输出 token（默认上下文 1M、最大输出 128K，输入支持 K / M 单位，大小写均可）、**每个模型可自定义思考强度档位**：档位名可添加、删除、排序，并映射到实际发送给 API 的参数值（如 low / high / max，发送值留空表示不发送；兼容 DSH 的 `reasoningEfforts` 对象与 ZCode 的档位数组）、默认模型只能从当前模型声明的档位中选择并自动回落、知识库读写与引文门禁、会话自动归档与批量整理、定时「梦境思考」整理纠错与自动客户调研。内置 Agent 控制台支持为每个模型提供商（DeepSeek 官方与自定义提供商）单独勾选是否多端同步（默认同步；取消后该提供商及其模型、API Key 只留在当前设备并从其它同步设备移除，重新勾选即可恢复），各设备的默认模型始终独立、不随同步互相覆盖。 |
| 图谱与看板 | 业务/全库/本页知识图谱（支持文字淡出、搜索高亮定位、1–3 跳局部图谱与连线箭头），一键生成周/月任务看板（支持逾期完成与多端共享）。 |
| 全文检索 | 本地 FTS5 中文 bigram 分词 + 编辑距离错字兜底，优先由已配置的 AI 模型实时扩展查询同义词（带缓存与超时保护），未配模型或离线时自动回退只读内置词表兜底。 |
| 外设与数据源 | 接入讯飞办公本读写笔记与日程，授权同步飞书多维表格整表为 Markdown。 |
| 本地优先与同步 | 正文留在本地 `brain/`，多端自动择优直连（局域网 → IPv6 → IPv4）并支持整库备份恢复。 |
| 版本与更新 | 服务器 / Docker 与桌面端共用更新状态：更新时全站显示进度遮罩与阶段进度条（拉取镜像、创建容器、切换重启），期间暂停访问其他页面；桌面端最小化/还原/关闭仍可用——顶部标题栏保留在遮罩上方，卡片内也有「最小化窗口」按钮，可以把窗口最小化去做别的事（最小化后更新在后台继续，恢复窗口即刷新进度，完成后自动弹出结果）。完成后明确提示成功后的版本变化，或失败原因与自动回滚。网页上触发的更新，绑定的桌面端也会同步显示进度与结果。设置页显示最新版本与当前运行版本（版本号 + 发布日期，只保留最新/当前，不列历史版本），当前不是最新时可直接安装升级；同时记录上次更新成功时间与上次失败原因。中枢更新完成、事件流重连或点「检查更新」都会立即刷新中枢身份信息，更新完成后「中枢落后 / 版本不一致」提示自动消除、不留旧提交号残影。 |

## 三端与下载

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="main/docs/readme/platforms-dark.svg" />
    <img src="main/docs/readme/platforms-light.svg" alt="Engram Windows、Docker 与 Android 三端架构" width="100%" />
  </picture>
</p>

| 平台 | 推荐获取方式 | 说明 |
|---|---|---|
| Windows 安装包 | [Releases](https://github.com/jadesLL/Engram/releases) 下载 `Engram Setup <版本>.exe` | 安装到用户目录，应用内自动更新免 UAC |
| Windows 源码版 | 下载 [源码版安装器](https://github.com/jadesLL/Engram/releases/download/installer-latest/Engram-source-setup.exe) | 内置源码与运行环境，免构建安装并可应用内增量更新 |
| Android 客户端 | [Releases](https://github.com/jadesLL/Engram/releases) 下载 APK | 离线可用，扫码/链接配对同步中枢，详见 [Android 指南](./main/docs/ANDROID.md) |
| Docker / NAS | 下方命令从源码启动 | 单容器自托管，Compose / NAS 细则见 [构建与部署](./main/docs/BUILDING.md) |

> 鸿蒙端（HarmonyOS NEXT，开发中）：源码在 [`main/harmony`](./main/harmony/README.md)，采用原生 ArkTS 壳 + ArkWeb 内容层，内容页直接加载与桌面/安卓同源的 web 构建并复用同一套设计令牌与数据模型；启动固定进入整页网页版，旧原生界面已删除。已对齐 v1.5.25 的 AI 首页、Agent（会话整理、知识库文件引用、停止/重试/沉淀、批量管理、拖拽排序、后台提问通知）、任务看板、客户调研（规则模板与核验证据）、收集箱（文件/网页/视频链接、全部转换、滑动整理）、编辑页（工具条、标签与类型、自动保存、就地 AI 流式写入、三方合并）、阅读（排版、大纲、图片资产）、21 类首页看板模块、Agent 控制台写入、回收站 / 同步日志 / 备份恢复、应用锁、扫码与邀请链接绑定、系统分享全类型收件（Share Kit `ShareExtensionAbility` 轻量化收件页：支持文本/多平台分享文案链接自动抓取与多链接点选、图片/PDF/音视频及多文件流落袋与离线自动同步）、Canvas 图谱与设置能力，并对启动/回前台做了增量索引与游标同步优化，成员同步退到后台后也会继续最多 10 分钟；构建方式、能力边界与路线图见 [鸿蒙端文档](./main/docs/HARMONY.md)。尚未并入发版三件套。

> Gitea 下载需已授权账号；正式版与源码版安装器也会同步发布到 GitHub 公开仓库 Release，详见 [CI 与公开镜像](./main/docs/GITEA-CI.md)。

## 快速开始

### Docker 一键启动

```bash
git clone https://github.com/jadesLL/Engram.git
cd Engram/main
docker compose up -d --build
```

启动后访问 `http://<主机IP>:18080`（首次登录设置密码，或通过 `DEFAULT_PASSWORD` 指定），数据持久保存在 `main/data/`（正文在 `brain/`，索引在 `wiki.db`）。

### 三步上手

1. **导入资料**：将文档拖入「原始资料」或「收集箱」，或用左下角 `+` 随时记一条灵感。
2. **连接 Agent（可选）**：打开左侧 ✨ 聊天抽屉填入模型 Key，或在「设置 → Agent 与自动化 → 外部接入」一键接入外部客户端。
3. **多端协同（可选）**：在「设置 → 多端同步」生成邀请二维码，手机或另一台电脑扫码即可加入同步群组。

## 详细文档

| 想了解什么 | 文档 |
|---|---|
| 功能细节、操作方式、数据目录与首页卡片 | [使用指南](./main/docs/USER-GUIDE.md) |
| 安装、构建、Docker / NAS 部署 | [构建与部署](./main/docs/BUILDING.md) · [Windows 桌面端](./main/desktop/README.md) · [Android](./main/docs/ANDROID.md) |
| Agent 接入、CLI 命令与写入规范 | [Agent 操作指南](./main/docs/AI-CONTENT-OPERATIONS.md) · [客户调研指南](./main/docs/CUSTOMER-RESEARCH.md) |
| 多端直连、DDNS 与 IPv6 网络配置 | [网络与直连](./main/docs/IPV6.md) |
| 参与开发、三端规范与发版 | [开发约定](./main/AGENTS.md) · [Worktree 流程](./main/WORKTREES.md) · [三端并行开发](./main/docs/PLATFORM-PARALLEL-DEV.md) · [CI 与发布](./main/docs/GITEA-CI.md) |
| 版本变化 | [更新日志](./CHANGELOG.md) |
