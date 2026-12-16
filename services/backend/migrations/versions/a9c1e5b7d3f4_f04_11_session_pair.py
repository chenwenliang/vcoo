"""F04.11 插件与网站一起退出：插件会话记下由哪份网站会话换来（sessions.parent_session_id），一次性码记下换码的网站会话

只加可为空的字段，不改已有数据；改动前的会话两个字段都为空，退出时只作废自己。

Revision ID: a9c1e5b7d3f4
Revises: c8f1e3a5d7b9
Create Date: 2026-10-20

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = 'a9c1e5b7d3f4'
down_revision: Union[str, Sequence[str], None] = 'c8f1e3a5d7b9'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('sessions', sa.Column('parent_session_id', sa.String(length=40), nullable=True))
    op.create_foreign_key('sessions_parent_session_id_fkey', 'sessions', 'sessions', ['parent_session_id'], ['id'], ondelete='SET NULL')
    op.create_index(op.f('ix_sessions_parent_session_id'), 'sessions', ['parent_session_id'], unique=False)
    op.add_column('extension_auth_codes', sa.Column('web_session_id', sa.String(length=40), nullable=True))


def downgrade() -> None:
    op.drop_column('extension_auth_codes', 'web_session_id')
    op.drop_index(op.f('ix_sessions_parent_session_id'), table_name='sessions')
    op.drop_constraint('sessions_parent_session_id_fkey', 'sessions', type_='foreignkey')
    op.drop_column('sessions', 'parent_session_id')
