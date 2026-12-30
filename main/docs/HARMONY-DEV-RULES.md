# 鸿蒙端开发规则（HarmonyOS 7 / ArkTS）

> 适用于 `main/harmony/`。鸿蒙端是第四个运行壳：**ArkTS / ArkUI 原生实现，不使用 WebView**。视觉令牌、信息架构、数据模型仍以 `main/web` + `main/server` 为唯一事实源。
> 环境与页面能力的详细说明见 [`HARMONY.md`](./HARMONY.md)，AGC 发布操作手册见 [`HARMONY-RELEASE.md`](./HARMONY-RELEASE.md)。

## 1. 工具链基线（不可混用旧版）

- DevEco Studio **26.0.1.450**，HarmonyOS SDK **26.0.1 / API 26**，hvigor **6.26.22**，JBR 25。
- `hvigor/hvigor-config.json5` 与根 `oh-package.json5` 的 `modelVersion` 必须为 **6.0.0**；API 26 下用 5.0.0 会报 `root node is not yet available`。
- `build-profile.json5` 的 `default` 产品：`compatibleSdkVersion` / `targetSdkVersion` / `compileSdkVersion` = `26.0.1`，`runtimeOS: HarmonyOS`。
- `entry/src/main/module.json5` 的 `deviceTypes` 固定 `phone / tablet / 2in1`；不要加 OpenHarmony 的 `default`（syscap 交集为空）。
- 命令行一律用 DevEco 自带 Node / hvigor / JBR / SDK；脚本已经处理，不依赖本机 OpenHarmony SDK 或全局 Java。
- `local.properties`、构建产物、签名材料都不入库。

## 2. 构建命令

```bash
cd main/harmony

# 编译门禁：未签名 HAP
bash scripts/build-harmony.sh

# 无线调试/USB 覆盖安装 Debug 包（hdc install -r，保留全部已同步文件与同步游标）
bash scripts/install-harmony-wireless.sh <手机IP>:<端口>

# AGC 发布：签好名的 HAP + 可上传的 .app
bash scripts/build-harmony-release.sh
```

`build-harmony-release.sh` 的流程固定为：`assembleApp` → `hap-sign-tool` 签 HAP → 把签好的 HAP 装回 `.app` → 整体签 `.app` → `verify-app` 校验。

产物：

```text
entry/build/default/outputs/default/entry-default-signed.hap
build/outputs/default/harmony-default-signed.app   ← AGC 上传这个
```

AGC **只收 `.app`（App Pack）**，上传单个 `.hap` 会报「您上传的软件包不是 HarmonyOS 应用 app」。

## 3. 签名与 AGC 身份

- 应用名 **Engram**，包名 **`com.engram.app`**，APP ID **6917624247804204979**。
- Release 证书：AGC 名称 **Engram Release**（发布证书，有效期至 2029-12-12）。
- Release Profile：**Engram Release**（发布 / `com.engram.app`）。
- 本地签名材料（仓库外，默认用户主目录）：
  - `~/engram.p12`（别名 `engram`，EC P-256）
  - `~/engram.cer`（AGC 下载的证书链）
  - `~/engram.p7b`（AGC 下载的 Release Profile）
- 签名密码只放仓库外 `~/.engram/harmony-sign.env`（`HARMONY_KEYSTORE_PWD` / `HARMONY_KEY_PWD`），或同名的进程环境变量。
- **禁止**把 `.p12` / `.cer` / `.p7b` / 密码写进仓库或 `build-profile.json5`。hvigor 的 `signingConfigs` 要求 DevEco 加密密码，本仓库不用它签名；签名由脚本调用 `hap-sign-tool` 完成。
- 包名一旦在 AGC 上传就不能改；确需更换时必须同步修改 `AppScope/app.json5` 的 `bundleName` 并在 AGC 新建应用。

## 4. 版本与更新节奏

- `AppScope/app.json5` 的 `versionName` 与桌面端版本对齐；`versionCode` 以 `major * 1000000 + minor * 1000 + patch` 为基准，且必须大于此前上传过的任意版本（v1.5.26 的重传包已递增到 1005027，v1.5.27 取 1005028，v1.5.28 取 1005030）：

