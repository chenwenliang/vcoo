"""F18.3 内容管理：视频标题与截图、字幕转入平台公共的时间

- videos 加 title、cover_url（PLAN-010-v1-F18.3 Q1）：从已有资料库条目里取每个视频最近一条非空的补上。
- subtitle_versions 加 public_at（Q2）：已有平台公共字幕从 audit_log 的 version.to_public 补（那里只留 30 天，补不到的为空）。

Revision ID: e7a9c1d3f5b6
Revises: d5f7a9c1e3b4
Create Date: 2026-10-22

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = 'e7a9c1d3f5b6'
down_revision: Union[str, Sequence[str], None] = 'd5f7a9c1e3b4'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('videos', sa.Column('title', sa.Text(), nullable=True))
    op.add_column('videos', sa.Column('cover_url', sa.String(length=1024), nullable=True))
    op.add_column('subtitle_versions', sa.Column('public_at', sa.DateTime(timezone=True), nullable=True))
    op.execute(
        """
        update videos v set title = x.title from (
          select distinct on (video_id) video_id, title from library_items
          where btrim(title) <> '' order by video_id, created_at desc, id desc
        ) x where x.video_id = v.id
        """
    )
    op.execute(
        """
        update videos v set cover_url = x.cover_url from (
          select distinct on (video_id) video_id, cover_url from library_items
          where cover_url like 'https://%' order by video_id, created_at desc, id desc
        ) x where x.video_id = v.id
        """
    )
    op.execute(
        """
        update subtitle_versions s set public_at = x.at from (
          select object_id, max(created_at) as at from audit_log where action = 'version.to_public' group by object_id
        ) x where x.object_id = s.id and s.owner_id = 'usr_platform'
        """
    )


def downgrade() -> None:
    op.drop_column('subtitle_versions', 'public_at')
    op.drop_column('videos', 'cover_url')
    op.drop_column('videos', 'title')
