# 鸿蒙原生端（HarmonyOS NEXT）

Engram 的第四个运行壳：**HarmonyOS NEXT + ArkTS / ArkUI 原生实现**，不使用 WebView，不复制 Web 页面；视觉令牌、信息架构与数据模型仍以 `main/web` + `main/server` 为唯一事实源。

> 状态（2026-12-11）：工程骨架、设计令牌、自适应壳层、本地库、中枢客户端、成员同步首版与核心页面已落地，**ArkTS 全量编译通过并产出 HAP**；已在 **OpenHarmony 7.0 x86_64 QEMU 镜像**上完成真实运行验收（本地模式、中枢 owner 登录、成员绑定与双向同步），HarmonyOS NEXT 真机 / DevEco 模拟器验收仍待官方工具链。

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
│   │   │   └── views/           # 首页 / 知识库 / 阅读 / 编辑 / 搜索 / 收集箱 / Agent / 设置 / 图谱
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

验收环境：OpenHarmony 7.0（x86_64）phone QEMU 镜像 + OpenHarmony 5.0 API 12 SDK 编译的 HAP，用 OpenHarmony 调试证书签名后 `hdc install`。屏幕 400×800 / 700×800 / 800×500 三档，均通过 `uitest screenCap` 截图核对。

已走通的真实路径：

- **本地模式**：连接页 → 仅本机 → 首页统计 → 新建页面（概念）→ 阅读 → 编辑正文并保存 → 搜索命中 → 收集箱「记个想法」落盘 → 本机图片预览 → 三档布局切换 / 浅深色切换 / 系统返回。
- **中枢 owner**：设置 → 绑定中枢 → 输入 `http://10.0.2.2:18090` + 密码 → `/api/auth/setup` 与 `/api/pages/tags` 成功 → 首页读出中枢页面/字数 → 阅读中枢 Markdown 页面 → 中枢收集箱 multipart 上传 → Agent 会话创建与 run 提交（未配置模型时服务端 400，客户端正常提示）。
- **成员端**：中枢签发 `lsync_…` 令牌 → 应用「成员绑定」→ `/api/sync/announce` 校验 → `/api/sync/snapshot` 全量对账 → 页面/收件箱文件下行落盘 → 本地编辑后经 `/api/sync/push` 回推中枢（中枢 Markdown 正文已核对）。

运行时修复（由真实运行暴露）：路由必须读 `@StorageLink navStackJson` 才能驱动正文重建；`@Builder` 不能直接依赖组件内异步 `@State`（统计改 AppStorage + 参数化 builder）；编辑页标题输入需 `layoutWeight` 否则挤掉保存按钮；响应 Cookie 需兼容 `set-cookie` 数组/大小写；`POST /api/assistant/sessions` 返回 `{ session }`；收件箱图片要按可预览类型进文件页；短内容 Scroll 需 Top 对齐；窗口需关闭系统装饰标题栏；锁图标路径用三次贝塞尔替代圆弧。

## 6. 当前能力与路线图

已落地（首版）：

- 连接页：中枢登录 / 初始化、成员令牌绑定、仅本机模式。
- 自适应壳层：compact 底栏、medium 左轨、expanded 左轨 + 知识库侧栏；系统返回键退栈。
- 本地库：目录种子、Markdown frontmatter 解析、页面/文件扫描索引、RDB 存储、搜索、收集箱快速记录。
- 中枢客户端：Cookie 登录、页面树/列表/详情/创建/保存/删除、搜索、文件预览、收件箱、Agent 会话与 SSE 流。
- 成员同步首版：全量清单对账、页面/文件下行、页面/删除/改名/附件上行、outbox 重试。
- 核心页面：首页、知识库、阅读、编辑、搜索、收集箱、设置、Agent、图谱（统计版）。

后续（按优先级）：

1. **运行验收**：DevEco 模拟器 / 鸿蒙 NEXT 真机跑通并截图；修正仅在运行时暴露的问题。
2. **同步数据面补齐**：文件冲突 mtime 策略、preference 合并、会话/看板/调研清单、distilled/evidence、重连游标与 scope-changed。
3. **本地安全**：本机密码 / 生物识别（HarmonyOS 用户认证）、敏感令牌的安全存储。
4. **编辑与阅读**：行内 Markdown 样式、代码高亮、图片资产展示（`/media`）、PDF/Office 预览、编辑器 AI。
5. **系统集成**：分享入口、文件选择器、通知、后台同步、安全区/键盘、轻振、OTA（HAP 更新）。
6. **Agent 控制台 / 客户调研 / 任务看板**：中枢 owner 能力按成员权限分层接入。

## 7. 平台契约注意事项

- 不引入第二套视觉：颜色/字号/圆角先改 Web 令牌，再同步 `Tokens.ets`。
- 不按 UA / 平台字符串猜能力；差异只落在运行形态、能力声明、断点、原生能力与同步协议。
- 新增 Hub 接口时先判断：本地实现 / 成员窄代理 / owner 专属；成员端不应持有模型 Key。
- 新增同步 op/字段时，`SyncService` 与 `LocalStore` 必须同步处理；未知 kind 当前跳过并保留 outbox，不做静默推进。
