# Engram HarmonyOS NEXT（ArkUI 原生）

详见 [`../docs/HARMONY.md`](../docs/HARMONY.md)。这里只放最短上手说明。真机分发/随时更新见 [`../docs/HARMONY-RELEASE.md`](../docs/HARMONY-RELEASE.md)（AGC 内部测试）。

> 构建基线：HarmonyOS 7 / API 26.0.1 + DevEco Studio 26.0.1，命令行编译通过；功能交互已在 OpenHarmony 7.0 x86_64 QEMU 镜像上完成验收（本地 / 中枢 / 成员同步），并完成 v1.5.24 核心能力对齐（AI 首页、Agent 会话整理、任务看板、客户调研、收集箱转换与上传、Canvas 图谱、设置）。HarmonyOS 7 真机需在 DevEco 里配置华为账号自动签名后安装。

## 打开

用 DevEco Studio 26.0.1 打开本目录（`main/harmony`），SDK 选 HarmonyOS 26.0.1（API 26），在 `Project Structure → Signing Configs` 登录华为账号并自动签名后运行 `entry`。

## 命令行编译验证

```bash
cd main/harmony
bash scripts/build-harmony.sh
```

脚本使用 DevEco 自带的 HarmonyOS SDK / hvigor / JBR；产物为 `entry/build/default/outputs/default/entry-default-unsigned.hap`（未签名，仅供编译门禁）。DevEco 配置自动签名后会产出 `entry-default-signed.hap`。

## 结构

- `entry/src/main/ets/theme/Tokens.ets`：设计令牌（来源 `web/src/styles/claude-code.css`）。
- `entry/src/main/ets/data/`：本地库、中枢 API、成员同步、会话与数据门面。
- `entry/src/main/ets/views/`：AI 首页、知识库、阅读、编辑、搜索、收集箱、Agent、任务看板、客户调研、关系图谱、设置。
- `entry/src/main/ets/components/`：图标、按钮、输入、Markdown、侧栏、新页面浮层。
