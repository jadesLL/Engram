# 鸿蒙端（HarmonyOS NEXT：原生壳 + ArkWeb 内容层）

Engram 的第四个运行壳，采用**原生壳 + ArkWeb 内容层**的混合形态（与微信等大厂鸿蒙版同一思路）：

- **原生 ArkTS / ArkUI**：窗口与系统栏、连接页、应用锁、分享收件、通知、系统文件选择器、语音权限、导出等壳层与系统集成能力。
- **ArkWeb**：首页、知识库、阅读、编辑、收集箱、Agent、设置、任务看板、客户调研、知识图谱、搜索、Agent 控制台等全部已配置内容页，直接加载 `main/web` 的同一份构建，不再做第二套 UI。

视觉令牌、信息架构与数据模型仍以 `main/web` + `main/server` 为唯一事实源。

> 状态（2026-12-17）：**启动固定整页 ArkWeb 应用**（原生只保留连接页、应用锁与系统集成）。自定义 scheme `engram://app/` + `WebSchemeHandler` 让静态资源与 `/api/*` 全部走 ArkTS 数据层（`Repo` / `LocalStore` / `HubClient`），内容页复用同一份 web 构建。旧原生壳 `ShellView`、旧原生内容页与「网页内容层」开关已删除：覆盖升级保留的 `arkWebContent=false` 旧偏好不会再影响启动。真实分享收件、通知与滚动性能仍按 `HARMONY-SYNC-LEDGER.md` 在真机复验。

> 状态（2026-12-12）：原生壳与核心页面已落地，完成 v1.5.24 / v1.5.25 能力对齐（AI 首页、Agent 会话整理、任务看板、客户调研、收集箱、Canvas 图谱、设置页、语音、并排 Agent）。构建基线为 **HarmonyOS 7 / API 26.0.1 + DevEco Studio 26.0.1**，真机分发走 **AGC 内部测试**。滞后清单见 [`HARMONY-SYNC-LEDGER.md`](./HARMONY-SYNC-LEDGER.md)。开发规则见 [`HARMONY-DEV-RULES.md`](./HARMONY-DEV-RULES.md)。

## 0. ArkWeb 内容层

| 事项 | 说明 |
| --- | --- |
| 页面地址 | `engram://app/index.html#/page/<id>` 等；自定义 scheme 下 history 路由会抛 DOMException，鸿蒙侧构建必须 `VITE_ROUTER_HASH=1`（hash 路由），服务端 / 安卓 / 桌面保持 history 路由 |
| 静态资源 | `entry/src/main/resources/rawfile/web/`（构建产物，不入库），由 `scripts/prepare-web-assets.sh` 生成 |
| `/api/*` | `data/WebAppScheme.ets` 用 `WebSchemeHandler` 拦截，直接调用 `Repo` / `LocalStore` / `HubClient` 并序列化为 JSON；POST/PUT 请求体经 `getHttpBodyStream` 异步读取 |
| 原生桥 | `javaScriptProxy` 已接入：`EngramSystemBars`（`insets`/`setDark`，系统栏与挖孔安全区注入 `--inset-*`，见 `SystemBarsBridge.ets` + web `lib/systemInsets.ts`）、`__engramBackup`（整库备份/恢复）、`__engramScan`（系统 ScanKit 扫码）；导出通过 `EngramPageExport`，返回/邀请/分享经 `runJavaScript` 投递 |
| 调试 | 仅 debug 包打开 `setWebDebuggingAccess`，宿主机 `hdc fport tcp:9222 localabstract:webview_devtools_remote_<pid>` 后可用 CDP 驱动与断言 |
| 性能基线（Mate X8 模拟器，软件渲染） | 10KB 文档渲染 ~0.4s、67KB ~3.6s；空闲 rAF ~17ms；滚动 ~18–21fps（模拟器无 GPU，需真机复验；必要时加 `content-visibility` / `contain` 优化） |

