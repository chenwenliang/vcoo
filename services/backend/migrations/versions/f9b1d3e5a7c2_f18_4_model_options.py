"""F18.4 模型管理：用户设置页可选模型清单入库

- 新表 model_options（PLAN-010-v1-F18.4）：同一用途 + 服务类型下名称不分大小写唯一，一组只有一个默认选中。
- 写入改动前 apps/web/src/pages/Settings.tsx 写死的清单（COMMON_MODELS、DEFAULT_MODEL、MODEL_ENDPOINTS、ASR_MODEL_TAGS）与
  packages/i18n 里两条提示（settings.modelHint.thirdParty / whisper1）的中英日原文：翻译 30、识别 3，顺序与默认选中不变。
  这份数据只在这里写一份；后端测试清空表后按 seed_rows() 补回。

Revision ID: f9b1d3e5a7c2
Revises: e7a9c1d3f5b6
Create Date: 2026-10-22

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = 'f9b1d3e5a7c2'
down_revision: Union[str, Sequence[str], None] = 'e7a9c1d3f5b6'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_SEED = [
    {'id': 'mop_seed01', 'purpose': 'translation', 'protocol': 'openai_compatible', 'model': 'gpt-4', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 0, 'is_default': False},
    {'id': 'mop_seed02', 'purpose': 'translation', 'protocol': 'openai_compatible', 'model': 'gpt-4-turbo', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 1, 'is_default': False},
    {'id': 'mop_seed03', 'purpose': 'translation', 'protocol': 'openai_compatible', 'model': 'gpt-4o', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 2, 'is_default': False},
    {'id': 'mop_seed04', 'purpose': 'translation', 'protocol': 'openai_compatible', 'model': 'gpt-4o-mini', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 3, 'is_default': True},
    {'id': 'mop_seed05', 'purpose': 'translation', 'protocol': 'openai_compatible', 'model': 'gpt-4.1', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 4, 'is_default': False},
    {'id': 'mop_seed06', 'purpose': 'translation', 'protocol': 'openai_compatible', 'model': 'gpt-4.1-mini', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 5, 'is_default': False},
    {'id': 'mop_seed07', 'purpose': 'translation', 'protocol': 'openai_compatible', 'model': 'gpt-4.1-nano', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 6, 'is_default': False},
    {'id': 'mop_seed08', 'purpose': 'translation', 'protocol': 'openai_compatible', 'model': 'gpt-5', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 7, 'is_default': False},
    {'id': 'mop_seed09', 'purpose': 'translation', 'protocol': 'openai_compatible', 'model': 'gpt-5-mini', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 8, 'is_default': False},
    {'id': 'mop_seed10', 'purpose': 'translation', 'protocol': 'openai_compatible', 'model': 'gpt-5-nano', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 9, 'is_default': False},
    {'id': 'mop_seed11', 'purpose': 'translation', 'protocol': 'openai_compatible', 'model': 'gpt-5.2', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 10, 'is_default': False},
    {'id': 'mop_seed12', 'purpose': 'translation', 'protocol': 'openai_compatible', 'model': 'gpt-5.4-mini', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 11, 'is_default': False},
    {'id': 'mop_seed13', 'purpose': 'translation', 'protocol': 'openai_compatible', 'model': 'gpt-5.4-nano', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 12, 'is_default': False},
    {'id': 'mop_seed14', 'purpose': 'translation', 'protocol': 'openai_compatible', 'model': 'gpt-5.5', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 13, 'is_default': False},
    {'id': 'mop_seed15', 'purpose': 'translation', 'protocol': 'gemini', 'model': 'gemini-3.8-flash', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 0, 'is_default': True},
    {'id': 'mop_seed16', 'purpose': 'translation', 'protocol': 'gemini', 'model': 'gemini-3.5-flash-lite', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 1, 'is_default': False},
    {'id': 'mop_seed17', 'purpose': 'translation', 'protocol': 'gemini', 'model': 'gemini-3.6-flash', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 2, 'is_default': False},
    {'id': 'mop_seed18', 'purpose': 'translation', 'protocol': 'anthropic', 'model': 'claude-sonnet-5-5', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 0, 'is_default': True},
    {'id': 'mop_seed19', 'purpose': 'translation', 'protocol': 'anthropic', 'model': 'claude-sonnet-5', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 1, 'is_default': False},
    {'id': 'mop_seed20', 'purpose': 'translation', 'protocol': 'anthropic', 'model': 'claude-sonnet-4-6', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 2, 'is_default': False},
    {'id': 'mop_seed21', 'purpose': 'translation', 'protocol': 'anthropic', 'model': 'claude-sonnet-4-5', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 3, 'is_default': False},
    {'id': 'mop_seed22', 'purpose': 'translation', 'protocol': 'anthropic', 'model': 'claude-haiku-5-5', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 4, 'is_default': False},
    {'id': 'mop_seed23', 'purpose': 'translation', 'protocol': 'anthropic', 'model': 'claude-haiku-4-5', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 5, 'is_default': False},
    {'id': 'mop_seed24', 'purpose': 'translation', 'protocol': 'anthropic', 'model': 'claude-opus-5-5', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 6, 'is_default': False},
    {'id': 'mop_seed25', 'purpose': 'translation', 'protocol': 'anthropic', 'model': 'claude-opus-5', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 7, 'is_default': False},
    {'id': 'mop_seed26', 'purpose': 'translation', 'protocol': 'anthropic', 'model': 'claude-opus-4-8', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 8, 'is_default': False},
    {'id': 'mop_seed27', 'purpose': 'translation', 'protocol': 'anthropic', 'model': 'claude-opus-4-7', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 9, 'is_default': False},
    {'id': 'mop_seed28', 'purpose': 'translation', 'protocol': 'anthropic', 'model': 'claude-opus-4-6', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 10, 'is_default': False},
    {'id': 'mop_seed29', 'purpose': 'translation', 'protocol': 'anthropic', 'model': 'claude-fable-5-1', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 11, 'is_default': False},
    {'id': 'mop_seed30', 'purpose': 'translation', 'protocol': 'anthropic', 'model': 'claude-fable-5', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 12, 'is_default': False},
    {'id': 'mop_seed31', 'purpose': 'asr', 'protocol': 'openai_compatible', 'model': 'whisper-1', 'endpoint': None, 'tag': 'usable', 'hint_zh': '实测可用于字幕，每段约 1–2 秒，比推荐的慢一些；使用 OpenAI 的 API Key。', 'hint_en': 'Works for subtitles in our tests, about 1–2 s per segment (slower than the recommended one). Uses an OpenAI API key.', 'hint_ja': '実測で字幕に使用できます。1 区間あたり約 1〜2 秒で、おすすめより少し遅めです。OpenAI の API キーを使用します。', 'position': 0, 'is_default': True},
    {'id': 'mop_seed32', 'purpose': 'asr', 'protocol': 'openai_compatible', 'model': 'whisper-large-v3-turbo', 'endpoint': 'https://api.groq.com/openai/v1', 'tag': 'recommended', 'hint_zh': '实测最快（每段约 0.5 秒），准确度好。这个模型由 Groq 提供，已自动填入 Groq 的服务地址，请使用 Groq 的 API Key。', 'hint_en': "Fastest in our tests (about 0.5 s per segment) with good accuracy. This model is provided by Groq; Groq's address has been filled in. Please use a Groq API key.", 'hint_ja': '実測で最速（1 区間あたり約 0.5 秒）、精度も良好です。このモデルは Groq が提供しているため、Groq のアドレスを自動入力しました。Groq の API キーを使用してください。', 'position': 1, 'is_default': False},
    {'id': 'mop_seed33', 'purpose': 'asr', 'protocol': 'whisperx', 'model': 'whisperx', 'endpoint': None, 'tag': None, 'hint_zh': None, 'hint_en': None, 'hint_ja': None, 'position': 0, 'is_default': True},
]


def seed_rows() -> list[dict]:
    return [{**r, "enabled": True, "version": 1} for r in _SEED]


def upgrade() -> None:
    t = op.create_table(
        'model_options',
        sa.Column('id', sa.String(length=40), primary_key=True),
        sa.Column('purpose', sa.String(length=16), nullable=False),
        sa.Column('protocol', sa.String(length=32), nullable=False),
        sa.Column('model', sa.String(length=80), nullable=False),
        sa.Column('endpoint', sa.String(length=1024), nullable=True),
        sa.Column('tag', sa.String(length=16), nullable=True),
        sa.Column('hint_zh', sa.Text(), nullable=True),
        sa.Column('hint_en', sa.Text(), nullable=True),
        sa.Column('hint_ja', sa.Text(), nullable=True),
        sa.Column('position', sa.Integer(), server_default='0', nullable=False),
        sa.Column('is_default', sa.Boolean(), server_default=sa.text('false'), nullable=False),
        sa.Column('enabled', sa.Boolean(), server_default=sa.text('true'), nullable=False),
        sa.Column('version', sa.Integer(), server_default='1', nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    )
    op.create_index('ux_model_options_name', 'model_options', ['purpose', 'protocol', sa.text('lower(model)')], unique=True)
    op.create_index('ux_model_options_default', 'model_options', ['purpose', 'protocol'], unique=True, postgresql_where=sa.text('is_default'))
    op.bulk_insert(t, seed_rows())


def downgrade() -> None:
    op.drop_index('ux_model_options_default', table_name='model_options')
    op.drop_index('ux_model_options_name', table_name='model_options')
    op.drop_table('model_options')
