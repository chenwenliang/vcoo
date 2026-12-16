"""F11.3：识别段可以不属于任何任务（复制别人共享的字幕时带过来的已处理时间，只属于复制出的那份字幕）

降级先删除这些不属于任务的识别段（复制出的字幕会少了已处理时间记录，接着做时那段时间会再识别一次），再恢复不能为空。

Revision ID: f1a3c5e7b9d2
Revises: e4a6c8f0b2d3
Create Date: 2026-10-16

"""
from typing import Sequence, Union

from alembic import op

revision: str = 'f1a3c5e7b9d2'
down_revision: Union[str, Sequence[str], None] = 'e4a6c8f0b2d3'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.alter_column('asr_segments', 'job_id', nullable=True)


def downgrade() -> None:
    op.execute('DELETE FROM asr_segments WHERE job_id IS NULL')
    op.alter_column('asr_segments', 'job_id', nullable=False)
