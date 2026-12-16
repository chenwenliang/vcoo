#!/bin/sh
# 压测容器的启动（scripts/load-stack.sh up 调用）：数据库 →（可选）PgBouncer → 迁移 → 后端服务（$VCO_LOAD_API_PROCS 个进程，端口 $VCO_LOAD_PORT）
# → 处理程序（$VCO_LOAD_WORKERS 个）。日志写到 /out（本机的这一次测量目录）；这次的组合写在 /out/stack.json。
set -e
# 组合的默认值只在 scripts/load-stack.sh 定义（Plan D6）：这里没传就报错
API_PROCS=${VCO_LOAD_API_PROCS:?由 scripts/load-stack.sh 传入}
WORKERS=${VCO_LOAD_WORKERS:?由 scripts/load-stack.sh 传入}
PGBOUNCER=${VCO_LOAD_PGBOUNCER:?由 scripts/load-stack.sh 传入}
PGB_POOL=${VCO_LOAD_PGB_POOL:?由 scripts/load-stack.sh 传入}
PG_MAX_CONN=${VCO_LOAD_PG_MAX_CONN:?由 scripts/load-stack.sh 传入}
STATEMENTS=${VCO_LOAD_STATEMENTS:?由 scripts/load-stack.sh 传入}
# S2b D1：按需打开数据库按语句统计（不开时启动参数与以前相同）
PG_EXTRA=""
[ "$STATEMENTS" = 1 ] && PG_EXTRA="-c shared_preload_libraries=pg_stat_statements -c pg_stat_statements.max=10000"
# shellcheck disable=SC2086
docker-entrypoint.sh postgres -c max_connections="$PG_MAX_CONN" $PG_EXTRA > /out/postgres.log 2>&1 &
# 初始化时的临时数据库只听本机套接字；能从 127.0.0.1 连上说明正式的数据库已起来
until pg_isready -q -h 127.0.0.1 -U "$POSTGRES_USER"; do sleep 0.5; done
# 不在 /repo/services/backend 下运行：那里有本机开发用的 .env（设置会读当前目录的 .env），压测只用 load-stack.sh 传进来的设置
cd /tmp
/venv/bin/alembic -c /repo/services/backend/alembic.ini upgrade head > /out/migrate.log 2>&1  # 迁移直连
if [ "$STATEMENTS" = 1 ]; then
  # 建扩展失败就停下（不出半份结果）；测量开始前由 tests/load/run.py 清零
  psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "create extension if not exists pg_stat_statements" >> /out/migrate.log 2>&1
fi
PGB_VERSION=""
if [ "$PGBOUNCER" = 1 ]; then
  # ISS-181 S2 D5：事务模式；预备语句按 PgBouncer 1.21 起的 max_prepared_statements 处理（psycopg 默认自动预备照常）
  mkdir -p /tmp/pgb && chown postgres /tmp/pgb
  printf '"%s" "%s"\n' "$POSTGRES_USER" "$POSTGRES_PASSWORD" > /tmp/pgb/userlist.txt
  cat > /tmp/pgb/pgbouncer.ini <<EOF
[databases]
$POSTGRES_DB = host=127.0.0.1 port=5432 dbname=$POSTGRES_DB
[pgbouncer]
listen_addr = 127.0.0.1
listen_port = 6432
auth_type = scram-sha-256
auth_file = /tmp/pgb/userlist.txt
pool_mode = transaction
default_pool_size = $PGB_POOL
max_client_conn = 2000
max_prepared_statements = 200
server_reset_query =
ignore_startup_parameters = extra_float_digits
unix_socket_dir =
EOF
  chown postgres /tmp/pgb/userlist.txt /tmp/pgb/pgbouncer.ini
  gosu postgres pgbouncer /tmp/pgb/pgbouncer.ini > /out/pgbouncer.log 2>&1 &
  until pg_isready -q -h 127.0.0.1 -p 6432; do sleep 0.2; done
  PGB_VERSION=$(pgbouncer --version | head -1)
  # 后端与处理程序经 PgBouncer；推送监听（LISTEN）不能走事务模式，直连
  export VCO_LISTEN_DATABASE_URL="$VCO_DATABASE_URL"
  export VCO_DATABASE_URL=$(echo "$VCO_DATABASE_URL" | sed 's/:5432\//:6432\//')
fi
printf '{"api_procs": %s, "workers": %s, "pgbouncer": %s, "pgbouncer_version": "%s", "pgb_pool": %s, "pg_max_connections": %s}\n' \
  "$API_PROCS" "$WORKERS" "$PGBOUNCER" "$PGB_VERSION" "$PGB_POOL" "$PG_MAX_CONN" > /out/stack.json
/venv/bin/uvicorn vco.api.main:app --host 0.0.0.0 --port "$VCO_LOAD_PORT" --workers "$API_PROCS" > /out/api.log 2>&1 &
i=1
while [ "$i" -le "$WORKERS" ]; do
  # 第一个写 worker.log（压测汇总按它认处理程序方式），其余 worker-2.log …
  log=/out/worker.log
  [ "$i" -gt 1 ] && log=/out/worker-$i.log
  /venv/bin/python -m vco.worker.main > "$log" 2>&1 &
  i=$((i + 1))
done
wait
