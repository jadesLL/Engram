# Engram 设计规范（DESIGN.md）

> **定位**：本文件是 Engram 前端视觉系统（`main/web`）的**唯一权威设计规范**，覆盖 Windows 桌面端、Docker 网页端、Android 与鸿蒙 ArkWeb（共用同一份 Web 构建）。
>
> 历史阶段文档（如 [`main/docs/CARD-UI.md`](./main/docs/CARD-UI.md)）仅记录对应日期的改版背景；视觉令牌、材质边界、对比度与组件约定一律以本文件及 [`main/web/src/styles/main.css`](./main/web/src/styles/main.css)、[`main/web/src/styles/claude-code.css`](./main/web/src/styles/claude-code.css) 为准。

---

## 1. 视觉语言

当前主题语言为 **墨白信捷蓝（浅/深）+ 1px 细框 + 丝滑动效 + 固定浅底蓝环品牌图标**（由 `claude-code.css` 接管 `main.css` 的基础语义令牌，架构骨架保持不变）：

- **画布与面板**：浅色以清冷纸面 `#f6f7f9` 托起纯白 `#ffffff` 面板，深色以低眩光深石墨 `#0e1116` 托起蓝灰 `#141922` 面板；内容面板与壳层保持 **1px 发丝细框 + 无大面积常驻投影**。
- **材质边界**：毛玻璃（`--glass-fill-strong` + `--glass-sheen` + `--glass-filter`）**只用于压在内容之上的浮层**：Tooltip、Toast、下拉列表（`AppSelect`）、右键菜单、图谱悬停提示、阅读/编辑吸顶工具条。侧栏、设置左栏、搜索卡片、收集箱收纳区、首页看板卡片一律使用纸面细框。
- **主操作 vs 点缀**：确认 / 保存 / 提交等主操作按钮使用实心墨色（`--action-solid`）；信捷蓝（`--accent` / `--accent-text`）只用于小面积记号（输入提示符 `>`、选中态、热力图、AI 角标与焦点环）。
- **品牌图标锁定（2026-12 用户确认）**：盒装品牌图标完整保留原几何图形（`rx=22` 圆角底、`-28°` 椭圆环 `rx=36/ry=15.5/w=8.5`、中心知识核 `r=11` 与 `#005082` 描边白电子 `r=6/w=2.6`），仅将配色调整并锁定为 **浅色底（`#FFFFFF → #EEF6FD` + `rgba(0, 94, 173, 0.16)` 细描边）+ 信捷蓝圆环与知识核（`#00A4FF → #006FB8`）**，浅/深主题及各端（Web favicon、应用内 `BrandMark`、Windows 桌面/托盘/安装包、安装器、Android 启动图标、鸿蒙启动图标与 AGC 上架图标）统一固定；仅无底透明标志（`mark-light.svg` / `mark-dark.svg`）按所在底色保持对比度。
- **字体**：界面正文与中文阅读跟随系统默认无衬线（`system-ui`）；数字、眉标、代码与快捷键局部使用 `--font-mono`（等宽 + `tabular-nums`）。

---

## 2. 色彩令牌与对比度约束（WCAG 2.1 AA）

> 组件 `<style>` 必须消费语义令牌，禁止绕过语义层直接引用 `--cc-*` 私有变量。

