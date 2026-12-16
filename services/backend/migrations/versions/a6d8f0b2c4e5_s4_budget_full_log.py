"""ISS-181 S4 修订 12（2026-11-11 用户选“精确计算”）：排队等待扣掉用户自己模型“已满”的所有时段

- provider_budgets.full_since：此刻已满的起点（没满为空）；full_log：最近 ops_full_log_s 秒内各段已满的 [起, 止]（数据库时间，秒）。
- provider_budgets.freed_at（修订 2，只记最近一次“满 → 空”）不再需要，删除。
只改 S4 新加的列，已有数据不变。

Revision ID: a6d8f0b2c4e5
Revises: f4b6d8e0a2c3
Create Date: 2026-11-11

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = 'a6d8f0b2c4e5'
down_revision: Union[str, Sequence[str], None] = 'f4b6d8e0a2c3'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('provider_budgets', sa.Column('full_since', sa.DateTime(timezone=True), nullable=True))
    op.add_column('provider_budgets', sa.Column('full_log', postgresql.JSONB(), server_default=sa.text("'[]'::jsonb"), nullable=False))
    op.drop_column('provider_budgets', 'freed_at')


def downgrade() -> None:
    op.add_column('provider_budgets', sa.Column('freed_at', sa.DateTime(timezone=True), nullable=True))
    op.drop_column('provider_budgets', 'full_log')
    op.drop_column('provider_budgets', 'full_since')
