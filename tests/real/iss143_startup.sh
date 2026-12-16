#!/bin/sh
# PLAN-015-v1-A4 真实检查（ISS-142、ISS-143）：用 3 种有误的正式部署配置真实启动后端服务与处理程序，确认都拒绝启动、写明原因。
# 真实本机进程；不连模型服务、不动数据库数据（配置检查不通过时还没连数据库）；费用 0。
# 用法：tests/real/iss143_startup.sh <证据目录>   结果写到 <证据目录>/real/iss143_startup.json
# 跑之前先确认没有其他测试在运行（node scripts/tests-busy.mjs）。
set -u
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT_DIR=${1:?用法：tests/real/iss143_startup.sh <证据目录>}
case $OUT_DIR in /*) ;; *) OUT_DIR="$(pwd)/$OUT_DIR" ;; esac  # 下面会进入 services/backend：先换成完整路径
mkdir -p "$OUT_DIR/real"
OUT="$OUT_DIR/real/iss143_startup.json"
LOG=$(mktemp -d)
PORT=8791  # 空闲端口，不碰开发服务 8700 / 测试服务 8800
WAIT_S=30
cd "$ROOT/services/backend" || exit 1

if curl -s -o /dev/null "http://127.0.0.1:$PORT/"; then
  echo "端口 $PORT 已被占用，停下" >&2
  exit 1
fi

results=""
all_ok=1

# check <名称> <应包含的提示> <进程：api|worker> <环境变量...>
check() {
  name=$1; expect=$2; kind=$3; shift 3
  log="$LOG/$kind-$(echo "$name" | cksum | cut -d' ' -f1).log"
  if [ "$kind" = api ]; then
    env "$@" .venv/bin/uvicorn vco.api.main:app --host 127.0.0.1 --port $PORT > "$log" 2>&1 &
  else
    env "$@" .venv/bin/python -m vco.worker.main > "$log" 2>&1 &
  fi
  pid=$!
  i=0
  while kill -0 $pid 2>/dev/null && [ $i -lt $WAIT_S ]; do sleep 1; i=$((i + 1)); done
  if kill -0 $pid 2>/dev/null; then
    pkill -P $pid 2>/dev/null; kill $pid 2>/dev/null; wait $pid 2>/dev/null
    state="失败"; note="${WAIT_S} 秒后仍在运行（没有拒绝启动）"
  else
    wait $pid; code=$?
    if [ $code -ne 0 ] && grep -q "$expect" "$log"; then
      state="通过"; note="退出码 ${code}，日志含“${expect}”"
    else
      state="失败"; note="退出码 ${code}，日志没有“${expect}”"
    fi
  fi
  [ "$state" = 通过 ] || all_ok=0
  echo "$state  ${name}：$note"
  row=$(printf '{"name": "%s", "result": "%s", "note": "%s"}' "$name" "$state" "$note")
  results="${results:+$results, }$row"
}

PROD="VCO_ENV=production VCO_WEB_ORIGIN=https://vco.example.com VCO_ADMIN_ORIGIN=https://admin.vco.example.com VCO_EMAIL_MODE=off"
HTTPS_DEV="VCO_ENV=development VCO_WEB_ORIGIN=https://vco.example.com"
REL_AUDIO="$PROD VCO_AUDIO_DIR=var/audio VCO_ADMIN_INITIAL_PASSWORD=Initial-pass-1"
DEF_PASS="$PROD VCO_AUDIO_DIR=/srv/vco/audio VCO_ADMIN_INITIAL_PASSWORD=admin"

for kind in api worker; do
  label=$([ $kind = api ] && echo 后端服务 || echo 处理程序)
  # shellcheck disable=SC2086
  check "${label}：地址是 https 但漏设正式环境" "VCO_ENV=production" $kind $HTTPS_DEV
  # shellcheck disable=SC2086
  check "${label}：正式环境声音文件夹是相对路径" "VCO_AUDIO_DIR 必须是完整路径" $kind $REL_AUDIO
  # shellcheck disable=SC2086
  check "${label}：正式环境初始密码仍是 admin" "VCO_ADMIN_INITIAL_PASSWORD" $kind $DEF_PASS
done

printf '{"name": "A4：配置有误时拒绝启动（真实本机进程）", "at": "%s", "results": [%s]}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$results" > "$OUT" || all_ok=0
rm -rf "$LOG"
echo "结果：$OUT"
[ $all_ok = 1 ]
