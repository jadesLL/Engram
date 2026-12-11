# 鸿蒙原生端（HarmonyOS NEXT）

Engram 的第四个运行壳：**HarmonyOS NEXT + ArkTS / ArkUI 原生实现**，不使用 WebView，不复制 Web 页面；视觉令牌、信息架构与数据模型仍以 `main/web` + `main/server` 为唯一事实源。

> 状态（2026-12-11）：工程骨架、设计令牌、自适应壳层、本地库、中枢客户端、成员同步首版与核心页面已落地，并完成 v1.5.24 核心能力对齐（AI 首页、Agent 会话整理、任务看板、客户调研、收集箱转换、Canvas 图谱与成员权限内的设置页）；**ArkTS 全量编译通过并产出 HAP**。已在 **OpenHarmony 7.0 x86_64 QEMU 镜像**上完成真实运行验收；HarmonyOS NEXT 真机 / DevEco 模拟器验收仍待官方工具链。

## 1. 目录

```text
main/harmony/
├── AppScope/                    # 应用身份、图标、全局资源
├── entry/
│   ├── src/main/
│   │   ├── ets/
│   │   │   ├── entryability/    # UIAbility 入口、系统返回、首次启动
│   │   │   ├── app/             # AppRoot / 导航栈
│   │   │   ├── components/      # 图标、按钮、输入、Markdown、侧栏、新页面浮层
│   │   │   ├── data/            # LocalStore / HubClient / SyncService / Session / Repo
│   │   │   ├── theme/           # 设计令牌（来自 web/src/styles/claude-code.css）
│   │   │   └── views/           # 首页 / 知识库 / 阅读 / 编辑 / 搜索 / 收集箱 / Agent / 任务 / 调研 / 图谱 / 设置
│   │   ├── resources/           # module.json5、字符串、颜色、页面清单、图标
│   │   └── module.json5
│   ├── build-profile.json5
│   └── hvigorfile.ts
├── scripts/build-openharmony.sh # 本机 OpenHarmony SDK 编译验证（不含签名）
├── build-profile.json5          # default = HarmonyOS；open-verify = OpenHarmony CLI 验证
└── oh-package.json5
```

## 2. 运行形态

| 形态 | 数据 | 适用 | 说明 |
| --- | --- | --- | --- |
| `local` | 本机 `filesDir/engram/brain` + `wiki.db` | 离线个人使用 | Markdown/附件是事实源，SQLite 只做索引 |
| `hub` | 中枢 REST（owner 登录 Cookie） | 连接桌面端 / Docker 中枢 | 页面、搜索、收集箱、Agent 直连中枢 |
| `member` | 本机库 + 中枢成员令牌同步 | 随身成员端 | 全量清单对账 + 页面/删除/改名上行；会话/看板/调研走中枢 |

`Session` 负责形态切换与偏好持久化；`Repo` 是视图唯一的数据门面，视图不直接判断运行形态。

## 3. 设计令牌

- 唯一来源：`main/web/src/styles/claude-code.css`（暖纸底、墨色文字、陶土点缀、松针绿成功色；浅/深两套）。
- 鸿蒙映射：`entry/src/main/ets/theme/Tokens.ets`（`T` / `FS` / `R` / `S` / `BP`）。
- 图标：`components/AppIcon.ets` 用 24×24 Path 命令重绘，来源 `web/src/components/Icon.vue`；新增图标先补 Web 再同步。
- 断点：600 / 840，与 Web `windowSizeClass` 一致；compact 底栏、medium 左轨、expanded 左轨 + 目录侧栏 + 正文。

## 4. 构建与验收

### 4.1 DevEco Studio（正式路径）

1. 用 DevEco Studio 打开 `main/harmony/`。
2. SDK 选 HarmonyOS `5.0.0(12)` 或更高；`build-profile.json5` 的 `default` 产品使用 `runtimeOS: HarmonyOS`。
3. 配置自动签名（File → Project Structure → Signing Configs），选择模拟器或真机运行 `entry`。
4. 首次启动进入连接页：可「仅本机使用」，或填中枢地址 + 密码 / 成员令牌。

> `open-verify` 产品只用于本机 CLI 编译检查，正式构建请用 `default`。

### 4.2 命令行编译验证（无 DevEco 时）

需要：

- OpenHarmony 5.0（API 12）SDK，目录形如 `sdk/12/{ets,js,native,previewer,toolchains}`；
- hvigor 5.19.x（`@ohos/hvigor` + `@ohos/hvigor-ohos-plugin`）；
- JDK 17/21（HAP 打包需要 `java`）。

