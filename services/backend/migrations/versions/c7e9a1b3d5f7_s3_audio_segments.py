"""ISS-181 S3 声音在浏览器里处理：插件一段一段地上传（PLAN-025-v4-S3 D5、D8）

- job_chunks 加 format（opus / wav / silent）与 audio_start（送识别的声音从哪一帧开始，静音段为空）。一行即插件切好的一段，帧范围 = sample_start–sample_end。
- 旧方式（插件每秒上传一包原始声音，format 为空）不再处理：升级时还没切的旧声音作废（stage = dropped），时长记进任务的缺口（只在开发库会有）；
  已切好、还待识别的旧段在送识别时找不到新格式的声音，按“临时声音找不到”记为缺口（worker 现有规则）。
- 降级：删两列；作废的旧声音不恢复（文件可能已被清理）。

Revision ID: c7e9a1b3d5f7
Revises: b5d7f9a1c3e6
Create Date: 2026-11-07

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = 'c7e9a1b3d5f7'
down_revision: Union[str, Sequence[str], None] = 'b5d7f9a1c3e6'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('job_chunks', sa.Column('format', sa.String(length=8), nullable=True))
    op.add_column('job_chunks', sa.Column('audio_start', sa.BigInteger(), nullable=True))
    op.execute(
        """
        UPDATE jobs j SET capture = jsonb_set(coalesce(j.capture, '{}'::jsonb), '{gap_ms}',
            to_jsonb(coalesce((j.capture->>'gap_ms')::bigint, 0) + x.ms))
        FROM (SELECT job_id, sum((sample_end - sample_start) * 1000 / 16000) AS ms FROM job_chunks
              WHERE stage = 'received' AND format IS NULL GROUP BY job_id) x
        WHERE j.id = x.job_id
        """
    )
    op.execute("UPDATE job_chunks SET stage = 'dropped' WHERE stage = 'received' AND format IS NULL")


def downgrade() -> None:
    op.drop_column('job_chunks', 'audio_start')
    op.drop_column('job_chunks', 'format')
