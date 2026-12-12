#!/usr/bin/env bash

# 构建用于华为应用市场（AGC）内部测试的 release 安装包（HAP + 可上传的 .app）。
#
# 流程：hvigor 产出未签名 HAP 与 .app 壳 → 用 SDK 自带 hap-sign-tool 以 AGC release 证书 / Profile
# 先签 HAP，再把签好的 HAP 装回 .app 并整体签名（AGC 内部测试上传的是 .app，不是单个 HAP）。
# 签名密码不写进仓库：放在仓库外文件（默认 ~/.engram/harmony-sign.env）或用环境变量传入。
#
# 用法：
#   bash scripts/build-harmony-release.sh
#   DEVECO_HOME="/d/DevEco Studio" bash scripts/build-harmony-release.sh
#
# 可用环境变量覆盖：
#   HARMONY_CERT / HARMONY_PROFILE / HARMONY_KEYSTORE   （默认 ~/engram.cer、~/engram.p7b、~/engram.p12）
#   HARMONY_KEY_ALIAS                                   （默认 engram）
#   HARMONY_KEYSTORE_PWD / HARMONY_KEY_PWD              （签名密码；也可写进 $HARMONY_SIGN_ENV 文件）
#   HARMONY_SIGN_ENV                                    （默认 ~/.engram/harmony-sign.env）
#   HARMONY_COMPATIBLE_VERSION                          （默认 26）

set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
PROJECT_DIR="$(pwd)"

DEVECO_HOME="${DEVECO_HOME:-C:/Program Files/Huawei/DevEco Studio}"
NODE_BIN="$DEVECO_HOME/tools/node/node.exe"
HVIGOR_BIN="$DEVECO_HOME/tools/hvigor/bin/hvigorw.js"
SDK_HOME="$DEVECO_HOME/sdk"
JBR_HOME="${JAVA_HOME:-$DEVECO_HOME/jbr}"

CERT="${HARMONY_CERT:-$HOME/engram.cer}"
PROFILE="${HARMONY_PROFILE:-$HOME/engram.p7b}"
KEYSTORE="${HARMONY_KEYSTORE:-$HOME/engram.p12}"
KEY_ALIAS="${HARMONY_KEY_ALIAS:-engram}"
COMPATIBLE_VERSION="${HARMONY_COMPATIBLE_VERSION:-26}"
SIGN_ENV="${HARMONY_SIGN_ENV:-$HOME/.engram/harmony-sign.env}"
SIGN_TOOL="$SDK_HOME/default/openharmony/toolchains/lib/hap-sign-tool.jar"

