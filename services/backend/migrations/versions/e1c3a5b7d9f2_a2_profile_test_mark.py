"""A2 外部调用的边界：测试连接的“正在测试”标记

- model_profiles 加 test_started_at（可为空，PLAN-015-v1-A2）：同一份配置同时只测一次；旧行为空 = 没有在测试。
- 降级删字段：旧代码不读它，照常能用。

Revision ID: e1c3a5b7d9f2
Revises: d8f0a2c4e6b8
Create Date: 2026-10-28

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = 'e1c3a5b7d9f2'
down_revision: Union[str, Sequence[str], None] = 'd8f0a2c4e6b8'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('model_profiles', sa.Column('test_started_at', sa.DateTime(timezone=True), nullable=True))


def downgrade() -> None:
    op.drop_column('model_profiles', 'test_started_at')
