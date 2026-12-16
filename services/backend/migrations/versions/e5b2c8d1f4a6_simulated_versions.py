"""ISS-031 ⑤ 为已有的模拟字幕版本补“模拟”标记

模拟模型的译文以“〔译〕”开头（vco.adapters.fake_provider）；含这类译文的版本补 generation_metadata.simulated = true，
真实模式下不再作为已保存字幕复用。只加标记、不删数据；可重复执行。

Revision ID: e5b2c8d1f4a6
Revises: d4a7e1c9b2f3
Create Date: 2026-10-10

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = 'e5b2c8d1f4a6'
down_revision: Union[str, Sequence[str], None] = 'd4a7e1c9b2f3'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

MARK = sa.text(
    "update subtitle_versions v set generation_metadata = coalesce(v.generation_metadata, '{}'::jsonb) || '{\"simulated\": true}'::jsonb "
    "where coalesce((v.generation_metadata->>'simulated')::boolean, false) = false "
    "and exists (select 1 from translated_cues t where t.version_id = v.id and t.target_text like '〔译〕%')"
)


def backfill(conn) -> int:
    return conn.execute(MARK).rowcount


def upgrade() -> None:
    backfill(op.get_bind())


def downgrade() -> None:
    """只加了标记，降级不撤销（撤销会让假译文重新被复用）。"""
