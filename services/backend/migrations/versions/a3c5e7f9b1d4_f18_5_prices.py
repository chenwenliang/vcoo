"""F18.5 用量与费用：参考价格表入库

- 新表（PLAN-010-v1-F18.5）：price_providers（服务商、地址域名、官网价格页）、prices（服务商 + 用途 + 模型，不分大小写唯一）、
  price_periods（每段价格从哪天起、来源、更新时间；同一价格同一天只有一段）、pricing_settings（只有一行：汇率、各界面语言的货币、
  自建不计费的服务类型、价格表版本号）。
- 写入改动前 services/backend/vco/assets/pricing.json（2026-10-18 抄录）的全部内容：4 家服务商、33 个模型（翻译 31、识别 2）、
  Gemini 两个模型 2027-01-01 起的分段、汇率与货币；来源记“官网”，更新时间 2026-10-18（文件里的抄录日期）。
  page_name 是官网价格页上的写法（取价时用）：OpenAI gpt-4 / gpt-4-turbo 取自原文件 note 里的完整名，whisper-1 在官网上叫 Whisper。
  这份数据只在这里写一份；后端测试清空表后按 seed() 补回。

Revision ID: a3c5e7f9b1d4
Revises: f9b1d3e5a7c2
Create Date: 2026-10-22

"""
from datetime import date, datetime, timezone
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = 'a3c5e7f9b1d4'
down_revision: Union[str, Sequence[str], None] = 'f9b1d3e5a7c2'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_PROVIDERS = [
    {'id': 'ppr_openai', 'name': 'OpenAI', 'hosts': ['api.openai.com'], 'source_url': 'https://developers.openai.com/api/docs/pricing', 'position': 0},
    {'id': 'ppr_google', 'name': 'Google', 'hosts': ['generativelanguage.googleapis.com'], 'source_url': 'https://ai.google.dev/gemini-api/docs/pricing', 'position': 1},
    {'id': 'ppr_anthropic', 'name': 'Anthropic', 'hosts': ['api.anthropic.com'], 'source_url': 'https://platform.claude.com/docs/en/about-claude/pricing', 'position': 2},
    {'id': 'ppr_groq', 'name': 'Groq', 'hosts': ['api.groq.com'], 'source_url': 'https://console.groq.com/docs/speech-to-text', 'position': 3},
]
_PRICES = [
    {'id': 'prc_seed01', 'provider_id': 'ppr_openai', 'purpose': 'translate', 'model': 'gpt-4', 'page_name': 'gpt-4-0613', 'note': 'gpt-4-0613', 'position': 0},
    {'id': 'prc_seed02', 'provider_id': 'ppr_openai', 'purpose': 'translate', 'model': 'gpt-4-turbo', 'page_name': 'gpt-4-turbo-2024-04-09', 'note': 'gpt-4-turbo-2024-04-09', 'position': 1},
    {'id': 'prc_seed03', 'provider_id': 'ppr_openai', 'purpose': 'translate', 'model': 'gpt-4o', 'page_name': None, 'note': None, 'position': 2},
    {'id': 'prc_seed04', 'provider_id': 'ppr_openai', 'purpose': 'translate', 'model': 'gpt-4o-mini', 'page_name': None, 'note': None, 'position': 3},
    {'id': 'prc_seed05', 'provider_id': 'ppr_openai', 'purpose': 'translate', 'model': 'gpt-4.1', 'page_name': None, 'note': None, 'position': 4},
    {'id': 'prc_seed06', 'provider_id': 'ppr_openai', 'purpose': 'translate', 'model': 'gpt-4.1-mini', 'page_name': None, 'note': None, 'position': 5},
    {'id': 'prc_seed07', 'provider_id': 'ppr_openai', 'purpose': 'translate', 'model': 'gpt-4.1-nano', 'page_name': None, 'note': None, 'position': 6},
    {'id': 'prc_seed08', 'provider_id': 'ppr_openai', 'purpose': 'translate', 'model': 'gpt-5', 'page_name': None, 'note': None, 'position': 7},
    {'id': 'prc_seed09', 'provider_id': 'ppr_openai', 'purpose': 'translate', 'model': 'gpt-5-mini', 'page_name': None, 'note': None, 'position': 8},
    {'id': 'prc_seed10', 'provider_id': 'ppr_openai', 'purpose': 'translate', 'model': 'gpt-5-nano', 'page_name': None, 'note': None, 'position': 9},
    {'id': 'prc_seed11', 'provider_id': 'ppr_openai', 'purpose': 'translate', 'model': 'gpt-5.2', 'page_name': None, 'note': None, 'position': 10},
    {'id': 'prc_seed12', 'provider_id': 'ppr_openai', 'purpose': 'translate', 'model': 'gpt-5.4-mini', 'page_name': None, 'note': None, 'position': 11},
    {'id': 'prc_seed13', 'provider_id': 'ppr_openai', 'purpose': 'translate', 'model': 'gpt-5.4-nano', 'page_name': None, 'note': None, 'position': 12},
    {'id': 'prc_seed14', 'provider_id': 'ppr_openai', 'purpose': 'translate', 'model': 'gpt-5.5', 'page_name': None, 'note': '272K 以内', 'position': 13},
    {'id': 'prc_seed15', 'provider_id': 'ppr_openai', 'purpose': 'asr', 'model': 'whisper-1', 'page_name': 'Whisper', 'note': None, 'position': 14},
    {'id': 'prc_seed16', 'provider_id': 'ppr_google', 'purpose': 'translate', 'model': 'gemini-3.8-flash', 'page_name': None, 'note': None, 'position': 0},
    {'id': 'prc_seed17', 'provider_id': 'ppr_google', 'purpose': 'translate', 'model': 'gemini-3.6-flash', 'page_name': None, 'note': None, 'position': 1},
    {'id': 'prc_seed18', 'provider_id': 'ppr_google', 'purpose': 'translate', 'model': 'gemini-3.5-flash-lite', 'page_name': None, 'note': None, 'position': 2},
    {'id': 'prc_seed19', 'provider_id': 'ppr_google', 'purpose': 'translate', 'model': 'gemini-2.5-flash', 'page_name': None, 'note': None, 'position': 3},
    {'id': 'prc_seed20', 'provider_id': 'ppr_anthropic', 'purpose': 'translate', 'model': 'claude-sonnet-5-5', 'page_name': None, 'note': None, 'position': 0},
    {'id': 'prc_seed21', 'provider_id': 'ppr_anthropic', 'purpose': 'translate', 'model': 'claude-sonnet-5', 'page_name': None, 'note': None, 'position': 1},
    {'id': 'prc_seed22', 'provider_id': 'ppr_anthropic', 'purpose': 'translate', 'model': 'claude-sonnet-4-6', 'page_name': None, 'note': None, 'position': 2},
    {'id': 'prc_seed23', 'provider_id': 'ppr_anthropic', 'purpose': 'translate', 'model': 'claude-sonnet-4-5', 'page_name': None, 'note': None, 'position': 3},
    {'id': 'prc_seed24', 'provider_id': 'ppr_anthropic', 'purpose': 'translate', 'model': 'claude-haiku-5-5', 'page_name': None, 'note': None, 'position': 4},
    {'id': 'prc_seed25', 'provider_id': 'ppr_anthropic', 'purpose': 'translate', 'model': 'claude-haiku-4-5', 'page_name': None, 'note': None, 'position': 5},
    {'id': 'prc_seed26', 'provider_id': 'ppr_anthropic', 'purpose': 'translate', 'model': 'claude-opus-5-5', 'page_name': None, 'note': None, 'position': 6},
    {'id': 'prc_seed27', 'provider_id': 'ppr_anthropic', 'purpose': 'translate', 'model': 'claude-opus-5', 'page_name': None, 'note': None, 'position': 7},
    {'id': 'prc_seed28', 'provider_id': 'ppr_anthropic', 'purpose': 'translate', 'model': 'claude-opus-4-8', 'page_name': None, 'note': None, 'position': 8},
    {'id': 'prc_seed29', 'provider_id': 'ppr_anthropic', 'purpose': 'translate', 'model': 'claude-opus-4-7', 'page_name': None, 'note': None, 'position': 9},
    {'id': 'prc_seed30', 'provider_id': 'ppr_anthropic', 'purpose': 'translate', 'model': 'claude-opus-4-6', 'page_name': None, 'note': None, 'position': 10},
    {'id': 'prc_seed31', 'provider_id': 'ppr_anthropic', 'purpose': 'translate', 'model': 'claude-fable-5-1', 'page_name': None, 'note': None, 'position': 11},
    {'id': 'prc_seed32', 'provider_id': 'ppr_anthropic', 'purpose': 'translate', 'model': 'claude-fable-5', 'page_name': None, 'note': None, 'position': 12},
    {'id': 'prc_seed33', 'provider_id': 'ppr_groq', 'purpose': 'asr', 'model': 'whisper-large-v3-turbo', 'page_name': None, 'note': None, 'position': 0},
]
# 识别按小时报价的（Groq）原文件写 per_hour，读取时除以 60；这里写成同样的算式，结果与原来逐位相同
_PERIODS = [
    {'price_id': 'prc_seed01', 'start': None, 'usd_in': 30.0, 'usd_out': 60.0, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed02', 'start': None, 'usd_in': 10.0, 'usd_out': 30.0, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed03', 'start': None, 'usd_in': 2.5, 'usd_out': 10.0, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed04', 'start': None, 'usd_in': 0.15, 'usd_out': 0.6, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed05', 'start': None, 'usd_in': 2.0, 'usd_out': 8.0, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed06', 'start': None, 'usd_in': 0.4, 'usd_out': 1.6, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed07', 'start': None, 'usd_in': 0.1, 'usd_out': 0.4, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed08', 'start': None, 'usd_in': 1.25, 'usd_out': 10.0, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed09', 'start': None, 'usd_in': 0.25, 'usd_out': 2.0, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed10', 'start': None, 'usd_in': 0.05, 'usd_out': 0.4, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed11', 'start': None, 'usd_in': 1.75, 'usd_out': 14.0, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed12', 'start': None, 'usd_in': 0.75, 'usd_out': 4.5, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed13', 'start': None, 'usd_in': 0.2, 'usd_out': 1.25, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed14', 'start': None, 'usd_in': 5.0, 'usd_out': 30.0, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed15', 'start': None, 'usd_in': None, 'usd_out': None, 'usd_minute': 0.006, 'min_seconds': 0.0},
    {'price_id': 'prc_seed16', 'start': None, 'usd_in': 0.75, 'usd_out': 3.75, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed16', 'start': '2027-01-01', 'usd_in': 1.5, 'usd_out': 7.5, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed17', 'start': None, 'usd_in': 0.75, 'usd_out': 3.75, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed17', 'start': '2027-01-01', 'usd_in': 1.5, 'usd_out': 7.5, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed18', 'start': None, 'usd_in': 0.3, 'usd_out': 2.5, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed19', 'start': None, 'usd_in': 0.3, 'usd_out': 2.5, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed20', 'start': None, 'usd_in': 2.0, 'usd_out': 10.0, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed21', 'start': None, 'usd_in': 2.0, 'usd_out': 10.0, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed22', 'start': None, 'usd_in': 3.0, 'usd_out': 15.0, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed23', 'start': None, 'usd_in': 3.0, 'usd_out': 15.0, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed24', 'start': None, 'usd_in': 0.1, 'usd_out': 0.5, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed25', 'start': None, 'usd_in': 1.0, 'usd_out': 5.0, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed26', 'start': None, 'usd_in': 4.0, 'usd_out': 20.0, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed27', 'start': None, 'usd_in': 5.0, 'usd_out': 25.0, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed28', 'start': None, 'usd_in': 5.0, 'usd_out': 25.0, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed29', 'start': None, 'usd_in': 5.0, 'usd_out': 25.0, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed30', 'start': None, 'usd_in': 5.0, 'usd_out': 25.0, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed31', 'start': None, 'usd_in': 10.0, 'usd_out': 50.0, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed32', 'start': None, 'usd_in': 10.0, 'usd_out': 50.0, 'usd_minute': None, 'min_seconds': 0.0},
    {'price_id': 'prc_seed33', 'start': None, 'usd_in': None, 'usd_out': None, 'usd_minute': 0.04 / 60, 'min_seconds': 10.0},
]
_SETTINGS = {'id': 1, 'usd_to': {'USD': 1, 'CNY': 6.6927, 'JPY': 158.45}, 'rates_date': '2026-10-14', 'rates_source': 'https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/index.en.html', 'currencies': {'zh': {'code': 'CNY', 'decimals': 2}, 'en': {'code': 'USD', 'decimals': 2}, 'ja': {'code': 'JPY', 'decimals': 0}}, 'self_hosted': ['whisperx'], 'version': 1}
_UPDATED = '2026-10-18'


