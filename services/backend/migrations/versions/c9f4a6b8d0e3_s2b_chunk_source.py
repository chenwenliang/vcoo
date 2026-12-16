"""S2b：上传的声音记下来源（job_chunks.source：a 播放器已下载的声音 / b 字幕缓冲预读 / c 边看边录）

只新增一列（可为空，空视为 c），不改已有数据；降级删除该列。

Revision ID: c9f4a6b8d0e3
Revises: b8e3f5a7c9d2
Create Date: 2026-10-12

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = 'c9f4a6b8d0e3'
down_revision: Union[str, Sequence[str], None] = 'b8e3f5a7c9d2'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('job_chunks', sa.Column('source', sa.String(length=1), nullable=True))


def downgrade() -> None:
    op.drop_column('job_chunks', 'source')
