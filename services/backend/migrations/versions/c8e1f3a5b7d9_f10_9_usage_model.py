"""F10.9：用量记录加“模型”和“服务地址域名”，并补齐早期记录

补齐规则（PLAN-005-v4-F10.9 Q4）：配置还在、协议相同、且这条记录产生在配置最后一次保存之后的，
填配置里的模型和地址域名；其余留空（显示“没记下型号”，不算参考花费）。
降级删除这两项，其余数据不受影响。

Revision ID: c8e1f3a5b7d9
Revises: b3d5f7a9c1e2
Create Date: 2026-10-15

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = 'c8e1f3a5b7d9'
down_revision: Union[str, Sequence[str], None] = 'b3d5f7a9c1e2'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


# 域名：去掉协议头，取到第一个 / : ? # 之前，小写（与 domain/pricing.endpoint_host 一致；地址已经过 check_endpoint 校验）
# 只补还空着的（测试会单独执行这一段核对补齐规则）
BACKFILL_SQL = """
UPDATE usage_records u
   SET model = p.model,
       endpoint_host = lower(substring(p.endpoint from '^[a-zA-Z][a-zA-Z0-9+.-]*://(?:[^@/]*@)?([^/:?#]+)'))
  FROM model_profiles p
 WHERE p.id = u.profile_id
   AND p.protocol = u.protocol
   AND p.updated_at <= u.created_at
   AND u.model IS NULL
"""


def upgrade() -> None:
    op.add_column('usage_records', sa.Column('model', sa.String(length=200), nullable=True))
    op.add_column('usage_records', sa.Column('endpoint_host', sa.String(length=255), nullable=True))
    op.execute(BACKFILL_SQL)


def downgrade() -> None:
    op.drop_column('usage_records', 'endpoint_host')
    op.drop_column('usage_records', 'model')
