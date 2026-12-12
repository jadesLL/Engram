#!/usr/bin/env bash

# 通过无线调试（hdc tconn）或 USB 把调试版 HAP 覆盖安装到鸿蒙真机，
# 全程使用 `hdc install -r`，绝不卸载，保留全部已同步文件、数据库与增量游标。
#
# 支持两种 Debug 签名来源（严禁将任何证书/密钥/signingConfigs 提交进仓库）：
#   1) DevEco Studio 已在本地配置好「Automatically generate signature」（会直接产出
#      entry/build/default/outputs/default/entry-default-signed.hap，且 profile 为 debug）；
#   2) 仓库外 Debug 签名材料（不改动 build-profile.json5）：
#      HARMONY_DEBUG_CERT     （默认 ~/engram-debug.cer）
#      HARMONY_DEBUG_PROFILE  （默认 ~/engram-debug.p7b，需包含真机 UDID）
#      HARMONY_DEBUG_KEYSTORE （默认 ~/engram.p12）
#      HARMONY_KEY_ALIAS      （默认 engram）
#      密码读取自 HARMONY_DEBUG_KEYSTORE_PWD / HARMONY_KEYSTORE_PWD 或 ~/.engram/harmony-sign.env
#
# 用法：
#   bash scripts/install-harmony-wireless.sh --udid
#   bash scripts/install-harmony-wireless.sh --connect 192.168.1.100:38521
#   bash scripts/install-harmony-wireless.sh 192.168.1.100:38521
#   bash scripts/install-harmony-wireless.sh -t 192.168.1.100:38521 --no-build

set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

DEVECO_HOME="${DEVECO_HOME:-C:/Program Files/Huawei/DevEco Studio}"
SDK_HOME="$DEVECO_HOME/sdk"
JBR_HOME="${JAVA_HOME:-$DEVECO_HOME/jbr}"
SIGN_TOOL="$SDK_HOME/default/openharmony/toolchains/lib/hap-sign-tool.jar"

DEBUG_CERT="${HARMONY_DEBUG_CERT:-$HOME/engram-debug.cer}"
DEBUG_PROFILE="${HARMONY_DEBUG_PROFILE:-$HOME/engram-debug.p7b}"
DEBUG_KEYSTORE="${HARMONY_DEBUG_KEYSTORE:-$HOME/engram.p12}"
KEY_ALIAS="${HARMONY_DEBUG_KEY_ALIAS:-${HARMONY_KEY_ALIAS:-engram}}"
COMPATIBLE_VERSION="${HARMONY_COMPATIBLE_VERSION:-26}"
SIGN_ENV="${HARMONY_SIGN_ENV:-$HOME/.engram/harmony-sign.env}"

CONNECT_ADDR=""
TARGET_KEY=""
HAP_PATH=""
NO_BUILD=0
NO_START=0
PRINT_UDID=0
ALLOW_RELEASE=0

usage() {
  cat <<'EOF'
用法:
  install-harmony-wireless.sh [选项] [IP:端口]

选项:
  --connect <IP:端口>   先执行 hdc tconn 连接无线调试设备（也可直接传位置参数 IP:端口）
  -t, --target <key>    指定 hdc 设备标识（多台设备或同时开着模拟器时必填）
  --hap <路径>          直接安装指定的已签名 .hap，跳过构建与签名
  --no-build            跳过 build-harmony.sh 编译，直接使用现有产物
  --no-start            安装后不自动拉起 EntryAbility
  --udid                连接后读取并打印设备 64 位 UDID（供 AGC 添加调试设备），不执行安装
  --allow-release       允许安装 Release Profile 签名的 HAP（默认拦截，真机通常无法直装 Release 包）
  -h, --help            显示帮助

说明:
  - 始终使用 `hdc install -r` 覆盖安装，保留本机 filesDir/engram/brain、engram.db 与 syncCursor。
  - 若手机上当前装的是 AGC 内部测试版（Release 签名），第一次切到本地 Debug 签名时因证书指纹不同
    不能直接覆盖，需手动卸载旧包一次；此后同一套 Debug 签名均可无限次保留数据无线覆盖升级。
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --connect)
      [ "$#" -ge 2 ] || { echo "[FAIL] --connect 需要参数 <IP:端口>" >&2; exit 2; }
      CONNECT_ADDR="$2"
      shift 2
      ;;
    -t|--target)
      [ "$#" -ge 2 ] || { echo "[FAIL] $1 需要设备标识" >&2; exit 2; }
      TARGET_KEY="$2"
      shift 2
      ;;
    --hap)
      [ "$#" -ge 2 ] || { echo "[FAIL] --hap 需要 .hap 文件路径" >&2; exit 2; }
      HAP_PATH="$2"
      shift 2
      ;;
    --no-build)
      NO_BUILD=1
      shift
      ;;
    --no-start)
      NO_START=1
      shift
      ;;
    --udid)
      PRINT_UDID=1
      shift
      ;;
    --allow-release)
      ALLOW_RELEASE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "[FAIL] 未知参数：$1" >&2
      usage
      exit 2
      ;;
    *)
      if [ -z "$CONNECT_ADDR" ]; then
        CONNECT_ADDR="$1"
      else
        echo "[FAIL] 多余参数：$1" >&2
        usage
        exit 2
      fi
      shift
      ;;
  esac