```text
1.5.24 -> 1005024
1.5.25 -> 1005025
1.5.26 -> 1005026（重传包 1005027）
1.5.27 -> 1005028（内部测试包 1005029）
1.5.28 -> 1005030
1.6.0  -> 1006000
```

- **每次上传 AGC 必须递增 `versionCode`**，不能重复上传同一版本号。
- 日常开发只合 main，不 bump 版本号；发版/给真机更新时才改版本号并走 release 包。
- **PC 源码更新后的发版门禁**：发版前先把 `main/harmony` 对齐到本次发版提交（页面、交互、令牌、接口契约），再构建 `.app` 上传 AGC；本次不能补齐的登记 [`HARMONY-SYNC-LEDGER.md`](./HARMONY-SYNC-LEDGER.md)，目标版本 ≤ 本次版本的 `待办/进行` 必须清零，否则不发版。
- 鸿蒙端只能靠应用市场更新，发版说明必须写自上一个鸿蒙版本以来的**累积**改动，不能只写本版增量。
- 真机更新只能走应用市场：AGC 内部测试（邀请测试）。首次用测试链接安装，之后在 AppGallery「我的 → 更新」升级；应用内不能静默安装 HAP。
- 当前测试版本：`1.5.28 (1005030)`，2026-12-30 提交 AGC 内部测试，预审通过、状态「正在等待审核」；测试链接 https://appgallery.huawei.com/link/invite-test-wap?taskId=2030786fba857368f69cbed62d14d243（上一版 `1.5.27 (1005029)` 已在测试中）。
- 上传时「使用场景」选 **仅测试**；版本描述 ≤30 字，写用户能看懂的更新内容。
- 提交后先预审（约 30–40 分钟）再转审核；审核通过后测试用户才能通过链接安装。

## 5. 视觉与平台契约

- 不引入第二套视觉：颜色、字号、圆角、间距先在 `main/web/src/styles/claude-code.css` 定，再同步到 `main/harmony/entry/src/main/ets/theme/Tokens.ets`。
- 图标以 `main/web/src/components/Icon.vue` 的 24×24 路径为准，同步到 `components/AppIcon.ets`；新增图标先补 Web。
- 断点固定 `600 / 840`，与 Web `windowSizeClass` 一致：compact 底栏、medium 左轨、expanded 左轨 + 知识库侧栏。
- 平台差异只能落在：能力位 / 窗口尺寸档 / 页面断点 / 原生桥 / 同步协议。**禁止**用 UA、平台字符串或宽度猜测做隐式分叉。
- 新增 Hub 接口先判定：本地实现 / 成员窄代理 / owner 专属；成员端不持有模型 Key。
- 新增同步 `op` / 字段时，`SyncService` 与 `LocalStore` 必须同步处理；未知 kind 跳过并保留 outbox。

## 6. ArkUI / API 26 已踩坑（改代码前先看）

