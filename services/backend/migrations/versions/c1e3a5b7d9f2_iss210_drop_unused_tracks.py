"""ISS-210（PLAN-031-v1 Q1 = A）：一次性清掉修复以前用户删除字幕时留下的原文

修复以前，用户真的删除一份字幕（没有译文或模拟生成的）只删字幕本身，原文轨道和原文行留在账户下。
修复以后删除时会一并删掉（vco/app/deletion.py 的 drop_unused_tracks）。这里删掉已经留下来的：没有任何字幕在用的原文轨道，
原文行随之删除。只删数据，不改表结构；删掉的不能恢复（开发库执行前已导出，见 docs/m8/ISS-210/evidence/）。

执行时服务应已停止（scripts/dev.sh 先迁移再启动服务）：服务开着时，正在复用这份旧原文的上传会照常提交，
但这条语句随后删掉原文，那份字幕指向原文的连接被置空（PLAN-031-v1 独立审查低-1 复现）。

Revision ID: c1e3a5b7d9f2
Revises: b8f0a2c4e6d7
Create Date: 2026-11-15

"""
from typing import Sequence, Union

from alembic import op

revision: str = 'c1e3a5b7d9f2'
down_revision: Union[str, Sequence[str], None] = 'b8f0a2c4e6d7'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

CLEANUP = "delete from source_tracks t where not exists (select 1 from subtitle_versions v where v.source_track_id = t.id)"


def upgrade() -> None:
    op.execute(CLEANUP)


def downgrade() -> None:
    pass  # 删掉的数据不能恢复
