"""F11.1-v2：字幕加“内容变化时间”（最近更新日期用）

只在恢复原译文、按组共享换成这一份时写；其余变化看字幕行与改译文记录的时间。降级删除这一列。

Revision ID: e4a6c8f0b2d3
Revises: d2f4a6c8e0b1
Create Date: 2026-10-16

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = 'e4a6c8f0b2d3'
down_revision: Union[str, Sequence[str], None] = 'd2f4a6c8e0b1'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('subtitle_versions', sa.Column('content_updated_at', sa.DateTime(timezone=True), nullable=True))


def downgrade() -> None:
    op.drop_column('subtitle_versions', 'content_updated_at')
