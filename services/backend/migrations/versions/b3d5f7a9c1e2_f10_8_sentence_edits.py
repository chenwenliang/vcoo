"""F10.8：用户改过 / 补写的整句译文（sentence_edits）

只新增一张表，不改已有数据。降级删除该表：各行的当前译文仍是改后的，但你写的整句与模型原来的译文会丢失。

Revision ID: b3d5f7a9c1e2
Revises: a2c4e6f8b0d1
Create Date: 2026-10-15

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = 'b3d5f7a9c1e2'
down_revision: Union[str, Sequence[str], None] = 'a2c4e6f8b0d1'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        'sentence_edits',
        sa.Column('id', sa.BigInteger(), autoincrement=True, nullable=False),
        sa.Column('version_id', sa.String(length=40), nullable=False),
        sa.Column('sentence_id', sa.String(length=40), nullable=False),
        sa.Column('cue_ids', postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column('text', sa.Text(), nullable=False),
        sa.Column('machine', postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.ForeignKeyConstraint(['version_id'], ['subtitle_versions.id'], ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('id'),
        sa.UniqueConstraint('version_id', 'sentence_id'),
    )
    op.create_index(op.f('ix_sentence_edits_version_id'), 'sentence_edits', ['version_id'], unique=False)


def downgrade() -> None:
    op.drop_index(op.f('ix_sentence_edits_version_id'), table_name='sentence_edits')
    op.drop_table('sentence_edits')