done

find_hdc() {
  local candidate="$SDK_HOME/default/openharmony/toolchains/hdc.exe"
  if [ -f "$candidate" ]; then
    echo "$candidate"
    return 0
  fi
  candidate="$SDK_HOME/default/openharmony/toolchains/hdc"
  if [ -x "$candidate" ]; then
    echo "$candidate"
    return 0
  fi
  if command -v hdc >/dev/null 2>&1; then
    command -v hdc
    return 0
  fi
  return 1
}

to_native_path() {
  local p="$1"
  if command -v cygpath >/dev/null 2>&1; then
    cygpath -w "$p"
  else
    echo "$p"
  fi
}

find_java() {
  local j="$JBR_HOME/bin/java.exe"
  if [ -x "$j" ] || [ -f "$j" ]; then
    echo "$j"
    return 0
  fi
  j="$JBR_HOME/bin/java"
  if [ -x "$j" ]; then
    echo "$j"
    return 0
  fi
  if command -v java >/dev/null 2>&1; then
    command -v java
    return 0
  fi
  return 1
}

inspect_profile_type() {
  local hap_file="$1"
  local java_bin="$2"
  if [ ! -f "$SIGN_TOOL" ] || [ -z "$java_bin" ]; then
    echo "unknown"
    return 0
  fi
  local tmp_dir tmp_cer tmp_p7b out
  tmp_dir="$(mktemp -d)"
  tmp_cer="$tmp_dir/cert.cer"
  tmp_p7b="$tmp_dir/profile.p7b"
  out="$("$java_bin" -jar "$(to_native_path "$SIGN_TOOL")" verify-app \
    -inFile "$(to_native_path "$hap_file")" \
    -outCertChain "$(to_native_path "$tmp_cer")" \
    -outProfile "$(to_native_path "$tmp_p7b")" 2>&1 || true)"
  rm -rf "$tmp_dir"
  if printf '%s\n' "$out" | grep -qi 'profile type is:[[:space:]]*debug'; then
    echo "debug"
  elif printf '%s\n' "$out" | grep -qi 'profile type is:[[:space:]]*release'; then
    echo "release"
  else
    echo "unknown"
  fi
}

HDC_BIN="$(find_hdc || true)"
if [ -z "$HDC_BIN" ]; then
  echo "[FAIL] 未找到 hdc 工具（检查 $SDK_HOME/default/openharmony/toolchains/hdc.exe）。" >&2
  exit 2
fi

if [ -n "$CONNECT_ADDR" ]; then
  echo ">> 无线连接：$CONNECT_ADDR"
  "$HDC_BIN" tconn "$CONNECT_ADDR"
  if [ -z "$TARGET_KEY" ]; then
    TARGET_KEY="$CONNECT_ADDR"
  fi
fi

list_targets() {
  "$HDC_BIN" list targets 2>/dev/null | tr -d '\r' | grep -v '^\[Empty\]$' | grep -v '^[[:space:]]*$' || true
}

TARGET_ARGS=()
if [ -n "$TARGET_KEY" ]; then
  TARGET_ARGS=(-t "$TARGET_KEY")
