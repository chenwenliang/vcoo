#!/bin/sh
# ISS-181 S0 压测环境（PLAN-025-v3-S0 D2）：一个限 4 核的 Linux 容器，里面是数据库、后端服务、处理程序，模拟模型 + 压测模式。
# S2（PLAN-025-v4-S2 D6）：后端进程数、处理程序数、是否经 PgBouncer、数据库连接上限可设（下面“设置”，可用同名 VCO_LOAD_* 环境变量临时改）；
# 默认按 S2 选定的组合：2 个后端进程、2 个处理程序、直连、数据库连接上限 200（S0 / S1 是各 1 个、上限 100，重现时用 VCO_LOAD_* 改回）。后端的连接池与名额设置（VCO_DB_POOL_SIZE 等）、处理程序同时在途上限（VCO_WORKER_MAX_INFLIGHT，S4 过载检查用）在调用时设了就原样传进去。
# 不碰开发服务（8700 / 数据库 vco）与浏览器测试服务（8800 / 数据库 vco_e2e）。健康检查显示 simulated:true。
# 用法：scripts/load-stack.sh up <这次测量的结果目录> | down | status | build | url（压测工具用的后端地址）
# down 删除容器与里面的全部数据（压测数据都是生成的）。
set -e
# ---- 设置（只在这里定义）----
NAME=vco-load
IMAGE=vco-load:s2b             # S2 起镜像里多装 PgBouncer；S2b 起多装剖析工具 py-spy（PLAN-025-v4-S2b D2，旧镜像 vco-load:s2 保留）
PORT=8900                 # 只在本机可访问
CPUS=4                    # S0-Q1 = A
MEMORY=${VCO_LOAD_MEMORY:-10g}  # S0-Q1 = A；临时声音的内存空间也算在里面（只为手动检查“资源不够”时临时调高）
AUDIO_TMPFS=1536m         # S0-Q2 = A（修订 1）：临时声音放内存，不写磁盘
DISK_MIN_KB=${VCO_LOAD_DISK_MIN_KB:-2097152}  # 开始前本机可用磁盘至少 2 GB（只为手动检查“磁盘不足”时临时调高）
API_PROCS=${VCO_LOAD_API_PROCS:-2}      # 后端服务进程数（uvicorn --workers）；S2 选定 2（PLAN-025-v4-S2 修订 1）
WORKERS=${VCO_LOAD_WORKERS:-2}          # 处理程序个数；S2 选定 2
PGBOUNCER=${VCO_LOAD_PGBOUNCER:-0}      # 1 = 后端与处理程序经 PgBouncer（事务模式）；推送监听、迁移直连
PGB_POOL=${VCO_LOAD_PGB_POOL:-25}       # PgBouncer 到数据库的连接数
PG_MAX_CONN=${VCO_LOAD_PG_MAX_CONN:-200}  # 数据库 max_connections；S2 选定 200（单台直连，修订 1）
TIMING=${VCO_LOAD_TIMING:-0}            # 1 = 后端记每个请求的用时、等名额时间与事件循环延迟（写到结果目录 api-timing/；S2 修订 2 查接口慢用，平时不开）
STATEMENTS=${VCO_LOAD_STATEMENTS:-0}    # 1 = 数据库按语句统计（pg_stat_statements；S2b D1 查开销用，平时不开）
PROFILE=${VCO_LOAD_PROFILE:-0}          # 1 = 容器允许采样剖析（py-spy 需要 SYS_PTRACE；S2b D2，配合 tests/load/procprofile.py，平时不开）
ITEMS=${VCO_LOAD_ITEMS:-0}              # 1 = 按秒记录工作项状态（tests/load/run.py 启动 tests/load/itemsampler.py；S2b D4 查 ISS-186，平时不开；只在这里登记，让来历文件记下）
# ----
ROOT=$(cd "$(dirname "$0")/.." && pwd)

need_docker() {
  docker info >/dev/null 2>&1 || { echo "Docker Desktop 没有运行：请先启动 Docker Desktop"; exit 1; }
  ncpu=$(docker info --format '{{.NCPU}}')
  mem=$(docker info --format '{{.MemTotal}}')
  [ "$ncpu" -ge "$CPUS" ] || { echo "Docker 可用 CPU 只有 ${ncpu} 个，需要至少 ${CPUS} 个（Docker Desktop → Settings → Resources）"; exit 1; }
  want=$(echo "$MEMORY" | sed 's/g$//')
  [ "$mem" -ge $((want * 1024 * 1024 * 1024)) ] || { echo "Docker 可用内存 $((mem / 1024 / 1024)) MB，不够容器的 ${MEMORY}（Docker Desktop → Settings → Resources）"; exit 1; }
}

build() {
  # 构建只需要依赖清单与镜像定义两个文件（不把 .venv 等整个目录送进去）
  tar -c -C "$ROOT/services/backend" pyproject.toml requirements.lock -C "$ROOT/infra/load" Dockerfile | docker build -t "$IMAGE" -
}

health() {
  curl -sf "http://127.0.0.1:$PORT/api/v1/health" 2>/dev/null
}

