"""F18.1b 开始记录看板数据：下载、插件安装、每天使用、看字幕时长、汇总编号；用户注册国家 / 入口 / 渠道与第一次生成时间；
任务首条字幕等待；用量失败原因

只新建表、加可为空的字段，不改已有数据（以前的数据不补算，METRICS 第五节）。

Revision ID: c3e5a7b9d1f2
Revises: b2d4f6a8c0e1
Create Date: 2026-10-21

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = 'c3e5a7b9d1f2'
down_revision: Union[str, Sequence[str], None] = 'b2d4f6a8c0e1'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('users', sa.Column('signup_country', sa.String(length=2), nullable=True))
    op.add_column('users', sa.Column('signup_via', sa.String(length=16), nullable=True))
    op.add_column('users', sa.Column('acquisition', postgresql.JSONB(), nullable=True))
    op.add_column('users', sa.Column('first_generation_at', sa.DateTime(timezone=True), nullable=True))
    op.add_column('jobs', sa.Column('first_cue_ms', sa.BigInteger(), nullable=True))
    op.add_column('usage_records', sa.Column('error_code', sa.String(length=64), nullable=True))
    op.create_table(
        'extension_downloads',
        sa.Column('id', sa.BigInteger(), autoincrement=True, primary_key=True),
        sa.Column('version', sa.String(length=32), nullable=True),
        sa.Column('country', sa.String(length=2), nullable=True),
        sa.Column('ref_domain', sa.String(length=255), nullable=True),
        sa.Column('utm', postgresql.JSONB(), server_default=sa.text("'{}'::jsonb"), nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.create_table(
        'extension_installs',
        sa.Column('install_id', sa.String(length=36), primary_key=True),
        sa.Column('kind', sa.String(length=8), nullable=False),
        sa.Column('version', sa.String(length=32), nullable=True),
        sa.Column('browser_language', sa.String(length=35), nullable=True),
        sa.Column('country', sa.String(length=2), nullable=True),
        sa.Column('user_id', sa.String(length=40), sa.ForeignKey('users.id', ondelete='SET NULL'), nullable=True),
        sa.Column('linked_at', sa.DateTime(timezone=True), nullable=True),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.create_index(op.f('ix_extension_installs_user_id'), 'extension_installs', ['user_id'], unique=False)
    # 每天使用、看字幕时长：删除账户时只去掉关联、匿名保留（F18.1b Q4 用户改选 B），所以用独立编号 + 唯一约束
    op.create_table(
        'daily_usage',
        sa.Column('id', sa.BigInteger(), autoincrement=True, primary_key=True),
        sa.Column('user_id', sa.String(length=40), sa.ForeignKey('users.id', ondelete='SET NULL'), nullable=True),
        sa.Column('day', sa.Date(), nullable=False),
        sa.Column('generations', sa.Integer(), server_default='0', nullable=False),
        sa.Column('loads_own', sa.Integer(), server_default='0', nullable=False),
        sa.Column('loads_shared', sa.Integer(), server_default='0', nullable=False),
        sa.Column('loads_public', sa.Integer(), server_default='0', nullable=False),
        sa.Column('country', sa.String(length=2), nullable=True),
        sa.UniqueConstraint('user_id', 'day'),
    )
    op.create_index('ix_daily_usage_day', 'daily_usage', ['day'], unique=False)
    op.create_table(
        'daily_watch',
        sa.Column('id', sa.BigInteger(), autoincrement=True, primary_key=True),
        sa.Column('user_id', sa.String(length=40), sa.ForeignKey('users.id', ondelete='SET NULL'), nullable=True),
        sa.Column('day', sa.Date(), nullable=False),
        sa.Column('video_id', sa.String(length=40), sa.ForeignKey('videos.id', ondelete='CASCADE'), nullable=False),
        sa.Column('seconds', sa.Integer(), server_default='0', nullable=False),
        sa.UniqueConstraint('user_id', 'day', 'video_id'),
    )
    op.create_index('ix_daily_watch_day', 'daily_watch', ['day'], unique=False)
    # 加载已有字幕：每人每天每份字幕一行（用户 2026-10-21 选 A）；字幕编号不设外键（字幕删除后使用记录仍在）
    op.create_table(
        'daily_loads',
        sa.Column('id', sa.BigInteger(), autoincrement=True, primary_key=True),
        sa.Column('user_id', sa.String(length=40), sa.ForeignKey('users.id', ondelete='SET NULL'), nullable=True),
        sa.Column('day', sa.Date(), nullable=False),
        sa.Column('version_id', sa.String(length=40), nullable=False),
        sa.Column('kind', sa.String(length=8), nullable=False),
        sa.UniqueConstraint('user_id', 'day', 'version_id'),
    )
    op.create_index('ix_daily_loads_day', 'daily_loads', ['day'], unique=False)
    op.create_index(op.f('ix_daily_loads_version_id'), 'daily_loads', ['version_id'], unique=False)
    op.create_table(
        'watch_reports',
        sa.Column('id', sa.String(length=36), primary_key=True),
        sa.Column('user_id', sa.String(length=40), sa.ForeignKey('users.id', ondelete='CASCADE'), nullable=False),
        sa.Column('seconds', sa.Integer(), nullable=False),
        sa.Column('received_at', sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.create_index('ix_watch_reports_user_received', 'watch_reports', ['user_id', 'received_at'], unique=False)


def downgrade() -> None:
    op.drop_index('ix_watch_reports_user_received', table_name='watch_reports')
    op.drop_table('watch_reports')
    op.drop_index(op.f('ix_daily_loads_version_id'), table_name='daily_loads')
    op.drop_index('ix_daily_loads_day', table_name='daily_loads')
    op.drop_table('daily_loads')
    op.drop_index('ix_daily_watch_day', table_name='daily_watch')
    op.drop_table('daily_watch')
    op.drop_index('ix_daily_usage_day', table_name='daily_usage')
    op.drop_table('daily_usage')
    op.drop_index(op.f('ix_extension_installs_user_id'), table_name='extension_installs')
    op.drop_table('extension_installs')
    op.drop_table('extension_downloads')
    op.drop_column('usage_records', 'error_code')
    op.drop_column('jobs', 'first_cue_ms')
    op.drop_column('users', 'first_generation_at')
    op.drop_column('users', 'acquisition')
    op.drop_column('users', 'signup_via')
    op.drop_column('users', 'signup_country')
