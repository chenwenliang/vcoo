"""ISS-181 S4 修订 8（2026-11-11 用户确认）：运行记录每 15 分钟汇总（同 Prometheus / Grafana 的 recording rules）

- ops_rollups：每 15 分钟一行（排队、接口合计、推送的分档相加与最大值；在途每分钟之和的最大值与上限；声音字节数合计）。
  24 小时 / 7 天的趋势图只读这张表，不在打开页面时现算。由每分钟负责告警判断的那一个进程顺带算。
- ops_state.rolled_until：汇总到哪一刻（不含）。
只加表和列。

Revision ID: f4b6d8e0a2c3
Revises: e2f4a6c8d0b1
Create Date: 2026-11-11

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = 'f4b6d8e0a2c3'
down_revision: Union[str, Sequence[str], None] = 'e2f4a6c8d0b1'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        'ops_rollups',
        sa.Column('bucket', sa.DateTime(timezone=True), nullable=False),
        sa.Column('metric', sa.String(16), nullable=False),
        sa.Column('n', sa.BigInteger(), nullable=False),
        sa.Column('total', sa.Float(), nullable=False),
        sa.Column('max', sa.Float(), nullable=True),
        sa.Column('cap', sa.Integer(), nullable=True),
        sa.Column('bins', postgresql.JSONB(), nullable=True),
        sa.PrimaryKeyConstraint('bucket', 'metric'),
    )
    op.add_column('ops_state', sa.Column('rolled_until', sa.DateTime(timezone=True), nullable=True))


def downgrade() -> None:
    op.drop_column('ops_state', 'rolled_until')
    op.drop_table('ops_rollups')