else
  TARGETS="$(list_targets)"
  TARGET_COUNT="$(printf '%s\n' "$TARGETS" | grep -c '[^[:space:]]' || true)"
  if [ "$TARGET_COUNT" -eq 0 ]; then
    cat >&2 <<'EOF'
[FAIL] 当前没有已连接的鸿蒙设备。
请先在手机「设置 → 开发者选项 → 无线调试」开启开关，并传入 IP:端口：
  bash scripts/install-harmony-wireless.sh <手机IP>:<端口>
EOF
    exit 2
  elif [ "$TARGET_COUNT" -gt 1 ]; then
    echo "[FAIL] 检测到多台设备/模拟器，请用 -t <设备标识> 指定目标真机：" >&2
    printf '%s\n' "$TARGETS" | sed 's/^/  /' >&2
    exit 2
  fi
  TARGET_KEY="$TARGETS"
  TARGET_ARGS=(-t "$TARGET_KEY")
fi

echo ">> 目标设备：$TARGET_KEY"

if [ "$PRINT_UDID" -eq 1 ]; then
  echo ">> 设备 UDID："
  "$HDC_BIN" "${TARGET_ARGS[@]}" shell bm get --udid
  exit 0
fi

JAVA_BIN="$(find_java || true)"
HAP_DIR="entry/build/default/outputs/default"
UNSIGNED_HAP="$HAP_DIR/entry-default-unsigned.hap"
AUTO_SIGNED_HAP="$HAP_DIR/entry-default-signed.hap"
DEBUG_SIGNED_HAP="$HAP_DIR/entry-default-debug-signed.hap"

if [ -z "$HAP_PATH" ]; then
  if [ "$NO_BUILD" -eq 0 ]; then
    BUILD_MODE=debug bash scripts/build-harmony.sh
  fi

  # 优先采用本地 DevEco 自动签名刚产出的 debug signed HAP（避免误拾取 build-harmony-release.sh 留下的 release 包）。
  if [ -f "$AUTO_SIGNED_HAP" ] && { [ ! -f "$UNSIGNED_HAP" ] || [ ! "$UNSIGNED_HAP" -nt "$AUTO_SIGNED_HAP" ]; }; then
    auto_type="$(inspect_profile_type "$AUTO_SIGNED_HAP" "$JAVA_BIN")"
    if [ "$auto_type" = "debug" ]; then
      HAP_PATH="$AUTO_SIGNED_HAP"
    fi
  fi

  if [ -z "$HAP_PATH" ]; then
    if [ ! -f "$UNSIGNED_HAP" ]; then
      echo "[FAIL] 未找到未签名包 $UNSIGNED_HAP，请先去掉 --no-build 重试。" >&2
      exit 2
    fi
    if [ -f "$SIGN_ENV" ]; then
      set -a
      # shellcheck disable=SC1090
      . "$SIGN_ENV"
      set +a
    fi
    KS_PWD="${HARMONY_DEBUG_KEYSTORE_PWD:-${HARMONY_KEYSTORE_PWD:-}}"
    KEY_PWD="${HARMONY_DEBUG_KEY_PWD:-${HARMONY_KEY_PWD:-$KS_PWD}}"
    if [ -f "$DEBUG_CERT" ] && [ -f "$DEBUG_PROFILE" ] && [ -f "$DEBUG_KEYSTORE" ] && [ -n "$KS_PWD" ] && [ -n "$JAVA_BIN" ] && [ -f "$SIGN_TOOL" ]; then
      echo ">> 使用仓库外 Debug 签名材料签名：$DEBUG_SIGNED_HAP"
      rm -f "$DEBUG_SIGNED_HAP"
      "$JAVA_BIN" -jar "$(to_native_path "$SIGN_TOOL")" sign-app \
        -mode localSign \
        -keyAlias "$KEY_ALIAS" \
        -appCertFile "$(to_native_path "$DEBUG_CERT")" \
        -profileFile "$(to_native_path "$DEBUG_PROFILE")" \
        -inFile "$(to_native_path "$UNSIGNED_HAP")" \
        -outFile "$(to_native_path "$DEBUG_SIGNED_HAP")" \
        -signAlg SHA256withECDSA \
        -keystoreFile "$(to_native_path "$DEBUG_KEYSTORE")" \
        -keystorePwd "$KS_PWD" \
        -keyPwd "$KEY_PWD" \
        -compatibleVersion "$COMPATIBLE_VERSION" \
        -signCode 1
      HAP_PATH="$DEBUG_SIGNED_HAP"
    else
      cat >&2 <<MSG
