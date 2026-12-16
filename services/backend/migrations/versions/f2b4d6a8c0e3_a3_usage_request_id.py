"""A3 模型调用的错误处理：用量记录的服务商请求编号

- usage_records 加 request_id（可为空，PLAN-015-v1-A3 Q5）：服务商回答头里的请求编号；旧行为空。
- 降级删字段：旧代码不读它，照常能用。

Revision ID: f2b4d6a8c0e3
Revises: e1c3a5b7d9f2
Create Date: 2026-10-28

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = 'f2b4d6a8c0e3'
down_revision: Union[str, Sequence[str], None] = 'e1c3a5b7d9f2'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('usage_records', sa.Column('request_id', sa.String(length=128), nullable=True))


def downgrade() -> None:
    op.drop_column('usage_records', 'request_id')
