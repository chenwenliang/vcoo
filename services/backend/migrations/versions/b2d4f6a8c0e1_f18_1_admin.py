"""F18.1 管理后台底座：管理员、角色、后台登录、后台连续输错锁定、管理员操作记录

只新建表，不改已有数据。超级管理员角色与默认管理员由 API 启动时建立（vco/app/admin.py ensure_bootstrap），不放在迁移里。

Revision ID: b2d4f6a8c0e1
Revises: a9c1e5b7d3f4
Create Date: 2026-10-21

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = 'b2d4f6a8c0e1'
down_revision: Union[str, Sequence[str], None] = 'a9c1e5b7d3f4'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        'admin_users',
        sa.Column('id', sa.String(length=40), primary_key=True),
        sa.Column('account', sa.String(length=32), nullable=False, unique=True),
        sa.Column('display_name', sa.String(length=64), nullable=False, server_default=''),
        sa.Column('password_hash', sa.String(length=255), nullable=False),
        sa.Column('must_change_password', sa.Boolean(), nullable=False, server_default=sa.text('true')),
        sa.Column('disabled_at', sa.DateTime(timezone=True), nullable=True),
        sa.Column('last_login_at', sa.DateTime(timezone=True), nullable=True),
        sa.Column('version', sa.Integer(), nullable=False, server_default='1'),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.create_table(
        'admin_roles',
        sa.Column('id', sa.String(length=40), primary_key=True),
        sa.Column('name', sa.String(length=64), nullable=False, unique=True),
        sa.Column('menus', postgresql.JSONB(), nullable=False, server_default=sa.text("'[]'::jsonb")),
        sa.Column('is_super', sa.Boolean(), nullable=False, server_default=sa.text('false')),
        sa.Column('version', sa.Integer(), nullable=False, server_default='1'),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.create_index('ux_admin_roles_one_super', 'admin_roles', ['is_super'], unique=True, postgresql_where=sa.text('is_super'))
    op.create_table(
        'admin_user_roles',
        sa.Column('admin_id', sa.String(length=40), sa.ForeignKey('admin_users.id', ondelete='CASCADE'), primary_key=True),
        sa.Column('role_id', sa.String(length=40), sa.ForeignKey('admin_roles.id', ondelete='RESTRICT'), primary_key=True),
    )
    op.create_index(op.f('ix_admin_user_roles_role_id'), 'admin_user_roles', ['role_id'])
    op.create_table(
        'admin_sessions',
        sa.Column('id', sa.String(length=40), primary_key=True),
        sa.Column('admin_id', sa.String(length=40), sa.ForeignKey('admin_users.id', ondelete='CASCADE'), nullable=False),
        sa.Column('token_hash', sa.String(length=64), nullable=False, unique=True),
        sa.Column('csrf_hash', sa.String(length=64), nullable=False),
        sa.Column('last_used_at', sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column('revoked_at', sa.DateTime(timezone=True), nullable=True),
        sa.Column('revoked_reason', sa.String(length=32), nullable=True),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.create_index(op.f('ix_admin_sessions_admin_id'), 'admin_sessions', ['admin_id'])
    op.create_table(
        'admin_login_failures',
        sa.Column('account', sa.String(length=64), primary_key=True),
        sa.Column('count', sa.Integer(), nullable=False, server_default='0'),
        sa.Column('locked_until', sa.DateTime(timezone=True), nullable=True),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.create_table(
        'admin_audit_log',
        sa.Column('id', sa.BigInteger(), primary_key=True, autoincrement=True),
        sa.Column('admin_id', sa.String(length=40), nullable=True),
        sa.Column('account', sa.String(length=64), nullable=False, server_default=''),
        sa.Column('action', sa.String(length=48), nullable=False),
        sa.Column('target_type', sa.String(length=32), nullable=True),
        sa.Column('target_id', sa.String(length=64), nullable=True),
        sa.Column('target_label', sa.String(length=200), nullable=True),
        sa.Column('result', sa.String(length=16), nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.create_index(op.f('ix_admin_audit_log_admin_id'), 'admin_audit_log', ['admin_id'])
    op.create_index(op.f('ix_admin_audit_log_action'), 'admin_audit_log', ['action'])
    op.create_index('ix_admin_audit_created', 'admin_audit_log', ['created_at'])


def downgrade() -> None:
    op.drop_table('admin_audit_log')
    op.drop_table('admin_login_failures')
    op.drop_table('admin_sessions')
    op.drop_table('admin_user_roles')
    op.drop_index('ux_admin_roles_one_super', table_name='admin_roles')
    op.drop_table('admin_roles')
    op.drop_table('admin_users')
