"""C1 处理程序卡住与已付费结果丢失：意外出错的连续次数

- jobs.error_streak：安排任务时连续出了几次意外错误（有一次正常就清零，PLAN-015-v1-C1 Q3）；旧行为 0。
- jobs.error_retry_at：出错后最早什么时候再试（为空表示不限）；上传声音等把 run_after 改回“现在”时也不提前（审查中 1）。
- work_items.errors：调用前准备时连续出了几次意外错误；旧行为 0。
- 降级删字段：旧代码不读它们，照常能用。

Revision ID: a4c6e8f0b2d5
Revises: f2b4d6a8c0e3
Create Date: 2026-11-02

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = 'a4c6e8f0b2d5'
down_revision: Union[str, Sequence[str], None] = 'f2b4d6a8c0e3'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('jobs', sa.Column('error_streak', sa.Integer(), nullable=False, server_default='0'))
    op.add_column('jobs', sa.Column('error_retry_at', sa.DateTime(timezone=True), nullable=True))
    op.add_column('work_items', sa.Column('errors', sa.Integer(), nullable=False, server_default='0'))


def downgrade() -> None:
    op.drop_column('work_items', 'errors')
    op.drop_column('jobs', 'error_retry_at')
    op.drop_column('jobs', 'error_streak')
