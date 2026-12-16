#!/bin/sh
# 本机开发：启动 API（8700，真实模型连接）、后台处理程序、网站（8710）、管理后台（8720，F18.1）。浏览器测试用 scripts/e2e.sh（独立的测试服务 8800 / 8810 / 数据库 vco_e2e，不影响这里的服务）。依赖本机 PostgreSQL（brew services start postgresql@17）。
# 停止：Ctrl+C。日志在 .dev-logs/。
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
node "$ROOT/scripts/check-node.mjs"  # Node 版本不对不启动（PLAN-015-v1-B2）
mkdir -p "$ROOT/.dev-logs"
pg_isready -h 127.0.0.1 -p 5432 >/dev/null || { echo "PostgreSQL 未运行：brew services start postgresql@17"; exit 1; }
cd "$ROOT/services/backend"
.venv/bin/alembic upgrade head
.venv/bin/uvicorn vco.api.main:app --host 127.0.0.1 --port 8700 > "$ROOT/.dev-logs/api.log" 2>&1 &
API=$!
.venv/bin/python -m vco.worker.main > "$ROOT/.dev-logs/worker.log" 2>&1 &
WORKER=$!
cd "$ROOT/apps/web"
VITE_VCO_EXTENSION_IDS=$(cat "$ROOT/apps/extension/dev-extension-id.txt") npx vite > "$ROOT/.dev-logs/web.log" 2>&1 &
WEB=$!
cd "$ROOT/apps/admin"
npx vite > "$ROOT/.dev-logs/admin.log" 2>&1 &
ADMIN=$!
trap 'kill $API $WORKER $WEB $ADMIN 2>/dev/null' INT TERM EXIT
echo "API http://127.0.0.1:8700 · 网站 http://127.0.0.1:8710 · 管理后台 http://127.0.0.1:8720 · 插件 apps/extension/dist（先 npm run -w @vco/extension build）"
wait