```bash
cd main/harmony
OHOS_BASE_SDK_HOME=/path/to/sdk \
JAVA_HOME=/path/to/jdk \
HVIGOR_BIN=/path/to/@ohos/hvigor/bin/hvigor.js \
bash scripts/build-openharmony.sh
```

脚本产物：`entry/build/open-verify/outputs/default/entry-default-unsigned.hap`。该包未签名，只用于编译门禁，不能直接安装。

### 4.3 静态契约

- `build-profile.json5` 的 `default` 产品必须保持 `runtimeOS: HarmonyOS`；`open-verify` 仅用于开源 SDK 验证。
- `module.json5` 的 `deviceTypes` 暂为 `default`（同时被 HarmonyOS / OpenHarmony SDK 接受）；用 DevEco 时可改回 `phone/tablet/2in1`。
- 资源与页面清单：`entry/src/main/resources/base/profile/main_pages.json`。

## 5. 运行验收记录（2026-12-11）

验收环境：OpenHarmony 7.0（x86_64）phone QEMU 镜像 + OpenHarmony 5.0 API 12 SDK 编译的 HAP，用 OpenHarmony 调试证书签名后 `hdc install`。屏幕 400×800 / 700×800 / 1100×700 三档，均通过 `uitest screenCap` 截图核对。

已走通的真实路径：

- **本地模式**：连接页 → 仅本机 → 首页统计 → 新建页面（概念）→ 阅读 → 编辑正文并保存 → 搜索命中 → 收集箱「记个想法」落盘 → 本机图片预览 → 三档布局切换 / 浅深色切换 / 系统返回。
- **中枢 owner**：设置 → 绑定中枢 → 输入 `http://10.0.2.2:18090` + 密码 → `/api/auth/setup` 与 `/api/pages/tags` 成功 → 首页读出中枢页面/字数 → 阅读中枢 Markdown 页面 → 中枢收集箱 multipart 上传 → Agent 会话创建与 run 提交（未配置模型时服务端 400，客户端正常提示）。
- **成员端**：中枢签发 `lsync_…` 令牌 → 应用「成员绑定」→ `/api/sync/announce` 校验 → `/api/sync/snapshot` 全量对账 → 页面/收件箱文件下行落盘 → 本地编辑后经 `/api/sync/push` 回推中枢（中枢 Markdown 正文已核对）。

### 5.1 v1.5.24 能力对齐验收（2026-12-11）

在上一轮首版验收基础上，用同一台 QEMU 镜像逐项点开并核对：

- **AI 首页**：提问框、4 条推荐问题、6 个常用工具、上次会话卡与「AI 首页 ⇄ 概览」；在首页输入问题会新建会话并直接提交 run，未配置模型时错误显示在提问框下方、停在首页（不误跳 Agent）；配置模型后由 Agent 页接上运行中的轮次。
- **Agent**：会话置顶 / 归档 / 重命名 / 删除 / 移动到分组 / 新建分组 / 自动归档 30 天策略 / 单会话模型切换（默认与 qwen3.8-omni-flash 均能切换并回显）/ 待答问题卡与多选答复（答复落库为 answered）/ 工具与子代理轨迹折叠区。
- **任务看板**：从中枢同步的看板 JSON 解析出分组、负责人、客户、端组、周期与资料缺口；逾期任务显示红色时间；点圆圈完成逾期任务后卡片移出并显示「已完成 1」；刷新与 3 秒轮询在运行中生效。
- **客户调研**：记录列表按状态筛选；详情显示主体核验结论与 Markdown 报告；发起时先查已有报告并弹出「生成新版本 / 覆盖所选报告」选择；未配置模型时把服务端错误回显在发起面板；清除记录为两步确认。
- **收集箱**：成员令牌拉取中枢列表与计数；系统文件选择器选中 Download 里的测试文件后 multipart 上传成功、列表即时出现；转换 / 重新转换、失败原因、转换中 2 秒轮询、查看转换过程、产物预览、入库、删除入口按状态出现；本地模式隐藏中枢动作。
- **设置**：Agent 状态与控制台状态、默认模型与官方 Key 状态、语音输入状态与专用 ASR 配置表单、视频理解开关（写入后回读）、版本检查（无远端版本号时不显示 null）。
- **图谱**：Canvas 力导向布局、按类型着色、死链虚线、隐藏原始资料、重新布局与点节点打开页面；成员端按本机同步库绘制。
- **布局**：400×800（compact 底栏）、700×800（medium 左轨）、1100×700（expanded 左轨 + 知识库侧栏）三档截图核对；浅/深色主题与系统返回正常。

