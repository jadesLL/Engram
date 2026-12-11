# Engram HarmonyOS NEXT（ArkUI 原生）

详见 [`../docs/HARMONY.md`](../docs/HARMONY.md)。这里只放最短上手说明。

> 已在 OpenHarmony 7.0 x86_64 QEMU 镜像上完成真实运行验收（本地 / 中枢 / 成员同步），并完成 v1.5.24 核心能力对齐（AI 首页、Agent 会话整理、任务看板、客户调研、收集箱转换与上传、Canvas 图谱、设置）；HarmonyOS NEXT 真机与 DevEco 模拟器验收待官方工具链。

## 打开

用 DevEco Studio 打开本目录（`main/harmony`），SDK 选 HarmonyOS `5.0.0(12)` 或更高，配置自动签名后运行 `entry`。

## 本地编译验证（无 DevEco）

```bash
cd main/harmony
OHOS_BASE_SDK_HOME=/path/to/sdk \
JAVA_HOME=/path/to/jdk \
HVIGOR_BIN=/path/to/@ohos/hvigor/bin/hvigor.js \
bash scripts/build-openharmony.sh
```

Windows 下可用 Git Bash 执行；产物为 `entry/build/open-verify/outputs/default/entry-default-unsigned.hap`（未签名，仅供编译门禁）。

## 结构

- `entry/src/main/ets/theme/Tokens.ets`：设计令牌（来源 `web/src/styles/claude-code.css`）。
- `entry/src/main/ets/data/`：本地库、中枢 API、成员同步、会话与数据门面。
- `entry/src/main/ets/views/`：AI 首页、知识库、阅读、编辑、搜索、收集箱、Agent、任务看板、客户调研、关系图谱、设置。
- `entry/src/main/ets/components/`：图标、按钮、输入、Markdown、侧栏、新页面浮层。
