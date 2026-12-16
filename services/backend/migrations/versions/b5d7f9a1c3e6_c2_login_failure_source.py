"""C2 登录与后台账号安全：输错记录按“账号 + 来源”记（PLAN-015-v1-C2 Q1、Q2）

- admin_login_failures、login_failures 加 source（来源，即请求的 IP），主键改为（账号 / 邮箱, 来源）：
  一个来源输错 5 次只锁这个来源，别人锁不死这个账号。按账号删除（重置密码、找回密码）仍走主键的前半段。
- 升级时清空已有的输错记录（短期数据；最多让正在被锁的人少等 15 分钟）；降级同样清空后改回只按账号。

Revision ID: b5d7f9a1c3e6
Revises: a4c6e8f0b2d5
Create Date: 2026-11-02

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = 'b5d7f9a1c3e6'
down_revision: Union[str, Sequence[str], None] = 'a4c6e8f0b2d5'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_TABLES = (('admin_login_failures', 'account'), ('login_failures', 'email'))


def upgrade() -> None:
    for table, key in _TABLES:
        op.execute(f'DELETE FROM {table}')
        op.drop_constraint(f'{table}_pkey', table, type_='primary')
        op.add_column(table, sa.Column('source', sa.String(length=64), nullable=False))
        op.create_primary_key(f'{table}_pkey', table, [key, 'source'])


def downgrade() -> None:
    for table, key in _TABLES:
        op.execute(f'DELETE FROM {table}')
        op.drop_constraint(f'{table}_pkey', table, type_='primary')
        op.drop_column(table, 'source')
        op.create_primary_key(f'{table}_pkey', table, [key])