[FAIL] 未找到可用的 Debug 签名配置，无法安装到真机：
  - 本脚本不会自动读取 Release 证书（真机通常拒绝直装 Release 签名包）。
请选择以下任一方式准备 Debug 签名（均不会将密钥/配置提交入库）：
  方式 A（最省事）：用 DevEco Studio 26.0.1 打开 main/harmony/，
    进入 File → Project Structure → Signing Configs 登录华为账号并勾选
    Automatically generate signature，然后直接点 Run（26.0.1 默认已开启
    Keep Application Data，会自动覆盖安装并保留全部已同步文件）。
  方式 B（命令行纯 Debug 签名，不改 build-profile.json5）：
    1) 运行 bash scripts/install-harmony-wireless.sh --udid 获取手机 UDID；
    2) 在 AGC「证书、APP ID 和 Profile」添加该设备并下载 Debug 证书与 Debug Profile 到：
       证书：    $DEBUG_CERT
       Profile： $DEBUG_PROFILE
       密钥库：  $DEBUG_KEYSTORE
    3) 在 $SIGN_ENV 写入签名密码（HARMONY_KEYSTORE_PWD=...）后重跑本脚本。
MSG
      exit 2
    fi
  fi
fi

if [ ! -f "$HAP_PATH" ]; then
  echo "[FAIL] 找不到待安装的 HAP：$HAP_PATH" >&2
  exit 2
fi

PROFILE_TYPE="$(inspect_profile_type "$HAP_PATH" "$JAVA_BIN")"
echo ">> 待安装 HAP：$HAP_PATH（profile=$PROFILE_TYPE）"
if [ "$PROFILE_TYPE" = "release" ] && [ "$ALLOW_RELEASE" -ne 1 ]; then
  cat >&2 <<'EOF'
[FAIL] 检测到该 HAP 使用 Release Profile 签名，已阻止安装。
原因：HarmonyOS 真机一般不允许通过 hdc 直接安装 Release 签名包（会报 9568322）。
请使用 Debug 签名 HAP，或仅在明确用于模拟器等场景时附加 --allow-release。
EOF
  exit 2
fi

echo ">> 覆盖安装（hdc install -r，保留沙箱文件、数据库与增量游标）…"
set +e
INSTALL_OUT="$("$HDC_BIN" "${TARGET_ARGS[@]}" install -r "$(to_native_path "$HAP_PATH")" 2>&1)"
INSTALL_RC=$?
set -e
printf '%s\n' "$INSTALL_OUT"

if [ "$INSTALL_RC" -ne 0 ] || printf '%s\n' "$INSTALL_OUT" | grep -qiE '(^|[[:space:]:])(error:|failed|9568322|inconsistent)'; then
  if printf '%s\n' "$INSTALL_OUT" | grep -qiE 'inconsistent|9568322|signature'; then
    cat >&2 <<'EOF'
[提示] 若你手机上当前装的是「AGC 内部测试版（Release 签名）」或另一套证书签出的包：
  1. 不同签名之间系统禁止直接覆盖，仅第一次切换时需手动在手机上卸载旧版再重跑本脚本；
  2. 卸载会清空本机离线文件，member / hub 模式可先确保内容已同步回中枢，local 模式先在设置做整库备份；
  3. 之后保持同一套 Debug 签名覆盖安装（hdc install -r 或 DevEco Keep Application Data），
     全部已同步文件与增量游标都会完整保留。
EOF
  fi
  exit 1
fi

if [ "$NO_START" -eq 0 ]; then
  echo ">> 启动应用 com.engram.app/EntryAbility…"
  "$HDC_BIN" "${TARGET_ARGS[@]}" shell aa start -a EntryAbility -b com.engram.app
fi

echo ">> 完成：已覆盖安装并保留全部应用数据。"
