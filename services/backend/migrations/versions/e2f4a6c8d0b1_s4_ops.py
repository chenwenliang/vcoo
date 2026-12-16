"""ISS-181 S4（PLAN-025-v4-S4）：运行状态与告警

- ops_minutes：每个后端进程每分钟一行的运行记录（分档计数等，D1）；ops_alerts：告警记录（D3）；ops_state：告警判断到哪一分钟（只一行）。
- work_items.queued_at、provider_budgets.freed_at：排队等待从“可以开始”算起、不算等用户自己模型的时间（修订 2）。已有的行为空（按原来的 not_before / 建立时间）。
- mail_settings.alert_to：告警邮件收件人（修订 3，PROTO-002-v8）。已有的行为空列表（不发）。
只加表和列，不改已有数据。

Revision ID: e2f4a6c8d0b1
Revises: d8a0c2e4f6b8
Create Date: 2026-11-11

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = 'e2f4a6c8d0b1'
down_revision: Union[str, Sequence[str], None] = 'd8a0c2e4f6b8'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        'ops_minutes',
        sa.Column('minute', sa.DateTime(timezone=True), nullable=False),
        sa.Column('metric', sa.String(16), nullable=False),
        sa.Column('key', sa.String(200), nullable=False),
        sa.Column('proc', sa.String(120), nullable=False),
        sa.Column('n', sa.BigInteger(), nullable=False),
        sa.Column('total', sa.Float(), nullable=False),
        sa.Column('max', sa.Float(), nullable=True),
        sa.Column('last', sa.Float(), nullable=True),
        sa.Column('cap', sa.Integer(), nullable=True),
        sa.Column('bins', postgresql.JSONB(), nullable=True),
        sa.PrimaryKeyConstraint('minute', 'metric', 'key', 'proc'),
    )
    op.create_index('ix_ops_minutes_metric', 'ops_minutes', ['metric', 'minute'])
    op.create_table(
        'ops_alerts',
        sa.Column('id', sa.BigInteger(), autoincrement=True, nullable=False),
        sa.Column('key', sa.String(16), nullable=False),
        sa.Column('level', sa.String(8), nullable=False),
        sa.Column('peak_level', sa.String(8), nullable=False),
        sa.Column('started_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('seen_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('ended_at', sa.DateTime(timezone=True), nullable=True),
        sa.Column('value', postgresql.JSONB(), nullable=False),
        sa.Column('peak', postgresql.JSONB(), nullable=False),
        sa.Column('mail', postgresql.JSONB(), server_default=sa.text("'{}'::jsonb"), nullable=False),
        sa.PrimaryKeyConstraint('id'),
    )
    op.create_index('ux_ops_alerts_open', 'ops_alerts', ['key'], unique=True, postgresql_where=sa.text('ended_at is null'))
    op.create_index('ix_ops_alerts_started', 'ops_alerts', ['started_at'])
    op.create_table(
        'ops_state',
        sa.Column('id', sa.SmallInteger(), nullable=False),
        sa.Column('judged_minute', sa.DateTime(timezone=True), nullable=True),
        sa.CheckConstraint('id = 1', name='ck_ops_state_one_row'),
        sa.PrimaryKeyConstraint('id'),
    )
    op.execute("insert into ops_state (id) values (1)")
    op.add_column('work_items', sa.Column('queued_at', sa.DateTime(timezone=True), nullable=True))
    op.add_column('provider_budgets', sa.Column('freed_at', sa.DateTime(timezone=True), nullable=True))
    op.add_column('mail_settings', sa.Column('alert_to', postgresql.JSONB(), server_default=sa.text("'[]'::jsonb"), nullable=False))


def downgrade() -> None:
    op.drop_column('mail_settings', 'alert_to')
    op.drop_column('provider_budgets', 'freed_at')
    op.drop_column('work_items', 'queued_at')
    op.drop_table('ops_state')
    op.drop_index('ix_ops_alerts_started', table_name='ops_alerts')
    op.drop_index('ux_ops_alerts_open', table_name='ops_alerts')
    op.drop_table('ops_alerts')
    op.drop_index('ix_ops_minutes_metric', table_name='ops_minutes')
    op.drop_table('ops_minutes')
