"""S2a 流式字幕引擎核心：工作项（work_items）、服务配置限额（provider_budgets）、术语表（glossary_terms）、识别段所属字幕（asr_segments.version_id）

只新增，不改已有数据（asr_segments.version_id 按所属任务回填）；降级删除新增的表与列。

Revision ID: a7d2e4f6b8c1
Revises: f6c3d9e2a7b1
Create Date: 2026-10-11

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = 'a7d2e4f6b8c1'
down_revision: Union[str, Sequence[str], None] = 'f6c3d9e2a7b1'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('asr_segments', sa.Column('version_id', sa.String(length=40), nullable=True))
    op.create_foreign_key('fk_asr_segments_version', 'asr_segments', 'subtitle_versions', ['version_id'], ['id'], ondelete='CASCADE')
    op.create_index(op.f('ix_asr_segments_version_id'), 'asr_segments', ['version_id'], unique=False)
    op.execute("update asr_segments s set version_id = j.version_id from jobs j where j.id = s.job_id")
    op.create_table(
        'work_items',
        sa.Column('id', sa.BigInteger(), autoincrement=True, nullable=False),
        sa.Column('job_id', sa.String(length=40), nullable=False),
        sa.Column('kind', sa.String(length=16), nullable=False),
        sa.Column('segment_id', sa.BigInteger(), nullable=True),
        sa.Column('sentences', postgresql.JSONB(astext_type=sa.Text()), server_default=sa.text("'[]'::jsonb"), nullable=False),
        sa.Column('profile_id', sa.String(length=40), nullable=True),
        sa.Column('media_start_ms', sa.BigInteger(), server_default='0', nullable=False),
        sa.Column('media_end_ms', sa.BigInteger(), server_default='0', nullable=False),
        sa.Column('epoch', sa.Integer(), server_default='0', nullable=False),
        sa.Column('priority', sa.BigInteger(), server_default='0', nullable=False),
        sa.Column('status', sa.String(length=16), server_default='queued', nullable=False),
        sa.Column('lease_owner', sa.String(length=100), nullable=True),
        sa.Column('lease_expires_at', sa.DateTime(timezone=True), nullable=True),
        sa.Column('not_before', sa.DateTime(timezone=True), nullable=True),
        sa.Column('attempts', sa.Integer(), server_default='0', nullable=False),
        sa.Column('retries', sa.Integer(), server_default='0', nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.ForeignKeyConstraint(['job_id'], ['jobs.id'], ondelete='CASCADE'),
        sa.ForeignKeyConstraint(['segment_id'], ['asr_segments.id'], ondelete='CASCADE'),
        sa.ForeignKeyConstraint(['profile_id'], ['model_profiles.id'], ondelete='SET NULL'),
        sa.PrimaryKeyConstraint('id'),
    )
    op.create_index(op.f('ix_work_items_job_id'), 'work_items', ['job_id'], unique=False)
    op.create_index('ix_work_items_queue', 'work_items', ['status', 'priority', 'id'], unique=False)
    op.create_index('ux_work_items_segment_active', 'work_items', ['segment_id'], unique=True, postgresql_where=sa.text("segment_id is not null and status in ('queued','leased')"))
    op.create_table(
        'provider_budgets',
        sa.Column('profile_id', sa.String(length=40), nullable=False),
        sa.Column('concurrency', sa.Integer(), nullable=False),
        sa.Column('ok_streak', sa.Integer(), server_default='0', nullable=False),
        sa.Column('paused_until', sa.DateTime(timezone=True), nullable=True),
        sa.Column('tokens', sa.Float(), server_default='0', nullable=False),
        sa.Column('refilled_at', sa.DateTime(timezone=True), nullable=True),
        sa.ForeignKeyConstraint(['profile_id'], ['model_profiles.id'], ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('profile_id'),
    )
    op.create_table(
        'glossary_terms',
        sa.Column('id', sa.BigInteger(), autoincrement=True, nullable=False),
        sa.Column('version_id', sa.String(length=40), nullable=False),
        sa.Column('source', sa.String(length=120), nullable=False),
        sa.Column('source_key', sa.String(length=120), nullable=False),
        sa.Column('target', sa.String(length=120), nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.ForeignKeyConstraint(['version_id'], ['subtitle_versions.id'], ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('id'),
        sa.UniqueConstraint('version_id', 'source_key'),
    )
    op.create_index(op.f('ix_glossary_terms_version_id'), 'glossary_terms', ['version_id'], unique=False)


def downgrade() -> None:
    op.drop_index(op.f('ix_glossary_terms_version_id'), table_name='glossary_terms')
    op.drop_table('glossary_terms')
    op.drop_table('provider_budgets')
    op.drop_index('ux_work_items_segment_active', table_name='work_items')
    op.drop_index('ix_work_items_queue', table_name='work_items')
    op.drop_index(op.f('ix_work_items_job_id'), table_name='work_items')
    op.drop_table('work_items')
    op.drop_index(op.f('ix_asr_segments_version_id'), table_name='asr_segments')
    op.drop_constraint('fk_asr_segments_version', 'asr_segments', type_='foreignkey')
    op.drop_column('asr_segments', 'version_id')
