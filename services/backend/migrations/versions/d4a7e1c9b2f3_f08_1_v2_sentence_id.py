"""F08.1-v2 translated_cues.sentence_id（浮窗整句显示），并为已保存字幕补编号

用与翻译时相同的合句规则（vco.domain.translation.group_sentences）按原文分句，只写句子编号，不改译文；可重复执行。

Revision ID: d4a7e1c9b2f3
Revises: c3f1a8e20b7d
Create Date: 2026-10-10

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = 'd4a7e1c9b2f3'
down_revision: Union[str, Sequence[str], None] = 'c3f1a8e20b7d'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def backfill(conn) -> int:
    from vco.domain.translation import Cue, group_sentences

    versions = conn.execute(sa.text(
        "select distinct v.id, v.source_track_id from subtitle_versions v join translated_cues t on t.version_id = v.id "
        "where v.source_track_id is not null and t.sentence_id is null"
    )).all()
    n = 0
    for vid, track in versions:
        rows = conn.execute(sa.text("select cue_id, start_ms, end_ms, text from source_cues where track_id = :t order by start_ms, id"), {"t": track}).all()
        mapping = []
        for s in group_sentences([Cue(r[0], r[1], r[2], r[3]) for r in rows]):
            for c in s.cues:
                mapping.append({"v": vid, "c": c.cue_id, "s": s.cues[0].cue_id})
        if mapping:
            conn.execute(sa.text("update translated_cues set sentence_id = :s where version_id = :v and cue_id = :c and sentence_id is null"), mapping)
            n += len(mapping)
    return n


def upgrade() -> None:
    op.add_column('translated_cues', sa.Column('sentence_id', sa.String(length=40), nullable=True))
    backfill(op.get_bind())


def downgrade() -> None:
    op.drop_column('translated_cues', 'sentence_id')
