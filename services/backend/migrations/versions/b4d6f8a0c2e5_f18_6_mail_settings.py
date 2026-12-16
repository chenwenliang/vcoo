"""F18.6 配置管理：发信设置入库

- 新表 mail_settings（PLAN-010-v1-F18.6）：只有一行，建成“未在后台设置”（configured = false），
  所以上线当天仍按服务器配置文件发信，行为与改动前相同。
- 降级删表：旧代码只读服务器配置文件，照常能用。

Revision ID: b4d6f8a0c2e5
Revises: a3c5e7f9b1d4
Create Date: 2026-10-22

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = 'b4d6f8a0c2e5'
down_revision: Union[str, Sequence[str], None] = 'a3c5e7f9b1d4'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        'mail_settings',
        sa.Column('id', sa.Integer(), nullable=False),
        sa.Column('configured', sa.Boolean(), server_default=sa.text('false'), nullable=False),
        sa.Column('mode', sa.String(length=8), server_default='off', nullable=False),
        sa.Column('host', sa.String(length=255), server_default='', nullable=False),
        sa.Column('port', sa.Integer(), server_default='587', nullable=False),
        sa.Column('security', sa.String(length=10), server_default='starttls', nullable=False),
        sa.Column('username', sa.String(length=255), server_default='', nullable=False),
        sa.Column('password_ct', sa.LargeBinary(), nullable=True),
        sa.Column('password_nonce', sa.LargeBinary(), nullable=True),
        sa.Column('password_key_version', sa.Integer(), nullable=True),
        sa.Column('password_mask', sa.String(length=16), nullable=True),
        sa.Column('from_addr', sa.String(length=320), server_default='', nullable=False),
        sa.Column('register_notice', sa.Boolean(), server_default=sa.text('true'), nullable=False),
        sa.Column('last_test_ok', sa.Boolean(), nullable=True),
        sa.Column('last_test_at', sa.DateTime(timezone=True), nullable=True),
        sa.Column('version', sa.Integer(), server_default='1', nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.Column('updated_by', sa.String(length=64), nullable=True),
        sa.PrimaryKeyConstraint('id'),
    )
    op.execute("insert into mail_settings (id) values (1)")


def downgrade() -> None:
    op.drop_table('mail_settings')