if [ -f "$SIGN_ENV" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$SIGN_ENV"
  set +a
fi

if [ ! -f "$NODE_BIN" ] || [ ! -f "$HVIGOR_BIN" ] || [ ! -d "$SDK_HOME/default" ]; then
  echo "DevEco Studio / HarmonyOS SDK 不完整：$DEVECO_HOME" >&2
  exit 2
fi

if [ ! -f "$CERT" ] || [ ! -f "$PROFILE" ] || [ ! -f "$KEYSTORE" ] || [ ! -f "$SIGN_TOOL" ]; then
  cat >&2 <<MSG
[FAIL] 签名材料不完整：
  证书    $CERT
  Profile $PROFILE
  密钥库  $KEYSTORE
  签名工具 $SIGN_TOOL
按 main/docs/HARMONY-RELEASE.md §3 在 AGC 准备 .cer / .p7b / .p12。
MSG
  exit 2
fi

if [ -z "${HARMONY_KEYSTORE_PWD:-}" ]; then
  cat >&2 <<MSG
[FAIL] 缺少签名密码：请设置 HARMONY_KEYSTORE_PWD，或写进 $SIGN_ENV：
  HARMONY_KEYSTORE_PWD=...
  HARMONY_KEY_PWD=...        # 与密钥库密码相同可省略
该文件必须放在仓库外，禁止提交。
MSG
  exit 2
fi
KEY_PWD="${HARMONY_KEY_PWD:-$HARMONY_KEYSTORE_PWD}"

export DEVECO_SDK_HOME="$SDK_HOME"
export JAVA_HOME="$JBR_HOME"
JBR_UNIX="$JBR_HOME"
if command -v cygpath >/dev/null 2>&1; then
  JBR_UNIX="$(cygpath -u "$JBR_HOME")"
fi
export PATH="$JBR_UNIX/bin:$PATH"

# ArkWeb 页面依赖 rawfile 里的 web 构建产物；缺失时先构建一份（已有则复用）
if [ ! -f "entry/src/main/resources/rawfile/web/index.html" ]; then
  echo ">> 缺少 rawfile/web，先构建 web 产物…"
  bash scripts/prepare-web-assets.sh
fi

"$NODE_BIN" "$HVIGOR_BIN" \
  -p product=default \
  -p buildMode=release \
  -c properties.enableSignTask=false \
  assembleApp \
  --no-daemon

HAP_DIR="entry/build/default/outputs/default"
UNSIGNED="$HAP_DIR/entry-default-unsigned.hap"
SIGNED="$HAP_DIR/entry-default-signed.hap"
if [ ! -f "$UNSIGNED" ]; then
  echo "[FAIL] 没有生成未签名 HAP：$UNSIGNED" >&2
  exit 1
fi

JAVA_BIN="$JBR_HOME/bin/java.exe"
[ -x "$JAVA_BIN" ] || JAVA_BIN="$JBR_HOME/bin/java"

rm -f "$SIGNED"
"$JAVA_BIN" -jar "$SIGN_TOOL" sign-app \
  -mode localSign \
  -keyAlias "$KEY_ALIAS" \
  -appCertFile "$CERT" \
  -profileFile "$PROFILE" \
  -inFile "$UNSIGNED" \
  -outFile "$SIGNED" \
  -signAlg SHA256withECDSA \
  -keystoreFile "$KEYSTORE" \
  -keystorePwd "$HARMONY_KEYSTORE_PWD" \
  -keyPwd "$KEY_PWD" \
  -compatibleVersion "$COMPATIBLE_VERSION" \
  -signCode 1

"$JAVA_BIN" -jar "$SIGN_TOOL" verify-app \
  -inFile "$SIGNED" \
  -outCertChain "$HAP_DIR/signed-cert-chain.cer" \
  -outProfile "$HAP_DIR/signed-profile.p7b" >/dev/null

# AGC 内部测试上传的是 .app（App Pack），里面必须装签好名的 HAP。
APP_DIR="build/outputs/default"
UNSIGNED_APP="$APP_DIR/harmony-default-unsigned.app"
REPACK_APP="$APP_DIR/harmony-default-repacked.app"
SIGNED_APP="$APP_DIR/harmony-default-signed.app"
WORK_DIR="$APP_DIR/.app-pack"
PACK_ZIP="$APP_DIR/.app-pack.zip"
TAR_BIN="${TAR_BIN:-/c/Windows/System32/tar.exe}"
[ -x "$TAR_BIN" ] || TAR_BIN="tar"

if [ ! -f "$UNSIGNED_APP" ]; then
  echo "[FAIL] 没有生成未签名 App Pack：$UNSIGNED_APP" >&2
  exit 1
fi

rm -rf "$WORK_DIR" "$PACK_ZIP" "$REPACK_APP" "$SIGNED_APP"
mkdir -p "$WORK_DIR"
( cd "$WORK_DIR" && unzip -q "$PROJECT_DIR/$UNSIGNED_APP" )
cp "$SIGNED" "$WORK_DIR/entry-default.hap"
( cd "$WORK_DIR" && "$TAR_BIN" -a -cf "$PROJECT_DIR/$PACK_ZIP" entry-default.hap pack.info pac.json )
mv "$PACK_ZIP" "$REPACK_APP"

"$JAVA_BIN" -jar "$SIGN_TOOL" sign-app \
  -mode localSign \
  -keyAlias "$KEY_ALIAS" \
  -appCertFile "$CERT" \
  -profileFile "$PROFILE" \
  -inFile "$REPACK_APP" \
  -outFile "$SIGNED_APP" \
  -signAlg SHA256withECDSA \
  -keystoreFile "$KEYSTORE" \
  -keystorePwd "$HARMONY_KEYSTORE_PWD" \
  -keyPwd "$KEY_PWD"

"$JAVA_BIN" -jar "$SIGN_TOOL" verify-app \
  -inFile "$SIGNED_APP" \
  -outCertChain "$APP_DIR/signed-app-cert-chain.cer" \
  -outProfile "$APP_DIR/signed-app-profile.p7b" >/dev/null

echo ">> AGC 可上传的 HAP：$SIGNED"
ls -lh "$SIGNED"
echo ">> AGC 内部测试上传用的 APP：$SIGNED_APP"
ls -lh "$SIGNED_APP"
echo ">> 下一步：AppGallery Connect → 我的应用 → 内部测试 → 上传该 .app。"
