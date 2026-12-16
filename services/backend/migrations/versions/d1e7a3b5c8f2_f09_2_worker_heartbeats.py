"""F09.2：处理程序心跳 worker_heartbeats（崩溃后约 30 秒内收回它手上的工作）；临时声音记录按任务查找的索引

只新增一张表和一个索引，不改已有数据；降级删除二者。

Revision ID: d1e7a3b5c8f2
Revises: c9f4a6b8d0e3
Create Date: 2026-10-12

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = 'd1e7a3b5c8f2'
down_revision: Union[str, Sequence[str], None] = 'c9f4a6b8d0e3'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        'worker_heartbeats',
        sa.Column('worker_id', sa.String(length=100), nullable=False),
        sa.Column('host', sa.String(length=255), nullable=False),
        sa.Column('started_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.Column('seen_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.PrimaryKeyConstraint('worker_id'),
    )
    op.create_index('ix_temporary_assets_job_id', 'temporary_assets', ['job_id'], unique=False)


def downgrade() -> None:
    op.drop_index('ix_temporary_assets_job_id', table_name='temporary_assets')
    op.drop_table('worker_heartbeats')