- `Path.commands` 的坐标单位是 **px**，`iconSize` 是 vp；必须按 `vp2px(iconSize) / 24` 预缩放命令串。API 26 下 `Shape + viewPort` 不能可靠缩放子 Path。
- 图标 `fill` / `stroke` 直接设在 `Path` 上，不要依赖父 `Shape` 的继承，否则会渲染成黑色实心块或画出穿出按钮的斜线。
- 全屏与系统栏：`WindowChrome` 在 `loadContent` 完成后调用 `setWindowLayoutFullScreen(true)` + `setWindowSystemBarEnable([])`；仅改系统栏颜色会在暖纸页面上下留白。
- 前摄挖孔与系统栏安全区：全屏窗口下 `WindowChrome` 只负责窗口底色与系统栏图标明暗；安全区由 `data/SystemBarsBridge.ets` 通过 `EngramSystemBars` 桥（`insets` / `setDark`）同步读取、并经 `window.__engramSystemBars(json)` 在 `avoidAreaChange` / `windowSizeChange` / `getCutoutInfo` 刷新时主动推送给网页，写入 `--inset-*`。实测 ArkWeb 里 `env(safe-area-inset-*)` 即使 `viewport-fit=cover` 也恒为 0，折叠屏上 `TYPE_SYSTEM` 仍保留 `topRect`（如 39px），不把并集安全区交给网页会让左轨 Logo 和侧栏顶部直接压进状态栏或挖孔。顶部取状态栏底边、挖孔 `topRect` 底边、`getCutoutInfo` 顶部孔底的最大值（顶边保持完整直线），底部让开 `TYPE_NAVIGATION_INDICATOR` 手势条（键盘不并入 bottom，交给 `interactive-widget=resizes-content`）。切主题时不要清零/重算覆盖挖孔 insets；已废弃只写 AppStorage、无人消费的 `cutoutLeft/cutoutRight`。
- `EngramSystemBars.insets()` 在 Android 与鸿蒙两端必须保持 **0 参数**：Android WebView 的 JS 桥多传实参会抛 `Method not found`（曾因传 `innerWidth` 导致 resize 后安全区归零、安卓平板目录被任务栏挡住）；鸿蒙按 `SystemBarsBridge` 运行时 `densityPixels`（实测等于 ArkWeb `devicePixelRatio`）换算 CSS px，同样不需要传参。`__engramSystemBars` 推送按字段合并到 `systemInsets.value`，缺字段保留原值；读取抛错 / 坏 JSON / 空 `{}` 返回上次安全区，绝不能回退成全 0。
- ArkWeb 触屏媒体查询与触控热区：部分鸿蒙 ArkWeb 环境 `(hover: none) and (pointer: coarse)` 不命中（实测为 `false`），导致触屏按钮热区缩小、旧 232px 窄侧栏宽度不恢复。原生壳安全区桥存在时 `systemInsets.ts` 会给 `<html>` 加 `native-system-bars` 类，触屏热区与侧栏宽度升级可用 `hasNativeSystemBars()` / `html.native-system-bars .xxx`（scoped 直接写前缀即可，**禁止**写 `:global(html.native-system-bars) .xxx`——Vue scoped 部分 `:global` 会吞掉后代选择器把规则套到 `<html>` 上把整页压成 36px）显式桥能力兜底（不用 UA 或平台字符串）。窄侧栏分段控件（如 `.dir-tabs`）必须 `flex-wrap: wrap` 整颗胶囊换行，禁止靠隐藏滚动条的横向滚动把「原始资料」截成「原始资」。
- 路由必须读 `@StorageLink navStackJson` 才能驱动正文重建；`@Builder` 不能直接依赖组件内异步 `@State`（统计走 AppStorage + 参数化 builder）。
- 覆盖升级会保留 `Prefs`：2026-12-17 起启动固定进入整页 `WebAppView`，不要再读取或写入 `arkWebContent`，也不要把旧 `ShellView` / 原生内容页/开关加回来。旧版曾写入 `arkWebContent=false`，读取它会让升级用户一直停在已废弃的原生界面。
- 原始资料分组不能只看二级目录：服务端 `rawSections` 把 `原始资料/` 根目录的历史文件也算「文档」；鸿蒙 `/api/files/list?section=doc` 必须把根目录文件合回并标 `legacy`，否则真机侧栏只显示 `原始资料/文档/` 里的文件（真机曾表现为文档只显示 40 篇，实际本地还平铺着 105 篇）。
- 多端同步状态 `/api/sync/status` 必须返回 `categories`，`/api/sync/config` 必须保存 `categories` 并让 `SyncService` 在快照、增量、推送三处按分类过滤；只返回 `{ok:true}` 会让网页「同步内容」整组复选框一直禁用或点了没反应。分类默认值与服务端 `CATEGORY_DEFAULTS` 保持一致。
- 窄屏分区按钮/分段控件不要默认依赖横向滚动：总宽超过 323vp 时右侧按钮只露半截，点一下才会滚进来（真机「高级」按钮遇到过）。在 `<=768px` 用 `flex-wrap: wrap`；下拉菜单的选项异步变化后要重新 `place()`，否则首次展开可能停在视口外。
- 编辑页标题输入需要 `layoutWeight`，否则挤掉保存按钮；短内容 Scroll 需要 Top 对齐；窗口需关闭系统装饰标题栏。
- Cookie 解析兼容 `set-cookie` 数组与大小写；`POST /api/assistant/sessions` 返回 `{ session }`；收件箱图片按可预览类型进文件页。
- cryptoFramework 的 `Md.update()` 不接受 0 字节输入（模拟器 hilog 报 `MdUpdateExecute update failed`）：同步计算文件哈希时，空内容直接返回 SHA-256 空串常量（见 `SyncService.hashBytes`），不要让空 `Uint8Array` 进 `md.update()`。
- ArkTS `http` 在 `expectDataType: ARRAY_BUFFER` 下遇到 0 字节成功响应时，`result` 不是 `ArrayBuffer` 而是空串/空值：二进制下载要把空响应转成 `new ArrayBuffer(0)`（见 `HubClient.binary`），否则远端空文件会报「下载响应不是二进制」。
- 网页层自建路由的响应必须对齐桌面契约：`POST /api/pages` 要返回 `{ meta }`（同 `savePage`），返回裸 `meta` 会让网页的 `data.meta.id` 取不到值——页面实际已创建，但界面停在首页不进编辑器。
- 本机模式不显示同步状态小灰点；主题切换、布局切换后要复验挖孔、底栏、侧栏。
- YAML frontmatter 的单引号必须一并剥离：服务端 `gray-matter` 写出的 ISO 时间戳默认包单引号（如 `创建日期: '2026-12-29T16:50:54.717Z'`），`LocalStore.parseMarkdown()` 若只剥双引号，会把带单引号的时间原样入库，导致 `Date.parse` 返回 `NaN`、新文档在「按创建时间/更新时间排序」时全部沉到列表底部；同时 `initInternal()` 需保留幂等的 `repairQuotedPageFields()` 清洗历史脏行。
- 退到后台继续同步：EntryAbility 必须声明 `backgroundModes: ["dataTransfer"]` 与 `ohos.permission.KEEP_BACKGROUND_RUNNING`；`BackgroundSync` 用 `backgroundTaskManager.startBackgroundRunning` 申请长时任务，每分钟调用 `updateDataTransferProgress` 刷新进度（超过 10 分钟不更新会被系统取消），完成 / 失败 / 到期 / 回前台必须 `stopBackgroundRunning`，禁止常驻保活或凭空发起新一轮同步。