| 语义角色 | 令牌 | 浅色取值 | 深色取值 | 用途与对比度备注 |
| --- | --- | --- | --- | --- |
| 页面画布 | `--bg` | `#f6f7f9` | `#0e1116` | 整页背景 |
| 面板/卡片底 | `--card-bg` / `--bg-secondary` | `#ffffff` | `#141922` | 卡片、侧栏、面板 |
| 轨道/次级浅底 | `--bg-tertiary` | `#eceff5` | `#1f2633` | 徽标、进度槽、表格表头 |
| 输入条底 | `--composer-bg` | `#ffffff` | `#171d28` | 全页唯一的微亮发丝框输入条 |
| 正文墨色 | `--text` | `#121620` | `#e9edf5` | 主标题、正文（≥15:1） |
| 次要文字 | `--text-secondary` | `#4a5365` | `#a6b0c3` | 副标题、说明（≥7.5:1） |
| 辅助/弱文字 | `--text-faint` | `#636d80` | `#8490a6` | 时间、眉标、占位（在 pane/canvas/track 上均 ≥4.52:1） |
| 常规描边 | `--border` / `--card-line` | `#e3e6ed` | `#252c38` | 1px 细框、分隔线 |
| 强描边 | `--border-strong` | `#cdd3e0` | `#353f52` | 控件边框、悬停细框 |
| 悬停洗底 | `--bg-hover` | `rgba(18,22,32,.045)` | `rgba(233,237,245,.055)` | 通用悬停反馈 |
| 主操作实心底 | `--action-solid` | `#121620` | `#e9edf5` | 确认/保存/提交主按钮（配 `--on-action-solid`） |
| 点缀主色 | `--accent` | `#00a4ff` | `#1cb0ff` | **仅限非文字元素**（细线、边框、圆点、热力、开关轨道、焦点环） |
| 点缀悬停/按下 | `--accent-hover` / `--accent-pressed` | `#008ce0` / `#0077c8` | `#4ac2ff` / `#0095eb` | 开关/控件交互态 |
| **高对比点缀文字** | `--accent-text` | `#0065a3` | `#4ac2ff` | **所有文字、链接、小图标、选中文字及带白字的实心徽章底**（浅底 6.19:1 / 淡底 5.60:1；深底 8.77:1 / 淡底 6.99:1） |
| 点缀淡底 | `--accent-soft` | `rgba(0,164,255,.10)` | `rgba(0,164,255,.15)` | 选中芯片、提示徽标底 |
| 成功/危险/警告 | `--success` / `--danger` / `--warn` | 青松绿 `#0f766e` / `#be123c` 等 | `#45c4b0` / `#fb7185` 等 | 状态语义色，配文字标签使用 |

### 独立语义色（不跟随品牌强调色）

- **连接通道四色**：`--link-lan`（蓝）/ `--link-v6`（松针绿）/ `--link-v4`（琥珀金）/ `--link-off`（红），各自配独立的 `--link-*-soft` 底色（禁止将 `--link-lan-soft` 复用为 `--accent-soft`，防止「蓝字橙底」）。颜色始终与文字标签同出。
- **页面类型徽章四色**：`--badge-idea`（琥珀）/ `--badge-concept`（蓝）/ `--badge-entity`（松针绿）/ `--badge-note`（石板灰）。

---

## 3. 字号、行高与圆角阶梯

### 字号（新代码一律只用 `--fs-*`，最小字号 11px）

| 令牌 | 数值 | 用途 |
| --- | --- | --- |
| `--fs-caption` | `11px` | 眉标、时间戳、计数、角标 |
| `--fs-small` | `12px` | 辅助说明、标签、表格小字 |
| `--fs-body` | `13px` | 界面正文、表单、列表主行 |
| `--fs-h3` | `14.5px` | 卡片主标题、二级弹窗分组 |
| `--fs-h2` | `16.5px` | 分区标题 |
| `--fs-h1` | `20px` | 页面一级标题 |

> `--font-sm`（`12.5px`）与 `--font-md`（`13px`）仅作存量兼容别名，新样式不得再引用。

### 圆角四档（新代码优先引用语义档位）

| 令牌 | 数值 | 用途 |
| --- | --- | --- |
| `--r-chip` | `4px` | `kbd`、微型角标、热力格周边 |
| `--r-row` | `6px` | 列表行悬停/焦点环、紧凑按钮 |
| `--r-control` | `8px` | 输入框、下拉触发条、常规按钮（`--radius-control` 为存量 `9px` 兼容值） |
| `--r-panel` | `10px` | 卡片、面板、侧栏浮层、模态框 |

