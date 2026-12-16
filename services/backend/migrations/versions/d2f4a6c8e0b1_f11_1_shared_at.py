"""F11.1：字幕加“开启共享的时间”

已在共享的（目前只有删除后转为平台公共字幕的，F10.5）按字幕保存时间补上，详情能显示日期。
降级删除这一列，sharing_enabled 不受影响。

Revision ID: d2f4a6c8e0b1
Revises: c8e1f3a5b7d9
Create Date: 2026-10-15

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = 'd2f4a6c8e0b1'
down_revision: Union[str, Sequence[str], None] = 'c8e1f3a5b7d9'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('subtitle_versions', sa.Column('shared_at', sa.DateTime(timezone=True), nullable=True))
    op.execute("UPDATE subtitle_versions SET shared_at = created_at WHERE sharing_enabled AND shared_at IS NULL")


def downgrade() -> None:
    op.drop_column('subtitle_versions', 'shared_at')