已知边界：真实模型流式回复、工具调用与提问事件需要中枢配置可用模型 Key 后复验；成员端图谱只画本机同步到的页面；更新页只做检查，不执行镜像更新；语音目前只做配置，不在鸿蒙端录音与转写。

运行时修复（由真实运行暴露）：路由必须读 `@StorageLink navStackJson` 才能驱动正文重建；`@Builder` 不能直接依赖组件内异步 `@State`（统计改 AppStorage + 参数化 builder）；编辑页标题输入需 `layoutWeight` 否则挤掉保存按钮；响应 Cookie 需兼容 `set-cookie` 数组/大小写；`POST /api/assistant/sessions` 返回 `{ session }`；收件箱图片要按可预览类型进文件页；短内容 Scroll 需 Top 对齐；窗口需关闭系统装饰标题栏；锁图标路径用三次贝塞尔替代圆弧。

## 6. 当前能力与路线图

已落地：

- 连接页：中枢登录 / 初始化、成员令牌绑定、仅本机模式。
- 自适应壳层：compact 底栏、medium 左轨、expanded 左轨 + 知识库侧栏；系统返回键退栈。
- 本地库：目录种子、Markdown frontmatter 解析、页面/文件扫描索引、RDB 存储、搜索、收集箱快速记录。
- 中枢客户端：Cookie 登录、页面树/列表/详情/创建/保存/删除、搜索、文件预览、收件箱、Agent 会话与 SSE 流。
- 成员同步首版：全量清单对账、页面/文件下行、页面/删除/改名/附件上行、outbox 重试。
- AI 首页：提问直达 Agent、推荐问题、常用工具、上次会话、概览切换。
- Agent：会话置顶 / 归档 / 分组 / 重命名 / 删除、自动归档策略、单会话模型、Agent 提问答复、工具与子代理轨迹、SSE + 3 秒快照兜底。
- 任务看板：看板 JSON / 正文兜底解析、分组、逾期标记、手动完成、刷新与轮询。
- 客户调研：记录列表 / 详情、发起调研、已有报告选择、草稿入库、停止与清除。
- 收集箱：计数与状态、系统文件选择器上传、转换 / 重新转换、Agent 处理、产物预览、入库、删除到回收站。
- 关系图谱：Canvas 力导向图、类型着色、死链、隐藏原始资料、跳转页面；成员端本机图谱。
- 设置：Agent / 控制台状态、默认模型、语音输入配置、视频理解开关、版本检查。
- 其他核心页面：知识库、阅读、编辑、搜索、首页概览。

后续（按优先级）：

1. **真实模型复验**：给中枢配置可用模型 Key，复验流式回复、工具调用、子代理与提问 SSE；当前只验证到「未配置模型时的错误路径」与问题答复的 HTTP 落库。
2. **运行验收**：DevEco 模拟器 / 鸿蒙 NEXT 真机跑通并截图；修正仅在运行时暴露的问题。
3. **同步数据面补齐**：文件冲突 mtime 策略、preference 合并、会话/看板/调研清单、distilled/evidence、重连游标与 scope-changed。
4. **本地安全**：本机密码 / 生物识别（HarmonyOS 用户认证）、敏感令牌的安全存储。
5. **编辑与阅读**：行内 Markdown 样式、代码高亮、图片资产展示（`/media`）、PDF/Office 预览、编辑器 AI。
6. **系统集成**：分享入口、文件选择器、通知、后台同步、安全区/键盘、轻振、OTA（HAP 更新）。
7. **Agent 工作台增强**：会话批量管理 / 拖拽排序、Agent 控制台写入（模型 / Key / 插件）、真实语音录音转写、更新执行。

## 7. 平台契约注意事项

- 不引入第二套视觉：颜色/字号/圆角先改 Web 令牌，再同步 `Tokens.ets`。
- 不按 UA / 平台字符串猜能力；差异只落在运行形态、能力声明、断点、原生能力与同步协议。
- 新增 Hub 接口时先判断：本地实现 / 成员窄代理 / owner 专属；成员端不应持有模型 Key。
- 新增同步 op/字段时，`SyncService` 与 `LocalStore` 必须同步处理；未知 kind 当前跳过并保留 outbox，不做静默推进。
