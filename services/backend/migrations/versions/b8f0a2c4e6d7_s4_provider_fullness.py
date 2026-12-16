"""ISS-181 S4 修订 12 调整（2026-11-12 诊断压测发现）：“已满”时段从 provider_budgets 搬到单独的表

provider_budgets 一行是领取（take_budget，跳过被锁的行）与保存（budget_result）都要锁的热点；把 full_since / full_log 写在这一行上，
写入次数多了一倍，领取更常跳过、保存等锁时还锁着任务（语句统计：读任务并加锁 +15%）。改为单独的 provider_fullness（每个模型配置一行），
只由后台线程写，领取时不加锁地读一次。

Revision ID: b8f0a2c4e6d7
Revises: a6d8f0b2c4e5
Create Date: 2026-11-12

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = 'b8f0a2c4e6d7'
down_revision: Union[str, Sequence[str], None] = 'a6d8f0b2c4e5'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        'provider_fullness',
        sa.Column('profile_id', sa.String(40), sa.ForeignKey('model_profiles.id', ondelete='CASCADE'), nullable=False),
        sa.Column('full_since', sa.DateTime(timezone=True), nullable=True),
        sa.Column('full_log', postgresql.JSONB(), server_default=sa.text("'[]'::jsonb"), nullable=False),
        sa.PrimaryKeyConstraint('profile_id'),
    )
    op.drop_column('provider_budgets', 'full_log')
    op.drop_column('provider_budgets', 'full_since')


def downgrade() -> None:
    op.add_column('provider_budgets', sa.Column('full_since', sa.DateTime(timezone=True), nullable=True))
    op.add_column('provider_budgets', sa.Column('full_log', postgresql.JSONB(), server_default=sa.text("'[]'::jsonb"), nullable=False))
    op.drop_table('provider_fullness')
