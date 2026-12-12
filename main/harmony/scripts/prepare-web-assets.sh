#!/usr/bin/env bash

# 构建 ArkWeb 用的 web 产物并复制进 rawfile。
#
# 鸿蒙端复用 main/web 的同一份源码，但路由必须是 hash 模式：
# 自定义 scheme（engram://app/）下 history API 会抛 DOMException，白屏。
# 服务端 / 安卓 / 桌面仍用 history 路由，不受影响（只在本次构建设置 VITE_ROUTER_HASH=1）。
#
# 用法：
#   bash scripts/prepare-web-assets.sh            # 构建并复制
#   SKIP_BUILD=1 bash scripts/prepare-web-assets.sh  # 复用 main/web/dist，只复制

set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

WEB_DIR="../../web"
ASSET_DIR="entry/src/main/resources/rawfile/web"

if [ "${SKIP_BUILD:-0}" != "1" ]; then
  echo ">> 构建 web（hash 路由）…"
  (
    cd "$WEB_DIR"
    # 本机 esbuild 压缩阶段会因临时文件删除被占（Access denied）失败；
    # 关掉 minify + 跳过 esnext 转译可稳定出包，体积略大但功能一致。
    VITE_ROUTER_HASH=1 node node_modules/vite/bin/vite.js build --minify false --target esnext
  )
fi

if [ ! -f "$WEB_DIR/dist/index.html" ]; then
  echo "[FAIL] 未找到 $WEB_DIR/dist/index.html，请先构建 web 产物。" >&2
  exit 2
fi

echo ">> 复制到 $ASSET_DIR"
rm -rf "$ASSET_DIR"
mkdir -p "$ASSET_DIR"
cp -r "$WEB_DIR/dist/." "$ASSET_DIR/"

echo ">> 完成：$(find "$ASSET_DIR" -type f | wc -l) 个文件，$(du -sh "$ASSET_DIR" | cut -f1)"