## 1. 目录

```text
main/harmony/
├── AppScope/                    # 应用身份、图标、全局资源
├── entry/
│   ├── src/main/
│   │   ├── ets/
│   │   │   ├── entryability/    # UIAbility 入口、系统返回、首次启动
│   │   │   ├── app/             # AppRoot / 导航栈
│   │   │   ├── components/      # 图标、按钮、输入等基础组件
│   │   │   ├── data/            # LocalStore / HubClient / SyncService / Session / Repo / WebAppScheme
│   │   │   ├── theme/           # 设计令牌（来自 web/src/styles/claude-code.css）
│   │   │   └── views/           # ConnectView（连接页）/ WebAppView（整页 ArkWeb 内容宿主）；旧原生页面已删除
│   │   ├── resources/           # module.json5、字符串、颜色、页面清单、图标；rawfile/web/ 放 ArkWeb 用的 web 产物（不入库）
│   │   └── module.json5
│   ├── build-profile.json5
│   └── hvigorfile.ts
├── scripts/prepare-web-assets.sh # 构建 hash 路由的 web 产物并复制进 rawfile/web
├── scripts/build-harmony.sh     # 用 DevEco 自带 SDK/hvigor/JBR 编译 HarmonyOS 7 HAP（未签名）
├── scripts/build-harmony-release.sh  # release 签名：HAP + AGC 可上传的 .app
├── scripts/install-harmony-wireless.sh # 无线调试/USB 覆盖安装 Debug HAP（hdc install -r，保留全部已同步文件）
├── build-profile.json5          # default = HarmonyOS 7 / API 26.0.1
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

### 4.1 DevEco Studio（正式路径，HarmonyOS 7）

1. 安装 **DevEco Studio 26.0.1**（自带 HarmonyOS 26.0.1 / API 26 SDK 与 hvigor 6.26）。
2. 用 DevEco 打开 `main/harmony/`（不是 `main/`，也不是 `entry/`）。
3. `File → Project Structure → Signing Configs`：登录华为账号 → **Automatically generate signature** → 选择已连接真机。华为真机必须用华为调试证书/Profile，OpenHarmony 测试证书签的包装不上。
4. **无线调试连接真机**：手机与电脑连同一 Wi-Fi，手机「设置 → 系统和更新 → 开发者选项」打开 **无线调试** 并记下 `IP:端口`，在 DevEco Studio 菜单 `Tools → IP Connection` 连接（或命令行 `hdc tconn <IP:端口>`）。
5. 构建产品选 **default**，模块选 **entry**；确认 `Run → Edit Configurations... → entry` 已勾选 **Keep Application Data**（DevEco Studio 26.0.1 默认已勾选，覆盖安装时不会卸载旧包，本机 `filesDir/engram/brain`、`engram.db` 与 `Prefs` 增量游标 `syncCursor` 全部保留，不会重新全量同步）。直接 **Run** 即可编译、签名并无线安装。
6. 首次启动进入连接页：可「仅本机使用」，或填中枢地址 + 密码 / 成员令牌。

> 说明：AGC 内部测试包用的是 **Release 签名**，与本地调试用的 **Debug 签名**证书不同。若手机上先前装过 AGC 内部测试版，第一次切到本地 Debug 版时需要手动卸载旧包一次（`local` 模式先做整库备份）；此后保持同一套 Debug 签名覆盖安装都会保留全部已同步文件。命令行无线安装也可直接跑：
> ```bash
> cd main/harmony
> bash scripts/install-harmony-wireless.sh <手机IP>:<端口>
> ```

### 4.2 命令行编译验证

用 DevEco 自带的 Node / hvigor / JBR / SDK，不依赖本机 OpenHarmony SDK：

```bash
cd main/harmony
bash scripts/build-harmony.sh
```

默认从 `C:/Program Files/Huawei/DevEco Studio` 取工具链；装在别处时：

```bash
DEVECO_HOME="/d/DevEco Studio" bash scripts/build-harmony.sh
```

脚本产物：

- 未配置签名：`entry/build/default/outputs/default/entry-default-unsigned.hap`
- DevEco 已配置自动签名：`entry/build/default/outputs/default/entry-default-signed.hap`

未签名包只用于编译门禁，不能直接装真机。命令行里出现 `spawn java ENOENT` 时，脚本已自动把 DevEco 自带 JBR 加进 PATH。

### 4.3 静态契约

- 构建基线：`build-profile.json5` 的 `default` 产品 `runtimeOS: HarmonyOS`，`compatibleSdkVersion` / `targetSdkVersion` / `compileSdkVersion` 均为 `26.0.1`（HarmonyOS 7 / API 26）。
- `hvigor/hvigor-config.json5` 与根 `oh-package.json5` 的 `modelVersion` 必须是 `6.0.0` 或更高；API 26 下沿用 5.0.0 会让 hvigor 报 `root node is not yet available`。
- `entry/src/main/module.json5` 的 `deviceTypes` 为 `phone / tablet / 2in1`；不要再加 OpenHarmony 的 `default`，否则和 HarmonyOS SDK 的 syscap 集合相交为空。
- 本地 `local.properties` 不入库；DevEco 用 IDE 里配置的 HarmonyOS SDK，命令行脚本用 `DEVECO_SDK_HOME` 指向 DevEco 自带 SDK。
- 资源与页面清单：`entry/src/main/resources/base/profile/main_pages.json`。

### 4.4 常见构建报错

- `The root node is not yet available for build`：API 26 仍用 `modelVersion 5.0.0`，或 DevEco 还缓存着旧的 hvigor 5.19（日志里出现 `C:\HarmonyOS	ools\hvigor`）。确认 `hvigor-config.json5` / `oh-package.json5` 是 `6.0.0`，然后重启 DevEco 或 `File → Invalidate Caches` 让它加载自带 hvigor 6.26。
- `The intersection of the system capability sets ... is empty`：`deviceTypes` 里混入了 OpenHarmony 的 `default`；HarmonyOS 真机构建只保留 `phone / tablet / 2in1`。
- `spawn java ENOENT`：命令行打包找不到 Java；用 `scripts/build-harmony.sh`（会自动加入 DevEco JBR），或在 DevEco 里构建。
- Build 面板里仍是旧时间戳的 `BUILD FAILED`：那是切换配置前的历史输出；同步/重新构建成功后会刷新，不需要改代码。

### 4.5 真机分发与随时更新

开发调试用 DevEco Run（保留 `Keep Application Data`）或 `bash scripts/install-harmony-wireless.sh <IP:端口>`（内部强制 `hdc install -r` 覆盖安装、不卸载，保留全部已同步文件）都可以，但真机脱离电脑「随时更新」必须走应用市场：普通 HarmonyOS 应用没有静默安装 HAP 的权限。当前采用 **AppGallery Connect 内部测试**：首次通过测试链接安装，之后在 AppGallery 上传新版本即可升级，不需要再连电脑。

AGC 只接受 `.app`（App Pack），不接受单个 `.hap`。构建并签名：

```bash
cd main/harmony
bash scripts/build-harmony-release.sh
# 上传 build/outputs/default/harmony-default-signed.app
```

完整规则（工具链、签名、AGC 身份、版本号、更新节奏、ArkUI 坑）见 [`HARMONY-DEV-RULES.md`](./HARMONY-DEV-RULES.md)；AGC 操作步骤见 [`HARMONY-RELEASE.md`](./HARMONY-RELEASE.md)。PC 源码更新后发版前，必须按 [`HARMONY-SYNC-LEDGER.md`](./HARMONY-SYNC-LEDGER.md) 对齐鸿蒙端并清零待办。

## 5. 运行验收记录（2026-12-11）

验收环境：OpenHarmony 7.0（x86_64）phone QEMU 镜像 + OpenHarmony 5.0 API 12 SDK 编译的 HAP，用 OpenHarmony 调试证书签名后 `hdc install`。屏幕 400×800 / 700×800 / 1100×700 三档，均通过 `uitest screenCap` 截图核对。

> 2026-12-12 起构建基线已切到 HarmonyOS 7 / API 26.0.1 + DevEco 26.0.1，命令行编译通过；上述交互验收是在 API 12 OpenHarmony 镜像上完成的，HarmonyOS 7 真机需用华为自动签名后在 DevEco 里复验。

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

已知边界：真实模型流式回复、工具调用与提问事件需要中枢配置可用模型 Key 后复验；成员端图谱只画本机同步到的页面；更新页只做检查，不执行镜像更新；语音录音/转写已接入 `/api/speech/transcribe`，需要中枢配置 ASR 或本机 SenseVoice；编辑页就地 AI 依赖中枢模型配置，本机模式会提示先绑定中枢；PDF 预览暂缓——当前模拟器没有 `OfficeService.PdfView` 运行时，静态 import 会触发 SyntaxError 并退出应用，需先做能力位检测或在具备 PDF 服务的真机上验证；Office 仍为占位；图片（含中枢登录态取图）已可直接预览。

运行时修复（由真实运行暴露）：系统状态栏/导航栏默认白底会在暖纸页面上下露出白边，`theme/WindowChrome.ets` 在 `loadContent` 完成后把窗口设为全屏并隐藏系统状态栏/导航栏，内容真正铺到屏幕上下边缘（不只是把系统栏涂成同色）；同时读取 TYPE_CUTOUT / display.getCutoutInfo 的挖孔矩形，把顶栏右侧控件让开前摄挖孔（切主题时保留该让位，不能被空的 AvoidArea 清零）；窗口底色随明暗主题切换；**AppIcon 不能再用 `Shape + viewPort` 缩放 Path**——API 26 下子 Path 不跟 viewPort 缩放，且 `Path.commands` 坐标单位是 px；现在按 `vp2px(iconSize)/24` 预缩放命令串，并把 `fill` / `stroke` 直接设在 Path 上，否则图标会变成小黑块、graph 图标还会画出一条穿出按钮的斜线。路由必须读 `@StorageLink navStackJson` 才能驱动正文重建；`@Builder` 不能直接依赖组件内异步 `@State`（统计改 AppStorage + 参数化 builder）；编辑页标题输入需 `layoutWeight` 否则挤掉保存按钮；响应 Cookie 需兼容 `set-cookie` 数组/大小写；`POST /api/assistant/sessions` 返回 `{ session }`；收件箱图片要按可预览类型进文件页；短内容 Scroll 需 Top 对齐；窗口需关闭系统装饰标题栏；锁图标路径用三次贝塞尔替代圆弧。

### 5.2 v1.5.25 鸿蒙补齐验收（2026-12-12）

环境：DevEco Studio 26.0.1 自带 Mate 90 Pro 模拟器（HarmonyOS 7 / API 26，1280×2832，hdc 10000），release HAP 签名安装；测试中枢为本机临时数据目录的中枢服务（4 个 Wiki 页面 + 1 条收集箱文本 + 1 张页面图片）。

已逐项点开核对：

- **首页概览**：21 类模块全部可添加并渲染（近期灵感、本周新增、分区导航、随机漫游、运行状态、多端同步状态、库占比、等待提炼、看板快照、最近改动、Agent 摘要）；模块顺序持久化，目录计数按整棵子树汇总（Wiki 4 项、AIWorks 3 项）。
- **阅读与图片**：中枢页面阅读 → 「图片 1」打开资产抽屉，按登录态经 `/media` 取图，显示文件名、大小与「未引用」标记。
- **收集箱手势**：左滑一行打开整理菜单（转换整理 / 打开原件 / 删除原件），右滑执行主操作；布局无残留色块。
- **设置**：Agent 提问通知开关触发系统授权弹窗并成功开启；应用锁开关开启成功；成员邀请二维码面板列出成员，中枢角色不满足时显示服务端真实原因「请先将本设备设为中枢」。
- **Agent 控制台**：默认模型、官方 Key、自定义提供商、4 个 Agent 预设与 193 个插件条目均正常加载，插件开关 / 预设选择走中枢写入接口。
- **深链与分享**：`aa start -U 'engram://join?...'` 打开后自动切到成员绑定并填好中枢地址与令牌；`ohos.want.action.sendData` 文本 / 链接分享会切到收集箱并打开「收链接」面板，URL 预填。
- **应用锁**：开启后冷启动会走系统用户认证再进首页（模拟器自动通过），未认证时停在锁屏。
- **启动**：增量索引后 `boot ready` 约 0.4 秒；全程无 ArkTS 运行时崩溃，hilog 只有窗口装饰与启动耗时记录。

仍待真机复验：扫码相机的实际取景与系统 PDF/Office 阅读器是否安装；通知需中枢配置可用模型并触发真实提问后才能看到完整链路。

## 6. 当前能力与路线图

> 2026-12-17：旧原生页面（`ShellView` / `HomeView` / `SettingsView` 等）已从工程删除；以下能力由 `WebAppView` + `web` 构建 + `WebAppScheme` 提供。

已落地：

- 连接页：中枢登录 / 初始化、成员令牌绑定、仅本机模式。
- 自适应壳层：compact 底栏、medium 左轨、expanded 左轨 + 知识库侧栏；系统返回键退栈。
- 本地库：目录种子、Markdown frontmatter 解析、页面/文件扫描索引、RDB 存储、搜索、收集箱快速记录。
- 中枢客户端：Cookie 登录、页面树/列表/详情/创建/保存/删除、搜索、文件预览、收件箱、Agent 会话与 SSE 流。
- 成员同步：全量清单对账、页面/文件下行、页面/删除/改名/附件上行、outbox 重试；退到后台后若还有在途同步、待推队列或排队工作，会申请 `dataTransfer` 长时任务继续最多 10 分钟（完成 / 失败 / 到期 / 回前台即停），设置页显示后台同步状态。
- AI 首页：提问直达 Agent、推荐问题、常用工具、上次会话、概览切换。
- Agent：会话置顶 / 归档 / 分组 / 重命名 / 删除、自动归档策略、单会话模型、Agent 提问答复、工具与子代理轨迹、SSE + 3 秒快照兜底、知识库文件引用（Wiki + 原始资料多选）、停止 / 重试、对话沉淀到知识库、回复 Markdown 渲染、会话标题搜索、多选批量归档 / 恢复 / 分组 / 删除、同组拖拽排序、后台提问系统通知。
- 编辑页：Markdown 工具条（标题 / 粗体 / 斜体 / 列表 / 引用 / 代码 / 链接 / 双链）、标签与页面类型编辑、2 秒自动保存、离开未保存确认；就地 AI 四种动作（插入 / 改写 / 接写 / 全文美化），插入/改写/接写走 SSE 流式写入，支持停止、撤销与常驻面板；语音录音（16k 单声道 WAV + 中枢转写，120 秒上限）；右侧 Agent 停靠（≥760 宽度，窄屏回落独立页）；保存时带 baseContent 做三方合并。
- 系统集成：应用锁（PIN / 指纹 / 人脸）、系统分享全类型收件（Share Kit `ShareExtensionAbility` 轻量化收件页 + `EntryAbility` 兜底，支持文本/分享文案自动提取抓取、多链接点选、图片与 PDF/Office/音视频文件流及离线自动同步）、`engram://join` 深链、扫码绑定、成员邀请二维码、命令面板。
- 任务看板：看板 JSON / 正文兜底解析、分组、逾期标记、手动完成、刷新与轮询、列表 / 周 / 月视图、负责人 / 客户 / 团队筛选、复制清单。
- 客户调研：记录列表 / 详情、发起调研、已有报告选择、草稿入库、停止与清除。
- 收集箱：计数与状态、系统文件选择器上传、网页 / B 站 / 抖音链接收件、全部转换、多选批量转换 / 入库 / 删除、转换 / 重新转换、Agent 处理、产物预览、入库、删除到回收站。
- 关系图谱：Canvas 力导向图、类型着色、死链、隐藏原始资料、跳转页面；成员端本机图谱。
- 阅读与知识库：相关页面、归档 / 取消归档、搜索范围筛选、中枢图片预览、页面导出 Markdown、中枢二级目录文件列表、阅读排版（字号 / 宽度）、标题大纲、页面图片资产抽屉、PDF / Office 下载后交给系统应用打开。
- 首页：AI 优先首页与可配置概览，21 类 Web 现有模块全部可添加 / 移除 / 排序 / 拖拽，标签云、近 7 天柱状图、收集箱 / 任务 / 同步 / 库占比等数据卡。
- 设置：Agent / 控制台状态、默认模型与官方 Key、自定义提供商、插件开关、Agent 预设、语音输入配置、视频理解开关、版本检查、搜索过滤、搜索同义词、任务看板自动提炼、修改中枢密码、同步日志、回收站、整库备份与恢复、Agent 提问通知、应用锁、成员邀请二维码。
- 性能：启动按 mtime+size 增量索引、已有索引时后台扫描；成员同步回前台 30 秒节流 + `/api/sync/changes` 游标增量 + scan_state 哈希缓存；无变化不触发全页刷新；退到后台最多 10 分钟的同步宽限（`BackgroundSync` 长时任务保活，关闭后不常驻）。
- 其他核心页面：知识库、阅读、编辑、搜索、首页概览。

