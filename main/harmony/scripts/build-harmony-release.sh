#!/usr/bin/env bash

# 构建用于华为应用市场（AGC）内部测试的 release HAP。
# 前提：build-profile.json5 已配置 release 签名（证书 / Profile / p12），否则只能产出未签名包。
#
# 用法：
#   bash scripts/build-harmony-release.sh
#   DEVECO_HOME="/d/DevEco Studio" bash scripts/build-harmony-release.sh

set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

DEVECO_HOME="${DEVECO_HOME:-C:/Program Files/Huawei/DevEco Studio}"
NODE_BIN="$DEVECO_HOME/tools/node/node.exe"
HVIGOR_BIN="$DEVECO_HOME/tools/hvigor/bin/hvigorw.js"
SDK_HOME="$DEVECO_HOME/sdk"
JBR_HOME="${JAVA_HOME:-$DEVECO_HOME/jbr}"

if [ ! -f "$NODE_BIN" ] || [ ! -f "$HVIGOR_BIN" ] || [ ! -d "$SDK_HOME/default" ]; then
  echo "DevEco Studio / HarmonyOS SDK 不完整：$DEVECO_HOME" >&2
  exit 2
fi

export DEVECO_SDK_HOME="$SDK_HOME"
export JAVA_HOME="$JBR_HOME"
JBR_UNIX="$JBR_HOME"
if command -v cygpath >/dev/null 2>&1; then
  JBR_UNIX="$(cygpath -u "$JBR_HOME")"
fi
export PATH="$JBR_UNIX/bin:$PATH"

"$NODE_BIN" "$HVIGOR_BIN" \
  --mode module \
  -p product=default \
  -p module=entry@default \
  -p buildMode=release \
  assembleHap \
  --no-daemon

HAP_DIR="entry/build/default/outputs/default"
SIGNED="$HAP_DIR/entry-default-signed.hap"
if [ ! -f "$SIGNED" ]; then
  cat >&2 <<'MSG'
[FAIL] 没有生成 signed HAP：release 签名配置缺失。
请先在 build-profile.json5 的 signingConfigs 里配置 AGC release 证书 / Profile / p12，
并在 default 产品上指定 signingConfig（步骤见 main/docs/HARMONY-RELEASE.md）。
MSG
  exit 1
fi
echo ">> AGC 可上传的 HAP：$SIGNED"
ls -lh "$SIGNED"
echo ">> 下一步：AppGallery Connect → 我的应用 → 内部测试 → 上传该 HAP。"
