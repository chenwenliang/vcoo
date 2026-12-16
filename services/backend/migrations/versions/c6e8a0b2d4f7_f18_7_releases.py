"""F18.7 发布管理：插件版本信息入库，安装包放文件夹

- 新表（PLAN-010-v1-F18.7）：extension_releases（每个上传过的安装包一行，只记信息；发布过的版本号唯一）、
  release_state（只有一行：当前版本、应用商店两项、版本号）。安装包文件在 settings.release_dir（Q1）。
- 导入改动前的当前版本（Q2）：读 extension_release_file（infra/extension-release.json）和打包目录 infra/releases 里
  与它的下载地址同名的安装包（B4 起网站静态目录不再放安装包，ISS-147），大小与校验码对得上才导入，复制到 release_dir；发布日期按文件里的日期（统计时区当天 0 点）；
  应用商店两项原样导入（Q6）。文件找不到或对不上时迁移停下并说明原因，不悄悄跳过。所以上线当天安装页、下载、插件提示与改动前相同。
  后端测试清空表后按 seed() 补回。
- 降级删表（旧代码照常读文件）；release_dir 里的文件不删。

Revision ID: c6e8a0b2d4f7
Revises: b4d6f8a0c2e5
Create Date: 2026-10-23

"""
import hashlib
import json
from datetime import date, datetime
from pathlib import Path, PurePosixPath
from typing import Sequence, Union
from zoneinfo import ZoneInfo

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = 'c6e8a0b2d4f7'
down_revision: Union[str, Sequence[str], None] = 'b4d6f8a0c2e5'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_BACKEND = Path(__file__).resolve().parents[2]  # services/backend
_RELEASES = _BACKEND / '../../infra/releases'  # 打包目录（apps/extension/scripts/package.mjs 的输出）
SEED_ID = 'rel_seed'


def seed(settings=None) -> dict[str, list[dict]]:
    """读改动前的版本文件与安装包，复制安装包到 release_dir，返回要写入的行（表名 → 行）。对不上时抛错。"""
    from vco.config import get_settings
    from vco.domain import release as rules

    s = settings or get_settings()
    info_file = _BACKEND / s.extension_release_file
    info = json.loads(info_file.read_text())
    version, url = info.get('version'), info.get('download_url')
    if rules.parse_version(version) is None or not isinstance(url, str) or not url.startswith('/'):
        raise RuntimeError(f'版本文件 {info_file} 里的版本号或下载地址不对，不能导入')
    src = _RELEASES / PurePosixPath(url).name
    try:
        data = src.read_bytes()
    except OSError as e:
        raise RuntimeError(f'找不到版本文件指向的安装包 {src}，不能导入') from e
    if len(data) != info.get('size_bytes') or hashlib.sha256(data).hexdigest() != info.get('sha256'):
        raise RuntimeError(f'安装包 {src} 的大小或校验码与版本文件不一致，不能导入')
    if rules.read_manifest(data).get('version') != version:
        raise RuntimeError(f'安装包 {src} 清单里的版本号不是 {version}，不能导入')
    folder = Path(s.release_dir) if Path(s.release_dir).is_absolute() else _BACKEND / s.release_dir
    folder.mkdir(parents=True, exist_ok=True)
    name = rules.file_name(version)
    target = folder / name
    if not target.is_file() or target.read_bytes() != data:
        target.write_bytes(data)
    day = date.fromisoformat(info['date'])
    published_at = datetime(day.year, day.month, day.day, tzinfo=ZoneInfo(s.stats_timezone))
    origin = rules.origin_of(rules.read_manifest(data)) or info.get('server_origin')
    notes = {k: v for k, v in (info.get('notes') or {}).items() if k in rules.NOTES_LANGS and isinstance(v, str) and v}
    return {
        'extension_releases': [{
            'id': SEED_ID, 'version': version, 'status': 'published', 'file_name': name, 'size_bytes': len(data),
            'sha256': info['sha256'], 'server_origin': origin, 'notes': notes, 'uploaded_by': None,
            'uploaded_at': published_at, 'published_by': None, 'published_at': published_at,
        }],
        'release_state': [{
            'id': 1, 'current_id': SEED_ID, 'store_listed': bool(info.get('store_listed')), 'store_url': info.get('store_url'),
            'version': 1, 'updated_at': published_at, 'updated_by': None,
        }],
    }


def upgrade() -> None:
    releases = op.create_table(
        'extension_releases',
        sa.Column('id', sa.String(length=40), nullable=False),
        sa.Column('version', sa.String(length=32), nullable=False),
        sa.Column('status', sa.String(length=10), nullable=False),
        sa.Column('file_name', sa.String(length=255), nullable=False),
        sa.Column('size_bytes', sa.BigInteger(), nullable=False),
        sa.Column('sha256', sa.String(length=64), nullable=False),
        sa.Column('server_origin', sa.String(length=255), nullable=True),
        sa.Column('notes', postgresql.JSONB(astext_type=sa.Text()), server_default=sa.text("'{}'::jsonb"), nullable=False),
        sa.Column('uploaded_by', sa.String(length=64), nullable=True),
        sa.Column('uploaded_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.Column('published_by', sa.String(length=64), nullable=True),
        sa.Column('published_at', sa.DateTime(timezone=True), nullable=True),
        sa.CheckConstraint("status in ('pending', 'published')", name='ck_extension_releases_status'),
        sa.PrimaryKeyConstraint('id'),
    )
    op.create_index('ux_extension_releases_published_version', 'extension_releases', ['version'], unique=True, postgresql_where=sa.text("status = 'published'"))
    state = op.create_table(
        'release_state',
        sa.Column('id', sa.Integer(), nullable=False),
        sa.Column('current_id', sa.String(length=40), nullable=True),
        sa.Column('store_listed', sa.Boolean(), server_default=sa.text('false'), nullable=False),
        sa.Column('store_url', sa.String(length=500), nullable=True),
        sa.Column('version', sa.Integer(), server_default='1', nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.Column('updated_by', sa.String(length=64), nullable=True),
        sa.ForeignKeyConstraint(['current_id'], ['extension_releases.id'], ondelete='RESTRICT'),
        sa.PrimaryKeyConstraint('id'),
    )
    rows = seed()
    op.bulk_insert(releases, rows['extension_releases'])
    op.bulk_insert(state, rows['release_state'])


def downgrade() -> None:
    op.drop_table('release_state')
    op.drop_index('ux_extension_releases_published_version', table_name='extension_releases')
    op.drop_table('extension_releases')
