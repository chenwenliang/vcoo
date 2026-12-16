#!/bin/sh
# 浏览器测试专用的一套独立服务（2026-10-10 用户确认，ISS-031 ⑤ 事故后改）：
# 独立数据库 vco_e2e、API 8800、处理程序、网站 8810、管理后台 8820（F18.1）、本机假 SMTP 8840–8842（F18.6）、安装包文件夹（F18.7）、测试用插件 apps/extension/dist-e2e，全部为模拟模型。
# 不停止、不切换开发服务（API 8700、网站 8710、数据库 vco），用户体验期间也可以运行。
# 用法：scripts/e2e-stack.sh up | down | restart-api | stop-api | start-api | crash-worker | start-worker
ROOT=$(cd "$(dirname "$0")/.." && pwd)
RUN="$ROOT/.dev-logs/e2e"
API_PORT=8800
WEB_PORT=8810
ADMIN_PORT=8820
DB_NAME=vco_e2e
export VCO_DATABASE_URL="postgresql+psycopg://vco:vco-dev-only@127.0.0.1:5432/$DB_NAME"
export VCO_WEB_ORIGIN="http://127.0.0.1:$WEB_PORT"
export VCO_API_ORIGIN="http://127.0.0.1:$API_PORT"
export VCO_ADMIN_ORIGIN="http://127.0.0.1:$ADMIN_PORT"
export VCO_FAKE_MODEL_PROVIDER=1
# 浏览器测试从同一本机地址注册 / 登录几百次：放宽按来源的次数限制（F04.9；限制本身由后台测试覆盖）
export VCO_REGISTER_PER_IP_HOUR=100000
export VCO_CAPTCHA_PER_IP_HOUR=100000
export VCO_LOGIN_FAIL_PER_IP_HOUR=100000
export VCO_RESET_PER_IP_HOUR=100000  # F04.10 找回密码
export VCO_ADMIN_LOGIN_FAIL_PER_IP_HOUR=100000  # F18.1 后台登录
export VCO_PROFILE_TEST_PER_USER_HOUR=100000  # A2 测试连接每人每小时次数：浏览器测试共用固定账户，整套跑下来会超过
# 用量与费用（F18.5）：“获取最新价格”改读本机假页面（tests/e2e/admin_f18_5.spec.ts 在 8830 上提供，内容是 2026-10-22 保存的官网样本），不访问真实官网
export VCO_PRICE_PAGES_BASE="http://127.0.0.1:8830"
# 配置管理（F18.6）：测试信与后台保存的 SMTP 发到本机假 SMTP 服务（模拟）：8840 不加密、8841 STARTTLS、8842 SSL/TLS，
# 证书由本机临时测试 CA 签发（services/backend/tests/smtp_stub.py）；后端检查证书时信任这个 CA（Q1）。没在后台保存时仍是本机收件箱
SMTP_PORT=8840
export VCO_SMTP_CA_FILE="$RUN/smtp/ca.pem"
export VCO_MAIL_HOST_ALLOWLIST="localhost,127.0.0.1"  # 本机假 SMTP：公共实例上发信服务器的内网检查放行（PLAN-015-v1-C2 Q8）
# 录音路径（F07.3）的临时声音与开发服务分开存放
export VCO_AUDIO_DIR="$RUN/audio"
# 发布管理（F18.7）的安装包文件夹与开发服务分开（测试库 vco_e2e 一直保留，这个文件夹也一直保留）
export VCO_RELEASE_DIR="$RUN/releases"
# 开发版插件过旧提示（F16.5）：读测试用插件目录的构建编号
export VCO_EXTENSION_DEV_DIST="../../apps/extension/dist-e2e"
mkdir -p "$RUN"

stop_pid() {
  # 连同子进程一起停止（macOS 上 .venv/bin/python 会再启动一个子进程）
  if [ -f "$RUN/$1.pid" ]; then
    pid=$(cat "$RUN/$1.pid")
    pkill -P "$pid" 2>/dev/null
    kill "$pid" 2>/dev/null
  fi
  rm -f "$RUN/$1.pid"
}

wait_url() {
  for i in $(seq 1 60); do curl -sf "$1" >/dev/null && return 0; sleep 0.5; done
  echo "测试服务未能启动：$1"; return 1
}

