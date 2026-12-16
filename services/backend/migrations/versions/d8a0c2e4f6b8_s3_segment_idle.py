"""ISS-181 S3 独立审查 H1：插件切下一段时这个段号手上是否已没有声音、闲了多久（判断“段内最后一句已说完”用）

- job_chunks 加 idle_ms：插件切下这一段后这个段号手上已没有没切的声音时，距最后一次收到声音的毫秒数；还有声音为空。
- 已有的行为空（视为插件手上还有声音，最后一句等换段号 / 录音结束再翻译，偏保守）。

Revision ID: d8a0c2e4f6b8
Revises: c7e9a1b3d5f7
Create Date: 2026-11-07

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = 'd8a0c2e4f6b8'
down_revision: Union[str, Sequence[str], None] = 'c7e9a1b3d5f7'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('job_chunks', sa.Column('idle_ms', sa.Integer(), nullable=True))


def downgrade() -> None:
    op.drop_column('job_chunks', 'idle_ms')
