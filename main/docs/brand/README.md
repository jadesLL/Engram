# Engram 品牌资产

本目录下的 `*.svg` / `preview.html` / `brand-preview.png` **全部由 `main/scripts/gen-brand-icons.cjs` 生成，请勿手改**——改了下次生成就被覆盖。要调整图形先改生成器里的几何/配色常量。

在动手之前先看 `brand-preview.png`（两版在所有尺寸、两种界面底色上的实际效果），改完重新生成再看一遍。

## 唯一来源

品牌图形（**知识核 + 倾斜轨道环 + 轨道电子**，100×100 设计坐标、中心 (50,50)）原先在 9 处各写一份：网页 favicon 的 data-URI、标题栏 / 导航 rail / 登录页 / 欢迎页的内联 SVG、桌面启动页内联 SVG、安装器 GUI 内联 SVG、Android 资源、docs 下的 SVG……颜色与几何互不一致（电子甚至浮在轨道环外）。

现在几何与配色只在 `gen-brand-icons.cjs` 里写一份，由它推导出全部落地文件：

```powershell
# 需要 @napi-rs/canvas（pnpm 严格布局下根目录 require 不到，用环境变量指定）
$env:ENGRAM_CANVAS='<repo>/main/node_modules/.pnpm/@napi-rs+canvas@1.0.5/node_modules/@napi-rs/canvas'
node main/scripts/gen-brand-icons.cjs    # 工作目录：main/
```

生成的 SVG 里带一行「由 main/scripts/gen-brand-icons.cjs 生成，请勿手改」注释，方便日后辨认。

## 两种呈现

| 呈现 | 文件 | 用在哪 |
| --- | --- | --- |
| **盒装图标** | `engram-icon-{light,dark}.svg` | 圆角贴片 + 品牌图形。有底色、有描边，任何背景上都立得住——favicon、标题栏、导航 rail、登录页、桌面/托盘/安装包图标、Android 启动图标 |
| **透明标志** | `engram-mark-{light,dark}.svg` | 无底色，只有图形。留给有干净底色的位置——欢迎页大 logo、桌面启动页 |
| **横排字标** | `engram-lockup-{light,dark}.svg` | 图标 + `Engram` 字标 + 一行说明，460×120，用于 README 横幅 |

## 亮暗规则

**2026-12 锁定为「浅色冰瓷超椭圆底盘 + 信捷蓝柔和渐细单轨道」品牌图标（永久固定）**：盒装图标（`icon-light.*` 与 `icon-dark.*` 输出视觉完全一致）采用连续曲率超椭圆浅色冰瓷底盘（`#FFFFFF → #F3F8FE → #DCECFB` 斜向渐变 + 左上陶瓷柔光 + 右下微冰蓝景深 + 外轮廓裁切贴边蓝灰内描边，纯白底不融边、深色底无毛边），配 `-42°` 陡斜纯数学渐细丝带单轨道（`#0071D4 → #009BF6 → #31B8FF`，前弧 `8.2` → 后弧 `5.6`、后弧不透明度 `0.88` 保障 16px 不断环）、对称半圆封口净空、`#0094F6` 卫星珠与 `#22B4FF → #0068C7` 球面受光知识核（SVG 与 `@napi-rs/canvas` 双管线逐点同构）。**在浅色与深色界面下均保持一致，不再随主题变化**。覆盖网页 favicon、标题栏、导航 rail、登录页、Windows 安装包/窗口/托盘/快捷方式、安装器 GUI、Android 启动图标（含自适应前景与 `#ECF5FD` 浅色底色）、鸿蒙启动图标（`432×432`）及 AGC 上架图标（`engram-agc-icon-1024.png` / `216.png`）。

例外（无底透明装饰标志）：`mark-light.svg`（白底用信捷蓝渐细丝带）与 `mark-dark.svg`（桌面固定深色 `#0d1424` 启动页/错误页用亮白配 `#9EEAF9` 渐细丝带）仍按所处底色保障对比度。

## 文件去向

| 文件 | 谁用 |
| --- | --- |
| `docs/brand/*` | 人看的品牌资产（README 横幅、预览页、本文档） |
| `web/public/brand/icon-{light,dark}.svg` | 应用内所有 logo 位（`BrandMark.vue` 按主题选） |
| `web/public/brand/mark-{light,dark}.svg` | 欢迎页透明 logo |
| `web/public/favicon.ico` | 亮色 5 尺寸兜底（老浏览器自动请求 `/favicon.ico`） |
| `desktop/build/icon.png`、`icon.ico` | exe 与安装包使用的亮色构建图标 |
| `web/public/brand/icon-{light,dark}.png`、`icon-{light,dark}.ico` | 桌面运行时窗口、托盘与快捷方式图标；构建后随 `web/dist/brand` 一起进入桌面包 |
| `desktop/build/mark-dark.svg` | 桌面启动页（data: URL 页面，`main.js` 直接读源码内联） |
| `installer/brand/icon-light.svg` | 安装器 GUI（`installer/ui.html`） |
| `mobile/android/app/src/main/res/**` | Android 启动图标（含自适应前景）、启动屏 |

## 加新位置时

不要在 HTML/Vue 里再写一遍 `<ellipse>`/`<circle>`。按位置选呈现方式：

- 网页/应用内 → 用 `<BrandMark :size="..." :plated="true|false" />`；
- 需要文件路径（`<img src>`、data: URL、非本仓库前端）→ 让生成器多写一个落点（见脚本里「3b) 安装器 GUI」一段），再引用生成的文件。
