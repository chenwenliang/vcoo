"""F18.2 用户管理：用户停用时间、必须改密码；会话“只能改密码”

只加字段（默认正常 / 否），不改已有数据。

Revision ID: d5f7a9c1e3b4
Revises: c3e5a7b9d1f2
Create Date: 2026-10-22

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = 'd5f7a9c1e3b4'
down_revision: Union[str, Sequence[str], None] = 'c3e5a7b9d1f2'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('users', sa.Column('disabled_at', sa.DateTime(timezone=True), nullable=True))
    op.add_column('users', sa.Column('must_change_password', sa.Boolean(), server_default=sa.text('false'), nullable=False))
    op.add_column('sessions', sa.Column('password_change_only', sa.Boolean(), server_default=sa.text('false'), nullable=False))


def downgrade() -> None:
    op.drop_column('sessions', 'password_change_only')
    op.drop_column('users', 'must_change_password')
    op.drop_column('users', 'disabled_at')