case "$1" in
  build)
    need_docker
    build
    ;;
  up)
    OUT="$2"
    [ -n "$OUT" ] || { echo "用法：scripts/load-stack.sh up <结果目录>"; exit 1; }
    need_docker
    if docker ps -a --format '{{.Names}}' | grep -qx "$NAME"; then echo "压测容器 ${NAME} 已存在：先 scripts/load-stack.sh down"; exit 1; fi
    if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then echo "端口 ${PORT} 已被别的程序占用（不结束它）："; lsof -nP -iTCP:"$PORT" -sTCP:LISTEN; exit 1; fi
    free=$(df -k "$ROOT" | awk 'NR==2 {print $4}')
    [ "$free" -ge "$DISK_MIN_KB" ] || { echo "本机可用磁盘 $((free / 1024)) MB，少于 $((DISK_MIN_KB / 1024)) MB，不开始"; exit 1; }
    docker image inspect "$IMAGE" >/dev/null 2>&1 || build
    mkdir -p "$OUT"
    OUT=$(cd "$OUT" && pwd)
    # 每次启动新生成的一次性密钥（容器删掉就没用了）
    master="1:$(openssl rand -base64 32)"
    token=$(openssl rand -hex 32)
    docker run -d --name "$NAME" \
      --cpus "$CPUS" --memory "$MEMORY" --memory-swap "$MEMORY" \
      --tmpfs "/audio:rw,size=$AUDIO_TMPFS" \
      $([ "$PROFILE" = 1 ] && echo --cap-add SYS_PTRACE) \
      -p "127.0.0.1:$PORT:$PORT" \
      -v "$ROOT:/repo:ro" -v "$OUT:/out" \
      -e POSTGRES_USER=vco -e POSTGRES_PASSWORD=vco-load-only -e POSTGRES_DB=vco \
      -e VCO_LOAD_PORT="$PORT" \
      -e VCO_LOAD_API_PROCS="$API_PROCS" -e VCO_LOAD_WORKERS="$WORKERS" -e VCO_LOAD_PGBOUNCER="$PGBOUNCER" -e VCO_LOAD_PGB_POOL="$PGB_POOL" -e VCO_LOAD_PG_MAX_CONN="$PG_MAX_CONN" -e VCO_LOAD_STATEMENTS="$STATEMENTS" \
      -e VCO_API_TIMING_LOG="$([ "$TIMING" = 1 ] && echo /out/api-timing)" \
      -e VCO_DB_POOL_SIZE -e VCO_DB_MAX_OVERFLOW -e VCO_DB_POOL_TIMEOUT_S -e VCO_API_DB_SLOTS -e VCO_API_DB_WAIT_S -e VCO_API_THREADS \
      -e VCO_WORKER_MAX_INFLIGHT \
      -e VCO_ENV=development \
      -e VCO_DATABASE_URL="postgresql+psycopg://vco:vco-load-only@127.0.0.1:5432/vco" \
      -e VCO_WEB_ORIGIN="http://127.0.0.1:$PORT" -e VCO_API_ORIGIN="http://127.0.0.1:$PORT" \
      -e VCO_MASTER_KEYS="$master" -e VCO_CURRENT_KEY_VERSION=1 -e VCO_TOKEN_SECRET="$token" \
      -e VCO_EMAIL_MODE=dev_outbox \
      -e VCO_AUDIO_DIR=/audio -e VCO_RELEASE_DIR=/tmp/releases \
      -e VCO_FAKE_MODEL_PROVIDER=1 \
      -e VCO_FAKE_MODEL_LOAD=/repo/tests/load/model-profile.json -e VCO_FAKE_MODEL_LOAD_LOG=/out/calls.jsonl \
      --entrypoint /repo/infra/load/entrypoint.sh "$IMAGE" >/dev/null
    i=0
    until health | grep -q '"simulated":true'; do
      i=$((i + 1))
      if [ $i -gt 240 ] || ! docker ps --format '{{.Names}}' | grep -qx "$NAME"; then
        echo "压测环境没有起来，日志在 ${OUT}（postgres.log / migrate.log / api.log / worker.log）"; exit 1
      fi
      sleep 0.5
    done
    echo "压测环境已启动：http://127.0.0.1:${PORT}（容器 ${NAME}，${CPUS} 核 / ${MEMORY}，临时声音内存 ${AUDIO_TMPFS}；后端 ${API_PROCS} 个进程、处理程序 ${WORKERS} 个、PgBouncer ${PGBOUNCER}、用时记录 ${TIMING}、语句统计 ${STATEMENTS}、剖析 ${PROFILE}、工作项记录 ${ITEMS}），结果目录 ${OUT}"
    ;;
  down)
    docker rm -f -v "$NAME" >/dev/null 2>&1 || true
    echo "压测容器已删除"
    ;;
  url)
    echo "http://127.0.0.1:${PORT}/api/v1"
    ;;
  status)
    docker ps -a --filter "name=^${NAME}$" --format '{{.Names}} {{.Status}}'
    health || echo "后端没有回答"
    echo
    ;;
  *)
    echo "用法：scripts/load-stack.sh up <结果目录> | down | status | build | url"; exit 1
    ;;
esac