胶囊徽标与头像仍使用 `999px` / `50%`。

### 动效标尺与减弱动效

- 主题层（`claude-code.css`）采用 **丝滑动效** 标尺：`--motion-fast: 150ms`（悬停/按下/开关）、`--motion-base: 240ms`（抽屉/侧栏/聚焦光环）、`--motion-slow: 340ms`（首页区块错峰入场/页面进入）、`--motion-exit: 180ms`（退场加速）、`--motion-flash: 700ms`（跳转一次性高亮）。
- 缓动曲线：`--ease-standard` / `--ease-enter: cubic-bezier(.22, 1, .36, 1)`（指数减速，起步干脆、尾段柔和）；`--ease-exit: cubic-bezier(.4, 0, 1, 1)`。
- 轻量触感：主按钮、左轨图标、建议提问与工具入口提供 `:active` `scale(.972)` 微按压反馈与克制的悬停微抬；AI 首页支持 `46ms` 阶梯错峰入场。
- `@media (prefers-reduced-motion: reduce)` 下剥离位移、缩放（`scale: none; transform: none;`）与循环动画，仅保留柔和透明度过渡。

---

## 4. 响应式断点与安全区

全库并存两套**明确约定**的断点体系（禁止再造其他数值）：

1. **页面级 `@media` 断点**（常量在 `main/web/src/lib/layoutBreakpoints.ts`）：`640px`（紧凑）、`768px`（移动端切换）、`1024px`（宽屏上限）。
2. **壳层 `WindowSizeClass` 档位**（常量在 `main/web/src/lib/windowSizeClass.ts`）：`600px`（medium 起点）、`840px`（expanded 起点；桌面右侧 Agent 抽屉与手机独立 `/agent` 页也以此切分，`claude-code.css` 看板响应式同步对齐 `840px`）。
3. **正文列自适应**：受侧栏/对话抽屉影响的内容区优先用 `@container`。
4. **安全区**：只允许使用 `--safe-top/right/bottom/left`，禁止裸写 `env(safe-area-inset-*)`。
5. **触屏能力判断**：用 `@media (hover: none) and (pointer: coarse)`，不用宽度代替触屏判断。

---

## 5. 标准共享控件

- **下拉选择**：全库统一使用 `AppSelect.vue`，禁止新增原生 `<select>`。
- **模态框**：统一使用 `AppModal.vue`（或具备 `focusSheet` + `onSheetKeydown` + `registerBackHandler` + `--mask` / `--shadow-dialog` / `--z-overlay` 的全屏弹层）。
- **开关**：全局 `.switch-control`（定义于 `main.css`，开启悬停使用靛青 `--accent-hover`）。
- **行级悬停/按下/焦点**：可点击行优先采用伪元素发丝环（`--row-ring-press` / `--row-ring-wash` / `--row-ring-focus`），不铺满底色阴影。
- **键盘焦点**：所有交互元素必须保持可见 `:focus-visible` 焦点环；内嵌输入框移除 `outline` 时父容器必须具备 `:focus-within` 高亮。
- **样式优先级**：主题覆盖优先使用 `#app` 前缀抬高特异性，避免依赖 `!important`；除非压过第三方库延迟注入样式（如 Vditor）或 `prefers-reduced-motion` / 打印规则。

---

## 6. 工程守卫

[`main/web/src/lib/styleTokenGuard.test.ts`](./main/web/src/lib/styleTokenGuard.test.ts) 在每次 `verify-feature.sh` 与 CI 中自动拦截：

1. `.vue` 组件 `<style>` 中 `font-size: Npx` 与 `#hex` 字面值超过还债基线（只降不升）；
2. 全库 `.vue` / `.css` 中引用**未定义 CSS 变量** `var(--*)`（显式登记的 JS 动态变量/第三方变量除外）。
