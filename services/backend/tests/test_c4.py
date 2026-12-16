"""C4（PLAN-015-v1-C4）浮窗与播放位置：后端判断“拖动”（R-P2-21）。

播放位置的新旧标记（epoch）是插件读位置时的毫秒时间，每次都不同；改前只要标记不同就算拖动，每次心跳都让录音路径立即重排。
改后按上次位置、上次倍速与经过的时间算“应该在的范围”，超出 3 秒才算拖动。模拟环境，不调用模型。
"""

from __future__ import annotations

from datetime import timedelta

import pytest
from sqlalchemy import update

from tests.conftest import login
from tests.test_audio_path import _start as _start_audio
from tests.test_human_path import _job, _translation_profile, _video
from vco.app.common import utcnow
from vco.db import session_scope
from vco.models import Job

T0 = 1_700_000_000_000  # 上次报位置时插件读位置的时间（毫秒）
FAR = timedelta(days=1)


def _dragged(client, job_id: str, last: dict, position_ms: int, epoch: int, rate: float = 1.0) -> bool:
    """先把上次位置设为 last、把下次处理时间推到一天后，再报一次位置：处理时间被提到现在就是判为拖动。"""
    with session_scope() as db:
        db.execute(update(Job).where(Job.id == job_id).values(playback=last, run_after=utcnow() + FAR))
    r = client.post(f"/api/v1/jobs/{job_id}/playback", json={"position_ms": position_ms, "rate": rate, "epoch": epoch})
    assert r.status_code == 200, r.text
    with session_scope() as db:
        return db.get(Job, job_id).run_after < utcnow() + timedelta(hours=1)


@pytest.mark.parametrize(
    ("name", "last", "position_ms", "epoch", "rate", "drag"),
    [
        # 正常播放与暂停：不算拖动（改前三种都算）
        ("1 倍速 30 秒后前进 30 秒（平时的心跳）", {"position_ms": 60_000, "rate": 1.0, "epoch": T0}, 90_000, T0 + 30_000, 1.0, False),
        ("4 倍速 2 秒后前进 8 秒（字幕缓冲时的心跳）", {"position_ms": 60_000, "rate": 4.0, "epoch": T0}, 68_000, T0 + 2_000, 4.0, False),
        ("暂停 30 秒位置不变", {"position_ms": 60_000, "rate": 1.0, "epoch": T0}, 60_000, T0 + 30_000, 1.0, False),
        ("往回不到 3 秒", {"position_ms": 60_000, "rate": 1.0, "epoch": T0}, 58_000, T0 + 1_000, 1.0, False),
        # 真正的拖动：算
        ("往回 5 秒", {"position_ms": 60_000, "rate": 1.0, "epoch": T0}, 55_000, T0 + 1_000, 1.0, True),
        ("往前比预期多跳 10 秒", {"position_ms": 60_000, "rate": 1.0, "epoch": T0}, 72_000, T0 + 2_000, 1.0, True),
        ("倍速按上次的算：1 倍速 2 秒后前进 8 秒", {"position_ms": 60_000, "rate": 1.0, "epoch": T0}, 68_000, T0 + 2_000, 4.0, True),
        # 后端不知道是否暂停：暂停时往前拖，不超过“经过的秒数 × 倍速 + 3 秒”的不算拖动（审查低-2，固定现有行为；处理程序约每秒照常重排一次）
        ("暂停 30 秒期间往前拖 20 秒", {"position_ms": 60_000, "rate": 1.0, "epoch": T0}, 80_000, T0 + 30_000, 1.0, False),
        ("暂停 30 秒期间往前拖 40 秒", {"position_ms": 60_000, "rate": 1.0, "epoch": T0}, 100_000, T0 + 30_000, 1.0, True),
        # 还没报过位置（开始时 epoch 为 0）：照旧（标记不同或位置差超过 3 秒算拖动）
        ("第一次报位置", {"position_ms": 0, "rate": 1.0, "epoch": 0}, 1_000, T0, 1.0, True),
        ("没报过、标记仍为 0、位置差不到 3 秒", {"position_ms": 0, "rate": 1.0, "epoch": 0}, 1_000, 0, 1.0, False),
        ("没报过、标记仍为 0、位置差超过 3 秒", {"position_ms": 0, "rate": 1.0, "epoch": 0}, 25_000, 0, 1.0, True),
    ],
)
def test_audio_drag_by_expected_range(client, name, last, position_ms, epoch, rate, drag):
    job_id = _start_audio(client)
    assert _dragged(client, job_id, last, position_ms, epoch, rate) is drag, name


def test_old_epoch_still_rejected(client):
    job_id = _start_audio(client)
    last = {"position_ms": 60_000, "rate": 1.0, "epoch": T0}
    assert _dragged(client, job_id, last, 10_000, T0 - 1) is False
    with session_scope() as db:
        assert db.get(Job, job_id).playback == last  # 旧标记不覆盖新位置


def test_new_position_saved(client):
    job_id = _start_audio(client)
    _dragged(client, job_id, {"position_ms": 60_000, "rate": 1.0, "epoch": T0}, 90_000, T0 + 30_000, 1.5)
    with session_scope() as db:
        assert db.get(Job, job_id).playback == {"position_ms": 90_000, "rate": 1.5, "epoch": T0 + 30_000}


def test_human_path_unchanged(client):
    """人工字幕路径不按播放位置重排：报位置不动下次处理时间（与改前相同）。"""
    login(client)
    job_id = _job(client, _video(client), _translation_profile(client))
    assert _dragged(client, job_id, {"position_ms": 60_000, "rate": 1.0, "epoch": T0}, 5_000, T0 + 1_000) is False
