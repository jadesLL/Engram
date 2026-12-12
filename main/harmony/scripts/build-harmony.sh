#!/usr/bin/env bash

# 用 DevEco Studio 自带的 HarmonyOS SDK / hvigor / JBR 编译 HarmonyOS 7 HAP。
# 正式安装包请在 DevEco Studio 里配置自动签名后 Run / Build；本脚本用于命令行编译门禁。
#
# 默认使用：
#   C:/Program Files/Huawei/DevEco Studio
#   sdk/default = HarmonyOS 26.0.1（API 26）
#
# 可用环境变量覆盖：
#   DEVECO_HOME     DevEco Studio 安装目录
#   JAVA_HOME       默认用 DevEco 自带 JBR
#   BUILD_MODE      debug / release，默认 debug
#
# 用法：
#   bash scripts/build-harmony.sh
#   DEVECO_HOME="/d/DevEco Studio" bash scripts/build-harmony.sh

set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

DEVECO_HOME="${DEVECO_HOME:-C:/Program Files/Huawei/DevEco Studio}"
BUILD_MODE="${BUILD_MODE:-debug}"
NODE_BIN="$DEVECO_HOME/tools/node/node.exe"
HVIGOR_BIN="$DEVECO_HOME/tools/hvigor/bin/hvigorw.js"
SDK_HOME="$DEVECO_HOME/sdk"
JBR_HOME="${JAVA_HOME:-$DEVECO_HOME/jbr}"

if [ ! -f "$NODE_BIN" ]; then
  echo "未找到 DevEco Node：$NODE_BIN" >&2
  echo "请安装 DevEco Studio，或设置 DEVECO_HOME 指向安装目录。" >&2
  exit 2
fi
if [ ! -f "$HVIGOR_BIN" ]; then
  echo "未找到 DevEco hvigor：$HVIGOR_BIN" >&2
  exit 2
fi
if [ ! -d "$SDK_HOME/default" ]; then
  echo "未找到 HarmonyOS SDK：$SDK_HOME/default" >&2
  echo "请在 DevEco Studio → SDK Manager 中安装 HarmonyOS SDK。" >&2
  exit 2
fi
if [ ! -x "$JBR_HOME/bin/java" ] && [ ! -f "$JBR_HOME/bin/java.exe" ]; then
  echo "未找到 Java：$JBR_HOME/bin/java" >&2
  exit 2
fi

export DEVECO_SDK_HOME="$SDK_HOME"
export JAVA_HOME="$JBR_HOME"
JBR_UNIX="$JBR_HOME"
if command -v cygpath >/dev/null 2>&1; then
  JBR_UNIX="$(cygpath -u "$JBR_HOME")"
fi
export PATH="$JBR_UNIX/bin:$PATH"

echo ">> DevEco: $DEVECO_HOME"
echo ">> SDK: $SDK_HOME/default"
echo ">> product: default（HarmonyOS，API 26）"
echo ">> buildMode: $BUILD_MODE"

# ArkWeb 页面依赖 rawfile 里的 web 构建产物；缺失时先构建一份（已有则复用）
if [ ! -f "entry/src/main/resources/rawfile/web/index.html" ]; then
  echo ">> 缺少 rawfile/web，先构建 web 产物…"
  bash scripts/prepare-web-assets.sh
fi

"$NODE_BIN" "$HVIGOR_BIN" \
  --mode module \
  -p product=default \
  -p module=entry@default \
  -p buildMode="$BUILD_MODE" \
  assembleHap \
  --no-daemon

HAP_DIR="entry/build/default/outputs/default"
SIGNED="$HAP_DIR/entry-default-signed.hap"
UNSIGNED="$HAP_DIR/entry-default-unsigned.hap"
if [ -f "$SIGNED" ]; then
  echo ">> HAP（已签名）: $SIGNED"
  ls -lh "$SIGNED"
elif [ -f "$UNSIGNED" ]; then
  echo ">> HAP（未签名）: $UNSIGNED"
  echo ">> 安装到真机前请在 DevEco Studio 配置自动签名；命令行只能产出未签名包。"
  ls -lh "$UNSIGNED"
else
  echo "构建结束但未找到 HAP：$HAP_DIR" >&2
  exit 1
fi