start_api() {
  cd "$ROOT/services/backend" || exit 1
  nohup .venv/bin/uvicorn vco.api.main:app --host 127.0.0.1 --port $API_PORT >> "$RUN/api.log" 2>&1 < /dev/null &
  echo $! > "$RUN/api.pid"
  wait_url "http://127.0.0.1:$API_PORT/api/v1/health"
}

start_smtp() {
  (cd "$ROOT/services/backend" && nohup .venv/bin/python tests/smtp_stub.py --dir "$RUN/smtp" --base-port $SMTP_PORT >> "$RUN/smtp.log" 2>&1 < /dev/null & echo $! > "$RUN/smtp.pid")
  for i in $(seq 1 40); do [ -f "$RUN/smtp/ca.pem" ] && nc -z 127.0.0.1 $((SMTP_PORT + 2)) 2>/dev/null && return 0; sleep 0.25; done
  echo "本机假 SMTP 服务未能启动，见 $RUN/smtp.log"; return 1
}

start_worker() {
  (cd "$ROOT/services/backend" && nohup .venv/bin/python -m vco.worker.main >> "$RUN/worker.log" 2>&1 < /dev/null & echo $! > "$RUN/worker.pid")
}

case "$1" in
  up)
    "$0" down >/dev/null 2>&1
    psql -d postgres -Atc "select 1 from pg_database where datname='$DB_NAME'" | grep -q 1 || createdb -O vco "$DB_NAME" || exit 1
    (cd "$ROOT/services/backend" && .venv/bin/alembic upgrade head >> "$RUN/migrate.log" 2>&1) || { echo "测试数据库迁移失败，见 $RUN/migrate.log"; exit 1; }
    (cd "$ROOT" && VCO_SERVER_ORIGIN="http://127.0.0.1:$WEB_PORT" VCO_EXT_OUT=dist-e2e npm run -w @vco/extension build > "$RUN/build.log" 2>&1) || { echo "测试用插件构建失败，见 $RUN/build.log"; exit 1; }
    rm -rf "$RUN/smtp"
    start_smtp || exit 1
    start_api || exit 1
    start_worker
    (cd "$ROOT/apps/web" && VCO_WEB_PORT=$WEB_PORT VITE_VCO_EXTENSION_IDS=$(cat "$ROOT/apps/extension/dev-extension-id.txt") nohup "$ROOT/node_modules/.bin/vite" >> "$RUN/web.log" 2>&1 < /dev/null & echo $! > "$RUN/web.pid")
    wait_url "http://127.0.0.1:$WEB_PORT/" || exit 1
    (cd "$ROOT/apps/admin" && VCO_ADMIN_PORT=$ADMIN_PORT nohup "$ROOT/node_modules/.bin/vite" >> "$RUN/admin.log" 2>&1 < /dev/null & echo $! > "$RUN/admin.pid")
    wait_url "http://127.0.0.1:$ADMIN_PORT/" || exit 1
    curl -sf "http://127.0.0.1:$API_PORT/api/v1/health" | grep -q '"simulated":true' || { echo "测试服务不是模拟模式"; exit 1; }
    echo "测试服务已启动：网站 ${WEB_PORT}，管理后台 ${ADMIN_PORT}，API ${API_PORT}，数据库 ${DB_NAME}（模拟模型）"
    ;;
  down)
    stop_pid admin; stop_pid web; stop_pid worker; stop_pid api; stop_pid smtp
    ;;
  restart-api)
    # 仅测试：模拟服务中断——停掉测试 API 几秒后重启（开发服务不受影响）
    stop_pid api; sleep 4; start_api
    ;;
  stop-api)
    # 仅测试（M4.11 故障注入）：停掉测试 API，直到 start-api（模拟插件连不上服务）
    stop_pid api
    ;;
  start-api)
    start_api
    ;;
  crash-worker)
    # 仅测试（M4.11 故障注入）：强行结束测试处理程序（kill -9，相当于崩溃，来不及收尾），直到 start-worker
    if [ -f "$RUN/worker.pid" ]; then
      pid=$(cat "$RUN/worker.pid")
      pkill -9 -P "$pid" 2>/dev/null
      kill -9 "$pid" 2>/dev/null
    fi
    rm -f "$RUN/worker.pid"
    ;;
  start-worker)
    start_worker
    ;;
  *)
    echo "用法：$0 up | down | restart-api | stop-api | start-api | crash-worker | start-worker"; exit 2
    ;;
esac
