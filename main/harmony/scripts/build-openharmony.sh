#!/usr/bin/env bash

# 用本机 OpenHarmony 5.0（API 12）SDK 编译验证鸿蒙 HAP。
# 正式构建请在 DevEco Studio 用 HarmonyOS SDK + 自动签名，本脚本只做编译门禁。
#
# 依赖：
#   - SDK 目录形如 <sdk>/12/{ets,js,native,previewer,toolchains}
#   - @ohos/hvigor 5.19.x 与 @ohos/hvigor-ohos-plugin 5.19.x
#   - JDK 17/21（在 PATH 或 JAVA_HOME）
#
# 用法：
#   OHOS_BASE_SDK_HOME=/c/HarmonyOS/sdk \
#   JAVA_HOME=/c/.../jdk-21 \
#   HVIGOR_BIN=/c/HarmonyOS/tools/hvigor/node_modules/@ohos/hvigor/bin/hvigor.js \
#   bash scripts/build-openharmony.sh

set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

SDK_HOME="${OHOS_BASE_SDK_HOME:-}"
JAVA_HOME="${JAVA_HOME:-}"
HVIGOR_BIN="${HVIGOR_BIN:-}"
NODE_BIN="${NODE_BIN:-node}"

if [ -z "$SDK_HOME" ]; then
  echo "请设置 OHOS_BASE_SDK_HOME（形如 <sdk>/12/{ets,js,native,previewer,toolchains}）。" >&2
  exit 2
fi
if [ -z "$HVIGOR_BIN" ]; then
  echo "请设置 HVIGOR_BIN 指向 @ohos/hvigor/bin/hvigor.js。" >&2
  exit 2
fi

if [ ! -d "$SDK_HOME/12/ets" ]; then
  echo "未找到 OpenHarmony SDK：$SDK_HOME/12/ets" >&2
  echo "请设置 OHOS_BASE_SDK_HOME 指向含 12/{ets,js,native,previewer,toolchains} 的目录。" >&2
  exit 2
fi

if [ ! -f "$HVIGOR_BIN" ]; then
  echo "未找到 hvigor：$HVIGOR_BIN" >&2
  echo "请设置 HVIGOR_BIN 指向 @ohos/hvigor/bin/hvigor.js。" >&2
  exit 2
fi

if ! command -v "$NODE_BIN" >/dev/null 2>&1; then
  echo "未找到 node；请把 Node.js 加入 PATH 或设置 NODE_BIN。" >&2
  exit 2
fi

if ! command -v java >/dev/null 2>&1; then
  if [ -z "$JAVA_HOME" ]; then
    echo "未找到 java；请设置 JAVA_HOME 或把 JDK 加入 PATH。" >&2
    exit 2
  fi
  JAVA_HOME_UNIX="$JAVA_HOME"
  if command -v cygpath >/dev/null 2>&1; then
    JAVA_HOME_UNIX="$(cygpath -u "$JAVA_HOME")"
  fi
  if [ -x "$JAVA_HOME_UNIX/bin/java" ] || [ -x "$JAVA_HOME_UNIX/bin/java.exe" ]; then
    export PATH="$JAVA_HOME_UNIX/bin:$PATH"
  else
    echo "JAVA_HOME 下未找到 java：$JAVA_HOME" >&2
    exit 2
  fi
fi

export OHOS_BASE_SDK_HOME="$SDK_HOME"
export NODE_HOME="${NODE_HOME:-$(dirname "$(command -v "$NODE_BIN")")}"

echo ">> SDK: $OHOS_BASE_SDK_HOME"
echo ">> hvigor: $HVIGOR_BIN"
echo ">> product: open-verify（OpenHarmony API 12，未签名）"

"$NODE_BIN" "$HVIGOR_BIN" \
  --mode module \
  -p product=open-verify \
  -p module=entry@default \
  -p buildMode=debug \
  assembleHap \
  --no-daemon

HAP="entry/build/open-verify/outputs/default/entry-default-unsigned.hap"
if [ ! -f "$HAP" ]; then
  echo "构建结束但未找到产物：$HAP" >&2
  exit 1
fi

echo ">> HAP: $HAP"
ls -lh "$HAP"
