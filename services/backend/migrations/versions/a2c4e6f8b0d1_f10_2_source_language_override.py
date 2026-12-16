"""F10.2 / ISS-065：资料库条目上保存用户修订的来源语言（library_items.source_language_override）

只新增一列（可为空），不改已有数据；降级删除该列。只改用户自己这一份的显示，不改字幕本身。

Revision ID: a2c4e6f8b0d1
Revises: d1e7a3b5c8f2
Create Date: 2026-10-14

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = 'a2c4e6f8b0d1'
down_revision: Union[str, Sequence[str], None] = 'd1e7a3b5c8f2'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('library_items', sa.Column('source_language_override', sa.String(length=35), nullable=True))


def downgrade() -> None:
    op.drop_column('library_items', 'source_language_override')
