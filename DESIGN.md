# Engram 设计规范（DESIGN.md）

> **定位**：本文件是 Engram 前端视觉系统（`main/web`）的**唯一权威设计规范**，覆盖 Windows 桌面端、Docker 网页端、Android 与鸿蒙 ArkWeb（共用同一份 Web 构建）。
>
> 历史阶段文档（如 [`main/docs/CARD-UI.md`](./main/docs/CARD-UI.md)）仅记录对应日期的改版背景；视觉令牌、材质边界、对比度与组件约定一律以本文件及 [`main/web/src/styles/main.css`](./main/web/src/styles/main.css)、[`main/web/src/styles/claude-code.css`](./main/web/src/styles/claude-code.css) 为准。

---

## 1. 视觉语言

当前主题语言为 **暖纸底 + 1px 细框 + 陶土点缀 + 实心墨色主操作**（由 `claude-code.css` 接管 `main.css` 的基础语义令牌）：

- **画布与面板**：以低饱和暖纸色区分层级，内容面板与壳层一律采用 **1px 发丝细框 + 无投影**，不再叠加大范围玻璃投影。
- **材质边界**：毛玻璃（`--glass-fill-strong` + `--glass-sheen` + `--glass-filter`）**只用于压在内容之上的浮层**：Tooltip、Toast、下拉列表（`AppSelect`）、右键菜单、图谱悬停提示、阅读/编辑吸顶工具条。侧栏、设置左栏、搜索卡片、收集箱收纳区、首页看板卡片一律使用纸面细框。
- **主操作 vs 点缀**：确认 / 保存 / 提交等主操作按钮使用实心墨色（`--action-solid`）；陶土色只用于小面积记号（输入提示符 `>`、选中态、热力图、AI 角标与焦点环）。
- **字体**：界面正文与中文阅读跟随系统默认无衬线（`system-ui`）；数字、眉标、代码与快捷键局部使用 `--font-mono`（等宽 + `tabular-nums`）。

---

## 2. 色彩令牌与对比度约束（WCAG 2.1 AA）

> 组件 `<style>` 必须消费语义令牌，禁止绕过语义层直接引用 `--cc-*` 私有变量。

| 语义角色 | 令牌 | 浅色取值 | 深色取值 | 用途与对比度备注 |
| --- | --- | --- | --- | --- |
| 页面画布 | `--bg` | `#f7f5ef` | `#141413` | 整页背景 |
| 面板/卡片底 | `--card-bg` / `--bg-secondary` | `#fbfaf6` | `#191817` | 卡片、侧栏、面板 |
| 轨道/次级浅底 | `--bg-tertiary` | `#ece7d9` | `#262420` | 徽标、进度槽、表格表头 |
| 输入条底 | `--composer-bg` | `#fffdf8` | `#1d1c1a` | 全页唯一的微亮发丝框输入条 |
| 正文墨色 | `--text` | `#1f1e1b` | `#e9e5da` | 主标题、正文（≥14.6:1） |
| 次要文字 | `--text-secondary` | `#565247` | `#b3ada0` | 副标题、说明（≥7.4:1） |
| 辅助/弱文字 | `--text-faint` | `#6a6558` | `#969083` | 时间、眉标、占位（在 pane/canvas/track 上均 ≥4.7:1） |
| 常规描边 | `--border` / `--card-line` | `#e3dfd2` | `#2b2925` | 1px 细框、分隔线 |
| 强描边 | `--border-strong` | `#d2ccba` | `#3b3830` | 控件边框、悬停细框 |
| 悬停洗底 | `--bg-hover` | `rgba(122,106,78,.07)` | `rgba(255,246,228,.055)` | 通用悬停反馈 |
| 主操作实心底 | `--action-solid` | `#1f1e1b` | `#e9e5da` | 确认/保存/提交主按钮（配 `--on-action-solid`） |
| 点缀主色 | `--accent` | `#d97757` | `#e08a6a` | **仅限非文字元素**（细线、边框、圆点、热力、图标块底） |
| 点缀悬停/按下 | `--accent-hover` / `--accent-pressed` | `#b85636` / `#a54828` | `#eaa084` / `#d27a5b` | 开关/控件交互态（禁止落回旧蓝色） |
| **高对比点缀文字** | `--accent-text` | `#ad4a27` | `#f0a184` | **所有文字、链接、小图标与选中文字**（浅底 ≥5.3:1，`--accent-soft` 上 ≥4.7:1） |
| 点缀淡底 | `--accent-soft` | `rgba(217,119,87,.11)` | `rgba(217,119,87,.16)` | 选中芯片、提示徽标底 |
| 成功/危险/警告 | `--success` / `--danger` / `--warn` | 松针绿 `#33694d` 等 | `#7fae8c` 等 | 状态语义色，配文字标签使用 |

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

- 时长只用：`--motion-fast: 120ms`（悬停/按下/开关）、`--motion-base: 180ms`（抽屉/侧栏/折叠）、`--motion-slow: 240ms`（底部面板/页面进入）、`--motion-flash: 700ms`（跳转一次性高亮）。
- 全局 `@media (prefers-reduced-motion: reduce)` 自动压平过渡与动画。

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
- **开关**：全局 `.switch-control`（定义于 `main.css`，开启悬停使用陶土 `--accent-hover`）。
- **行级悬停/按下/焦点**：可点击行优先采用伪元素发丝环（`--row-ring-press` / `--row-ring-wash` / `--row-ring-focus`），不铺满底色阴影。
- **键盘焦点**：所有交互元素必须保持可见 `:focus-visible` 焦点环；内嵌输入框移除 `outline` 时父容器必须具备 `:focus-within` 高亮。
- **样式优先级**：主题覆盖优先使用 `#app` 前缀抬高特异性，避免依赖 `!important`；除非压过第三方库延迟注入样式（如 Vditor）或 `prefers-reduced-motion` / 打印规则。

---

## 6. 工程守卫

[`main/web/src/lib/styleTokenGuard.test.ts`](./main/web/src/lib/styleTokenGuard.test.ts) 在每次 `verify-feature.sh` 与 CI 中自动拦截：

1. `.vue` 组件 `<style>` 中 `font-size: Npx` 与 `#hex` 字面值超过还债基线（只降不升）；
2. 全库 `.vue` / `.css` 中引用**未定义 CSS 变量** `var(--*)`（显式登记的 JS 动态变量/第三方变量除外）。