def seed() -> dict[str, list[dict]]:
    """各表要写入的行（表名 → 行）。"""
    updated = datetime.fromisoformat(_UPDATED).replace(tzinfo=timezone.utc)
    periods = [{**r, 'start': date.fromisoformat(r['start']) if r['start'] else None, 'source': 'official', 'updated_at': updated} for r in _PERIODS]
    settings = {**_SETTINGS, 'rates_date': date.fromisoformat(_SETTINGS['rates_date']), 'updated_at': updated}
    return {
        'price_providers': [dict(r) for r in _PROVIDERS],
        'prices': [{**r, 'created_at': updated} for r in _PRICES],
        'price_periods': periods,
        'pricing_settings': [settings],
    }


def upgrade() -> None:
    providers = op.create_table(
        'price_providers',
        sa.Column('id', sa.String(length=40), primary_key=True),
        sa.Column('name', sa.String(length=64), nullable=False, unique=True),
        sa.Column('hosts', postgresql.JSONB(), nullable=False),
        sa.Column('source_url', sa.String(length=1024), nullable=False),
        sa.Column('position', sa.Integer(), server_default='0', nullable=False),
    )
    prices = op.create_table(
        'prices',
        sa.Column('id', sa.String(length=40), primary_key=True),
        sa.Column('provider_id', sa.String(length=40), sa.ForeignKey('price_providers.id', ondelete='RESTRICT'), nullable=False),
        sa.Column('purpose', sa.String(length=16), nullable=False),
        sa.Column('model', sa.String(length=80), nullable=False),
        sa.Column('page_name', sa.String(length=200), nullable=True),
        sa.Column('note', sa.String(length=200), nullable=True),
        sa.Column('position', sa.Integer(), server_default='0', nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    )
    op.create_index('ux_prices_name', 'prices', ['provider_id', 'purpose', sa.text('lower(model)')], unique=True)
    periods = op.create_table(
        'price_periods',
        sa.Column('id', sa.BigInteger(), primary_key=True, autoincrement=True),
        sa.Column('price_id', sa.String(length=40), sa.ForeignKey('prices.id', ondelete='CASCADE'), nullable=False, index=True),
        sa.Column('start', sa.Date(), nullable=True),
        sa.Column('usd_in', sa.Float(), nullable=True),
        sa.Column('usd_out', sa.Float(), nullable=True),
        sa.Column('usd_minute', sa.Float(), nullable=True),
        sa.Column('min_seconds', sa.Float(), server_default='0', nullable=False),
        sa.Column('source', sa.String(length=16), nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    )
    op.create_index('ux_price_periods_start', 'price_periods', ['price_id', sa.text("coalesce(start, date '0001-01-01')")], unique=True)
    settings = op.create_table(
        'pricing_settings',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('usd_to', postgresql.JSONB(), nullable=False),
        sa.Column('rates_date', sa.Date(), nullable=False),
        sa.Column('rates_source', sa.String(length=1024), nullable=True),
        sa.Column('currencies', postgresql.JSONB(), nullable=False),
        sa.Column('self_hosted', postgresql.JSONB(), nullable=False),
        sa.Column('version', sa.Integer(), server_default='1', nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    )
    rows = seed()
    op.bulk_insert(providers, rows['price_providers'])
    op.bulk_insert(prices, rows['prices'])
    op.bulk_insert(periods, rows['price_periods'])
    op.bulk_insert(settings, rows['pricing_settings'])


def downgrade() -> None:
    op.drop_table('pricing_settings')
    op.drop_index('ux_price_periods_start', table_name='price_periods')
    op.drop_table('price_periods')
    op.drop_index('ux_prices_name', table_name='prices')
    op.drop_table('prices')
    op.drop_table('price_providers')
