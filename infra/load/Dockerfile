# ISS-181 S0 压测环境（PLAN-025-v3-S0 D2）：一个 Linux（ARM）容器里跑 PostgreSQL 17、后端服务、处理程序，模拟模型。
# S2（PLAN-025-v4-S2 D6）起后端进程数、处理程序数、是否经 PgBouncer 由 scripts/load-stack.sh 设置。
# 镜像里只装依赖（按 services/backend/requirements.lock 的确切版本，与 GitHub 检查相同的装法）；整个仓库运行时只读挂到 /repo（迁移会按相对路径读 infra/ 下的文件），
# 改代码后不用重建镜像。构建与启停：scripts/load-stack.sh。
FROM postgres:17-bookworm
# PgBouncer（ISS-181 S2 D5）：镜像自带 PostgreSQL 官方软件源（apt.postgresql.org），装到的是那里的新版本（要 1.21 及以上，支持事务模式下的预备语句）
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv pgbouncer && rm -rf /var/lib/apt/lists/*
COPY pyproject.toml requirements.lock /deps/
RUN mkdir -p /deps/vco && touch /deps/vco/__init__.py \
 && python3 -m venv /venv \
 && /venv/bin/pip install --no-cache-dir /deps -c /deps/requirements.lock \
 && /venv/bin/pip uninstall -y vco-backend
# ISS-181 S2b D2：采样剖析工具，单独装在 /tools，不进后端的依赖环境（/venv）
RUN python3 -m venv /tools && /tools/bin/pip install --no-cache-dir py-spy==0.4.0
ENV PYTHONPATH=/repo/services/backend PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
