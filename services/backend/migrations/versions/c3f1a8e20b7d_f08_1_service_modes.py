"""F08.1 service_modes（ISS-029：处理程序记录是否模拟）

Revision ID: c3f1a8e20b7d
Revises: bedbe6755d42
Create Date: 2026-10-09

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = 'c3f1a8e20b7d'
down_revision: Union[str, Sequence[str], None] = 'bedbe6755d42'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        'service_modes',
        sa.Column('component', sa.String(length=32), nullable=False),
        sa.Column('simulated', sa.Boolean(), nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.PrimaryKeyConstraint('component'),
    )


def downgrade() -> None:
    op.drop_table('service_modes')
