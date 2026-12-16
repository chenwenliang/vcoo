"""ISS-051：任务“需要处理”时记录出问题的是语音识别还是翻译服务（jobs.error_purpose）

只新增一列（可为空），不改已有数据；降级删除该列。

Revision ID: b8e3f5a7c9d2
Revises: a7d2e4f6b8c1
Create Date: 2026-10-12

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = 'b8e3f5a7c9d2'
down_revision: Union[str, Sequence[str], None] = 'a7d2e4f6b8c1'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('jobs', sa.Column('error_purpose', sa.String(length=16), nullable=True))


def downgrade() -> None:
    op.drop_column('jobs', 'error_purpose')