## 7. 验收与提交

- 改完必须编译通过，并在模拟器/真机截图验收；三档布局（compact / medium / expanded）与浅深色至少各看一次。
- 涉及真机安装/更新的改动，必须用 release `.app` 走一次 AGC 内部测试，确认安装、启动、核心页面与升级路径。
- 提交信息末行写 `平台影响:`；纯鸿蒙构建/文档写 `平台影响: none`。
- 用户可见改动同步写 `CHANGELOG.md` 的 `## 未发布`；发版说明要包含安卓累积更新段。
- 构建产物与签名材料不提交；`dist`、`build`、`.app`、`.hap` 只在本地/CI 使用。

## 8. 当前状态（2026-12-12）

- 构建基线已升级到 HarmonyOS 7 / API 26.0.1，命令行编译与 release 签名通过。
- v1.5.24 核心能力已对齐：AI 首页、Agent 会话整理、任务看板、客户调研、收集箱转换与上传、Canvas 图谱、设置页；1.5.24 测试版本已提交 AGC 审核。
- PC 已发 **v1.5.25**（`77a600bf`），鸿蒙当前仍是 1.5.24；待补项见 [`HARMONY-SYNC-LEDGER.md`](./HARMONY-SYNC-LEDGER.md)（Agent 文件引用、编辑页就地 AI、编辑页语音、编辑页 Agent 并排）。下一次鸿蒙上传前必须清零。
- 待在真机复验：真实模型流式回复、工具调用、提问事件、语音录音转写、OTA 更新执行。