后续（按优先级）：

1. **真实模型复验**：给中枢配置可用模型 Key，复验流式回复、工具调用、子代理、提问 SSE 与后台通知完整链路；当前只验证到「未配置模型时的错误路径」与问题答复的 HTTP 落库。
2. **运行验收**：在 DevEco 26.0.1 + HarmonyOS 7 真机上配置华为自动签名，跑通安装与核心路径并截图；重点复验扫码相机、系统 PDF/Office 阅读器与应用锁。
3. **同步数据面补齐**：文件冲突 mtime 策略、preference 合并、会话/看板/调研清单、distilled/evidence、重连游标与 scope-changed。
4. **内嵌预览与导出**：按设备能力位接 `@kit.PDFKit` 做内嵌 PDF 与长图 / PDF 导出；Office 继续走服务端转换。
5. **平板栅格**：Web 桌面端 12 列自由拖拽 / 缩放布局暂未照搬到平板，当前按手机单列 + 拖拽排序对齐。
6. **后台任务**：已支持退到后台后最多 10 分钟的成员同步宽限（`dataTransfer` 长时任务 + 系统通知）；WorkScheduler 周期对账与定时后台重试仍待做。

## 7. 平台契约注意事项

- 不引入第二套视觉：颜色/字号/圆角先改 Web 令牌，再同步 `Tokens.ets`。
- 不按 UA / 平台字符串猜能力；差异只落在运行形态、能力声明、断点、原生能力与同步协议。
- 新增 Hub 接口时先判断：本地实现 / 成员窄代理 / owner 专属；成员端不应持有模型 Key。
- 新增同步 op/字段时，`SyncService` 与 `LocalStore` 必须同步处理并递增同步协议版本；鸿蒙在 changes 请求中上报 `protocol=2&kinds=page,file,delete,move`，中枢按能力过滤广播/补拉。未知 op 会记录告警并触发全量对账兜底（游标仍推进避免卡住后续变更）；旧中枢 400「未知同步类型」会保留 outbox 待中枢升级后补推，不当作永久失败丢弃。
