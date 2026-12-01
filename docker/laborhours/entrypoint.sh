#!/bin/sh
# LaborHours 工作台容器入口：依赖按 lock 文件安装，源码每次启动重新构建，
# 因此"仓库更新"只需重启容器，无需重建镜像。
set -e

cd /app

PNPM_VERSION="${PNPM_VERSION:-10.21.0}"
if ! command -v pnpm >/dev/null 2>&1; then
  echo "[laborhours] installing pnpm ${PNPM_VERSION}"
  npm config set registry "${NPM_REGISTRY:-https://registry.npmmirror.com}" >/dev/null 2>&1 || true
  npm install --global "pnpm@${PNPM_VERSION}" >/dev/null 2>&1
fi

STAMP=/app/node_modules/.laborhours-lock
LOCK_SUM="$(md5sum /app/pnpm-lock.yaml | cut -d' ' -f1)"
if [ ! -d /app/node_modules ] || [ "$(cat "$STAMP" 2>/dev/null)" != "$LOCK_SUM" ]; then
  echo "[laborhours] installing dependencies (lock changed or first run)"
  pnpm install --frozen-lockfile --ignore-scripts --store-dir "${PNPM_STORE:-/pnpm-store}"
  printf '%s' "$LOCK_SUM" > "$STAMP"
fi

echo "[laborhours] building the workbench"
cd /app/workbench
../node_modules/.bin/umi setup
../node_modules/.bin/umi build

echo "[laborhours] serving on ${GSXT_WORKBENCH_HOST:-0.0.0.0}:${GSXT_WORKBENCH_PORT:-9014}"
exec node serve.cjs