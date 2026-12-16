"""F04.9 注册与密码登录：users.password_hash、校验码表、连续输错记录；去掉验证码登录（删除 email_codes）

降级恢复空的 email_codes 表（验证码本来就只有 10 分钟有效，不需要保留数据），删除新增的列与表。

Revision ID: b3e7d9a1c5f2
Revises: a9d4f2b7c1e3
Create Date: 2026-10-19

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = 'b3e7d9a1c5f2'
down_revision: Union[str, Sequence[str], None] = 'a9d4f2b7c1e3'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('users', sa.Column('password_hash', sa.String(length=255), nullable=True))
    op.create_table(
        'captchas',
        sa.Column('id', sa.String(length=40), nullable=False),
        sa.Column('answer_hash', sa.String(length=64), nullable=False),
        sa.Column('dev_answer', sa.String(length=8), nullable=True),
        sa.Column('expires_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('used_at', sa.DateTime(timezone=True), nullable=True),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.PrimaryKeyConstraint('id'),
    )
    op.create_table(
        'login_failures',
        sa.Column('email', sa.String(length=320), nullable=False),
        sa.Column('count', sa.Integer(), server_default='0', nullable=False),
        sa.Column('locked_until', sa.DateTime(timezone=True), nullable=True),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.PrimaryKeyConstraint('email'),
    )
    op.drop_index('ix_email_codes_email_created', table_name='email_codes')
    op.drop_table('email_codes')


def downgrade() -> None:
    op.create_table(
        'email_codes',
        sa.Column('id', sa.String(length=40), nullable=False),
        sa.Column('email', sa.String(length=320), nullable=False),
        sa.Column('code_hash', sa.String(length=64), nullable=False),
        sa.Column('ui_language', sa.String(length=8), nullable=False),
        sa.Column('expires_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('attempts', sa.Integer(), server_default='0', nullable=False),
        sa.Column('consumed_at', sa.DateTime(timezone=True), nullable=True),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.PrimaryKeyConstraint('id'),
    )
    op.create_index('ix_email_codes_email_created', 'email_codes', ['email', 'created_at'], unique=False)
    op.drop_table('login_failures')
    op.drop_table('captchas')
    op.drop_column('users', 'password_hash')
