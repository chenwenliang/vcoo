"""F18.8 数据看板：记录开始日、算好的看板结果

- dashboard_settings（只有一行，PLAN-010-v1-F18.8 Q1）：record_start = F18.1b 新记录（下载、安装、每天使用、加载、看字幕时长）
  里最早的一天（按统计时区）；一条新记录都没有时取迁移当天。以后不变。
  built_asof / built_version / build_lease_until：每天定时计算（第十二节）算到哪天、用的哪个算法版本、谁正在算。
- dashboard_cache（第十二节）：算好的看板 / 详情页结果，按“条件 + 算法版本 + 数据截至日期”保存；
  scheduled = 每天定时算的那几页（看板 7 / 30 / 90 天、各详情页默认画面），保留最近一次；其余只当天有效。由处理程序清理。
- 降级删两张表。

Revision ID: d8f0a2c4e6b8
Revises: c6e8a0b2d4f7
Create Date: 2026-10-23

"""
from datetime import datetime, timezone
from typing import Sequence, Union
from zoneinfo import ZoneInfo

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = 'd8f0a2c4e6b8'
down_revision: Union[str, Sequence[str], None] = 'c6e8a0b2d4f7'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    from vco.config import get_settings

    op.create_table(
        'dashboard_settings',
        sa.Column('id', sa.SmallInteger(), primary_key=True),
        sa.Column('record_start', sa.Date(), nullable=False),
        sa.Column('built_asof', sa.Date(), nullable=True),
        sa.Column('built_version', sa.String(64), nullable=True),
        sa.Column('build_lease_until', sa.DateTime(timezone=True), nullable=True),
        sa.CheckConstraint('id = 1', name='ck_dashboard_settings_one_row'),
    )
    op.create_table(
        'dashboard_cache',
        sa.Column('key', sa.String(64), primary_key=True),
        sa.Column('pkey', sa.String(64), nullable=False),
        sa.Column('version', sa.String(64), nullable=False),
        sa.Column('asof', sa.Date(), nullable=False),
        sa.Column('scheduled', sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column('payload', postgresql.JSONB(), nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False, server_default=sa.text('now()')),
    )
    op.create_index('ix_dashboard_cache_pkey', 'dashboard_cache', ['pkey', 'version', 'asof'])
    tz = get_settings().stats_timezone
    bind = op.get_bind()
    # 新记录里最早的一天：每天使用、加载、看字幕时长本来按统计时区的日期存；下载、安装存的是时刻，换成统计时区的日期
    first = bind.execute(sa.text(
        "select min(d) from ("
        " select min(day) as d from daily_usage union all select min(day) from daily_loads union all select min(day) from daily_watch"
        " union all select min((created_at at time zone :tz)::date) from extension_downloads"
        " union all select min((created_at at time zone :tz)::date) from extension_installs) x"
    ), {"tz": tz}).scalar()
    start = first or datetime.now(timezone.utc).astimezone(ZoneInfo(tz)).date()
    bind.execute(sa.text("insert into dashboard_settings (id, record_start) values (1, :d)"), {"d": start})


def downgrade() -> None:
    op.drop_index('ix_dashboard_cache_pkey', table_name='dashboard_cache')
    op.drop_table('dashboard_cache')
    op.drop_table('dashboard_settings')
