"""F07.3 录视频声音：任务的采集状态（jobs.capture）与识别段表（asr_segments）

只新增，不改已有数据；降级删除新增的列与表（录音路径的临时数据随之删除，人工字幕路径不受影响）。

Revision ID: f6c3d9e2a7b1
Revises: e5b2c8d1f4a6
Create Date: 2026-10-11

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = 'f6c3d9e2a7b1'
down_revision: Union[str, Sequence[str], None] = 'e5b2c8d1f4a6'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('jobs', sa.Column('capture', postgresql.JSONB(astext_type=sa.Text()), server_default=sa.text("'{}'::jsonb"), nullable=False))
    op.create_table(
        'asr_segments',
        sa.Column('id', sa.BigInteger(), autoincrement=True, nullable=False),
        sa.Column('job_id', sa.String(length=40), nullable=False),
        sa.Column('epoch', sa.Integer(), nullable=False),
        sa.Column('start_frame', sa.BigInteger(), nullable=False),
        sa.Column('end_frame', sa.BigInteger(), nullable=False),
        sa.Column('media_start_ms', sa.BigInteger(), nullable=True),
        sa.Column('media_end_ms', sa.BigInteger(), nullable=True),
        sa.Column('status', sa.String(length=16), server_default='pending', nullable=False),
        sa.Column('attempts', sa.Integer(), server_default='0', nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.CheckConstraint('end_frame > start_frame', name='ck_asr_segment_range'),
        sa.ForeignKeyConstraint(['job_id'], ['jobs.id'], ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('id'),
        sa.UniqueConstraint('job_id', 'epoch', 'start_frame'),
    )
    op.create_index(op.f('ix_asr_segments_job_id'), 'asr_segments', ['job_id'], unique=False)


def downgrade() -> None:
    op.drop_index(op.f('ix_asr_segments_job_id'), table_name='asr_segments')
    op.drop_table('asr_segments')
    op.drop_column('jobs', 'capture')
