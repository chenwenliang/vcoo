"""PLAN-015-v1-C6 第 2 版：性能、代码整理与测试杂项（ISS-150 中 R-P2-7 与 P3 其余）。

编号对应 Plan 第四节。T2：任务处理统一用数据库时间（Q2 = B）。测试里只有一台电脑，所以把程序看到的“本机时间”
（各模块里的 utcnow）故意调快 / 调慢，模拟“处理程序 / API 在另一台钟不准的机器上”；数据库时间不变。
分两组调：api（app.jobs、app.audio、app.source_track，API 收声音、报位置、改状态都经这里）与 worker（worker.*）。
全部用模拟模型服务（费用 0）。
"""

from __future__ import annotations

import ast
import json
import tomllib
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from sqlalchemy import func, select, text, update

from tests import s3_plugin as P
from tests.conftest import ROOT, login
from tests.test_audio_path import Capture, _start, speech
from tests.test_human_path import _cues, _job, _translation_profile, _upload
from tests.test_human_path import _video as _human_video
from vco.config import get_settings
from vco.db import session_scope
from vco.models import Job, JobChunk, ModelProfile, ProviderBudget, TemporaryAsset, WorkItem
from vco.worker import audio as A
from vco.worker import engine as E
from vco.worker import human
from vco.worker import main as worker

REPO = ROOT.parents[1]
API = ("vco.app.jobs", "vco.app.audio", "vco.app.source_track", "vco.app.dashboard")  # dashboard：后台看板的处理程序报到（审查中-1）
WORKER = ("vco.worker.engine", "vco.worker.human", "vco.worker.main", "vco.worker.audio")
TOL = 10  # 秒：写下的时间与“数据库时间 + 时长”相差不超过这么多算对（远小于模拟的钟差）


@pytest.fixture(autouse=True)
def _fast(monkeypatch):
    monkeypatch.setattr(A, "SETTLE_S", 0.0)
    monkeypatch.setattr("vco.adapters.http_call.time.sleep", lambda s: None)
    P.LIVE.clear()
    yield
    P.LIVE.clear()


@pytest.fixture
def skew(monkeypatch):
    """skew(api=秒, worker=秒)：把这一组模块看到的本机时间调快（正）/ 调慢（负）"""

    def set_(api: float = 0, worker: float = 0):
        # 共用模块 vco.app.common 也调（取数据库时间的函数若偷偷改用本机时间，也会按错的钟算，T8 M11）：跟着调了钟差的那一组
        for mods, s in ((API, api), (WORKER, worker), (("vco.app.common",), worker or api)):
            for m in mods:
                monkeypatch.setattr(f"{m}.utcnow", (lambda s=s: datetime.now(UTC) + timedelta(seconds=s)), raising=False)

    return set_


def dbnow() -> datetime:
    with session_scope() as db:
        return db.scalar(text("select clock_timestamp()"))


def near(t: datetime | None, expect: datetime, tol: float = TOL) -> bool:
    return t is not None and abs((t - expect).total_seconds()) < tol


def _queued(client) -> tuple[str, int]:
    """录音任务：上传 3 秒有声 + 1 秒静音，安排一次，得到一个排队中的识别工作项"""
    job_id = _start(client)
    Capture(client, job_id).send(speech([(3.0, True), (1.0, False)]))
    with session_scope() as db:
        db.execute(update(Job).where(Job.id == job_id).values(run_after=text("clock_timestamp() - interval '1 second'")))
    worker.process_one("w1")
    with session_scope() as db:
        it = db.scalars(select(WorkItem).where(WorkItem.job_id == job_id, WorkItem.status == "queued")).first()
        assert it is not None and it.kind == "asr"
        return job_id, it.id


def _lease(item_id: int, sql: str) -> None:
    with session_scope() as db:
        db.execute(update(WorkItem).where(WorkItem.id == item_id).values(status="leased", lease_owner="w9:s0", attempts=0, lease_expires_at=text(sql)))


# ---------------- T2a 工作租约 ----------------


@pytest.mark.parametrize("s", [120, -120])
def test_t2a_claim_lease_by_db_time(client, skew, s):
    _job_id, item_id = _queued(client)
    skew(worker=s)
    with session_scope() as db:
        assert E.claim_item(db, "w1:s0") == item_id
    with session_scope() as db:
        it = db.get(WorkItem, item_id)
        assert near(it.lease_expires_at, dbnow() + timedelta(seconds=A.ASR_LEASE_S))


def test_t2a_reclaim_not_early_when_host_fast(client, skew):
    """租约还有 60 秒（数据库时间），处理程序的钟快 120 秒：不能当成过期收回（否则同一段做两次、多付一次费）"""
    job_id, item_id = _queued(client)
    _lease(item_id, "clock_timestamp() + interval '60 seconds'")
    skew(worker=120)
    with session_scope() as db:
        E._reclaim(db, db.get(Job, job_id))
    with session_scope() as db:
        assert db.get(WorkItem, item_id).status == "leased"


def test_t2a_reclaim_on_time_when_host_slow(client, skew):
    """租约已过期 5 秒（数据库时间），处理程序的钟慢 120 秒：照样按时收回"""
    job_id, item_id = _queued(client)
    _lease(item_id, "clock_timestamp() - interval '5 seconds'")
    skew(worker=-120)
    with session_scope() as db:
        E._reclaim(db, db.get(Job, job_id))
    with session_scope() as db:
        assert db.get(WorkItem, item_id).status == "queued"


@pytest.mark.parametrize("s", [120, -120])
def test_t2a_human_job_lease_by_db_time(client, skew, s):
    login(client)
    job_id = _job(client, _human_video(client), _translation_profile(client))
    _upload(client, job_id, _cues(10))
    worker.process_one("w1")  # probing → running
    skew(worker=s)
    with session_scope() as db:
        assert worker.claim(db, "w1") == job_id
        job = worker._locked_job(db, job_id, "w1")
        assert human.plan_batch(db, job) is not None
    with session_scope() as db:
        assert near(db.get(Job, job_id).lease_expires_at, dbnow() + timedelta(seconds=human.CALL_LEASE_S))


# ---------------- T2b 稍后再试、出错等待、限流等待 ----------------


@pytest.mark.parametrize("s", [120, -120])
def test_t2b_release_not_before_by_db_time(client, skew, s):
    _job_id, item_id = _queued(client)
    skew(worker=s)
    with session_scope() as db:
        E._release(db.get(WorkItem, item_id), "queued", 30)
    with session_scope() as db:
        assert near(db.get(WorkItem, item_id).not_before, dbnow() + timedelta(seconds=30))


def test_t2b_budget_pause_by_db_time(client, skew):
    job_id, _item_id = _queued(client)
    with session_scope() as db:
        pid = db.get(Job, job_id).config_snapshot["asr_profile_id"]
    skew(worker=-120)
    with session_scope() as db:
        E.budget_result(db, pid, False, 60)
    with session_scope() as db:
        assert near(db.get(ProviderBudget, pid).paused_until, dbnow() + timedelta(seconds=60))
    skew(worker=120)  # 钟快：暂停还没到期（数据库时间还差 60 秒），不能开始新调用
    with session_scope() as db:
        assert E.take_budget(db, pid) is False


@pytest.mark.worker_errors_expected
def test_t2b_error_wait_by_db_time_and_db_time_failure(client, skew, monkeypatch):
    """取数据库时间失败：这一步回滚、按意外出错处理（不改用本机时间顶替）；出错后的等待按数据库时间写"""
    job_id, _item_id = _queued(client)
    with session_scope() as db:
        before = dict(db.get(Job, job_id).capture or {})
        db.execute(update(Job).where(Job.id == job_id).values(run_after=text("clock_timestamp() - interval '1 second'")))

    def boom(db):
        raise RuntimeError("取不到数据库时间")

    monkeypatch.setattr("vco.worker.engine.db_now", boom, raising=False)
    skew(worker=120)
    assert worker.process_one("w1")
    with session_scope() as db:
        job = db.get(Job, job_id)
        assert job.error_streak == 1 and (job.capture or {}) == before
        assert near(job.error_retry_at, dbnow() + timedelta(seconds=get_settings().worker_error_wait_s))


def test_t2b_api_sees_provider_wait_by_db_time(client, skew):
    """处理程序写下“服务商限流等到几点”（数据库时间 + 60 秒）；API 的钟快 120 秒，收到声音时仍要知道还在等、不提前叫醒处理程序"""
    job_id = _start(client)
    cap = Capture(client, job_id)
    cap.send(speech([(1.0, True)]), flush=True)
    until = dbnow() + timedelta(seconds=60)
    with session_scope() as db:
        job = db.get(Job, job_id)
        db.execute(update(Job).where(Job.id == job_id).values(capture={**(job.capture or {}), "wait_until": until.isoformat()}, run_after=until))
    skew(api=120)
    assert cap.send(speech([(1.0, True)]), flush=True)[0].status_code == 200
    with session_scope() as db:
        assert near(db.get(Job, job_id).run_after, until, 2)
    assert client.get(f"/api/v1/jobs/{job_id}").json()["rate_limited"] is True


# ---------------- T2c 录音多久没动静 ----------------


def test_t2c_fresh_audio_not_lost_when_api_clock_slow(client, skew):
    """API 的钟慢 400 秒（超过判定时长 5 分钟）：刚收到声音的任务，处理程序不能判为“插件已经不在”"""
    job_id = _start(client)
    skew(api=-400)
    Capture(client, job_id).send(speech([(1.0, True)]), flush=True)
    with session_scope() as db:
        db.execute(update(Job).where(Job.id == job_id).values(run_after=text("clock_timestamp() - interval '1 second'")))
    worker.process_one("w1")
    with session_scope() as db:
        assert not (db.get(Job, job_id).capture or {}).get("ended")


def test_t2c_really_lost_still_ends(client):
    job_id = _start(client)
    Capture(client, job_id).send(speech([(1.0, True)]), flush=True)
    old = dbnow() - timedelta(seconds=A.LOST_S + 60)
    with session_scope() as db:
        job = db.get(Job, job_id)
        db.execute(update(Job).where(Job.id == job_id).values(capture={**(job.capture or {}), "seen": old.isoformat()}, run_after=text("clock_timestamp() - interval '1 second'")))
    worker.process_one("w1")
    with session_scope() as db:
        cap = db.get(Job, job_id).capture or {}
        assert cap.get("ended") and cap.get("reason") == "lost"


# ---------------- T2d 按“过了多久”判断的几处 ----------------


def test_t2d_blocked_not_expired_early(client, skew):
    """“需要处理”才 23 小时（数据库时间），处理程序的钟快 2 小时：不能提前自动停止"""
    login(client)
    job_id = _job(client, _human_video(client), _translation_profile(client, usable=False))
    worker.process_one("w1")
    with session_scope() as db:
        assert db.get(Job, job_id).status == "blocked_configuration"
        db.execute(update(Job).where(Job.id == job_id).values(updated_at=text("clock_timestamp() - interval '23 hours'")))
    skew(worker=7200)
    with session_scope() as db:
        assert worker.expire_blocked(db) == 0
    with session_scope() as db:
        assert db.get(Job, job_id).status == "blocked_configuration"


def test_t2d_track_wait_not_early(client, skew):
    """等平台字幕：刚进入等待（数据库时间），处理程序的钟快 3 分钟：不能判为“没等到字幕”"""
    login(client)
    job_id = _job(client, _human_video(client), _translation_profile(client))
    worker.process_one("w1")
    with session_scope() as db:
        assert db.get(Job, job_id).status == "awaiting_capture"
        db.execute(update(Job).where(Job.id == job_id).values(run_after=text("clock_timestamp() - interval '1 second'")))
    skew(worker=human.TRACK_WAIT_S + 60)
    worker.process_one("w1")
    with session_scope() as db:
        assert db.get(Job, job_id).status == "awaiting_capture"


def test_t2d_last_chunk_age_by_db_time(client, skew):
    job_id = _start(client)
    Capture(client, job_id).send(speech([(1.0, True)]), flush=True)
    skew(worker=120)
    with session_scope() as db:
        # S3 起按最后收到的一段算“多久没有新声音”（_quiet_s，切到末尾的这段 idle_ms = 0）；仍按数据库时间，不受处理程序的钟影响
        assert 0 <= A._quiet_s(db, db.get(Job, job_id), 0) < TOL


def test_t2d_temp_audio_not_purged_early(client, skew):
    """录音还在进行、临时声音 1 小时后才过期（数据库时间），处理程序的钟快 2 小时：不能删"""
    job_id = _start(client)
    Capture(client, job_id).send(speech([(1.0, True)]), flush=True)
    with session_scope() as db:
        db.execute(update(TemporaryAsset).where(TemporaryAsset.job_id == job_id).values(expires_at=text("clock_timestamp() + interval '1 hour'")))
    skew(worker=7200)
    with session_scope() as db:
        A.purge_finished(db)
    with session_scope() as db:
        assert db.scalars(select(TemporaryAsset).where(TemporaryAsset.job_id == job_id)).one().deleted_at is None


@pytest.mark.parametrize("s", [120, -120])
def test_t2d_state_times_by_db_time(client, skew, s):
    """API 一侧写下的状态变化时间、录音最近动静、临时声音过期时间都按数据库时间（处理程序拿来比）"""
    job_id = _start(client)
    skew(api=s)
    Capture(client, job_id).send(speech([(1.0, True)]), flush=True)
    client.post(f"/api/v1/jobs/{job_id}/playback", json={"position_ms": 1000, "rate": 1.0, "epoch": 1})
    now = dbnow()
    with session_scope() as db:
        job = db.get(Job, job_id)
        cap = job.capture or {}
        assert near(job.updated_at, now) and near(datetime.fromisoformat(cap["seen"]), now) and near(datetime.fromisoformat(cap["pos_at"]), now)
        asset = db.scalars(select(TemporaryAsset).where(TemporaryAsset.job_id == job_id)).one()
        assert near(asset.expires_at, now + timedelta(hours=get_settings().temp_audio_max_h))


# ---------------- T2f 不再混用 ----------------

PIPELINE = ("vco/worker/engine.py", "vco/worker/human.py", "vco/worker/main.py", "vco/worker/audio.py", "vco/app/jobs.py", "vco/app/audio.py", "vco/app/source_track.py")
# 允许继续用本机时间的（第一节第 2 条“不在这一条里的”、第二节第 2 条“不改的”）：只记录、或只在 API 自己写自己用的时间。文件 → 函数 → 次数。
# 检查范围（审查低-2）：只数直接写 utcnow() 的调用、只看普通函数；datetime.now(UTC)、common.utcnow()、async 函数里的写法查不到（现在这几个文件里都没有）
RECORD_ONLY = {
    "vco/worker/main.py": {"record_mode": 2},  # 模拟模式标记的更新时间（只记录）
    "vco/app/jobs.py": {"upsert_cue": 1, "create_job": 1, "update_playback": 1},  # 译文行更新时刻（只记录）、资料库卡片排序时刻（资料库排序，不在范围）、预读失败记录时刻（只记录）
    "vco/app/audio.py": {"_remove_and_record": 1, "capture_end": 1},  # 临时声音删除时刻、录音结束时刻
}


def _host_time_calls(path: str) -> dict[str, int]:
    out: dict[str, int] = {}
    for fn in ast.walk(ast.parse((ROOT / path).read_text())):
        if isinstance(fn, ast.FunctionDef):
            n = sum(1 for c in ast.walk(fn) if isinstance(c, ast.Call) and getattr(c.func, "id", None) == "utcnow")
            if n:
                out[fn.name] = out.get(fn.name, 0) + n
    return out


@pytest.mark.parametrize("path", PIPELINE)
def test_t2f_pipeline_uses_db_time(path):
    assert _host_time_calls(path) == RECORD_ONLY.get(path, {})


# ---------------- T3 导入整理 ----------------


def _inner_imports(path: str) -> list[str]:
    tree = ast.parse((ROOT / path).read_text())
    out = []
    for fn in ast.walk(tree):
        if isinstance(fn, ast.FunctionDef):
            out += [n.module for n in ast.walk(fn) if isinstance(n, ast.ImportFrom) and n.module]
    return out


def test_t3_profile_rule_not_imported_from_worker_entry():
    for path in ("vco/worker/engine.py", "vco/worker/human.py"):
        assert "vco.worker.main" not in _inner_imports(path), path


def test_t3_http_call_imports_config_at_top():
    assert "vco.config" not in _inner_imports("vco/adapters/http_call.py")


# ---------------- T5 构建含管理后台、T6 去掉 pytest-asyncio ----------------


def test_t5_root_build_includes_admin():
    build = json.loads((REPO / "package.json").read_text())["scripts"]["build"]
    assert all(w in build for w in ("@vco/web", "@vco/admin", "@vco/extension")), build


def test_t6_no_pytest_asyncio():
    py = tomllib.loads((ROOT / "pyproject.toml").read_text())
    assert not any(d.startswith("pytest-asyncio") for d in py["project"]["optional-dependencies"]["test"])
    assert "asyncio_mode" not in py["tool"]["pytest"]["ini_options"]
    assert "pytest-asyncio" not in (ROOT / "requirements.lock").read_text()


def test_t7_tmp_ignored():
    assert "/tmp/" in (REPO / ".gitignore").read_text().split()  # 只忽略仓库根目录的 tmp/（审查低-6）


# ---------------- T4 带数据整条升级（迁移只在空库上测过，P3） ----------------

MIG_DB = "vco_test_mig_c6"
FIRST = "bedbe6755d42"  # 第一个迁移（m1 initial schema）
# 在一个子进程里一步一步升 / 降，每步打印到了哪个版本（每步各开一个子进程太慢）
STEPPER = """
import sys
from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
cfg = Config("alembic.ini")
script = ScriptDirectory.from_config(cfg)
order = [r.revision for r in reversed(list(script.walk_revisions()))]
direction, target = sys.argv[1], sys.argv[2]
if direction == "up":
    for rev in order[order.index(sys.argv[3]) + 1:]:
        command.upgrade(cfg, rev)
        print("up", rev, flush=True)
else:
    for rev in reversed(order[order.index(target):-1]):
        command.downgrade(cfg, rev)
        print("down", rev, flush=True)
"""

SEED = [
    "insert into users (id, email) values ('u1', 'mig@example.com')",
    "insert into videos (id, platform, platform_video_id, canonical_url, duration_ms) values ('v1', 'youtube', 'dQw4w9WgXcQ', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 600000)",
    "insert into provider_credentials (id, owner_id, protocol, endpoint, encrypted_secret, nonce, key_version, mask) values ('c1', 'u1', 'openai_compatible', 'https://api.example.com/v1', '\\x00', '\\x00', 1, 'sk-…0000')",
    "insert into model_profiles (id, owner_id, purpose, protocol, endpoint, model, credential_id, capabilities, test_status, created_at, updated_at) "
    "values ('p1', 'u1', 'translation', 'openai_compatible', 'https://api.example.com/v1', 'm-translate', 'c1', '{\"translate\": \"supported\"}', 'passed', now() - interval '2 days', now() - interval '2 days')",
    "insert into sessions (id, user_id, kind, token_hash, expires_at) values ('s1', 'u1', 'web', 'h1', now() + interval '30 days')",
    "insert into source_tracks (id, owner_id, video_id, source_type, language) values ('t1', 'u1', 'v1', 'human_caption', 'en')",
    "insert into source_cues (track_id, cue_id, start_ms, end_ms, text) values ('t1', 'c1', 0, 1500, 'Hello there,'), ('t1', 'c2', 1500, 3000, 'my friend.'), ('t1', 'c3', 3000, 4500, 'Bye.')",
    "insert into subtitle_versions (id, owner_id, video_id, source_track_id, source_language, target_language, domain_id, domain_hash, status) "
    "values ('sv1', 'u1', 'v1', 't1', 'en', 'zh-Hans', 'general', 'h', 'complete')",
    "insert into jobs (id, owner_id, video_id, version_id, mode, source_policy, status, config_snapshot, idempotency_key, request_hash, finished_at) "
    "values ('j1', 'u1', 'v1', 'sv1', 'generate', 'human_then_audio', 'completed', '{\"source_path\": \"human_caption\", \"target_language\": \"zh-Hans\"}', 'k1', 'r1', now())",
    "insert into translated_cues (version_id, cue_id, revision, start_ms, end_ms, source_text, target_text, finalized) values "
    "('sv1', 'c1', 1, 0, 1500, 'Hello there,', '你好，', true), ('sv1', 'c2', 1, 1500, 3000, 'my friend.', '朋友。', true), ('sv1', 'c3', 1, 3000, 4500, 'Bye.', '再见。', true)",
    "insert into job_chunks (job_id, epoch, seq, sample_start, sample_end, checksum) values ('j1', 0, 0, 0, 48000, 'x')",
    "insert into job_events (job_id, event_seq, type, payload) values ('j1', 1, 'job.state', '{\"status\": \"completed\"}')",
    "insert into library_items (id, owner_id, video_id, subtitle_version_id, title) values ('l1', 'u1', 'v1', 'sv1', 'Demo')",
    "insert into processed_intervals (job_id, stage, start_ms, end_ms, result_type) values ('j1', 'transcribed', 0, 4500, 'speech')",
    "insert into temporary_assets (id, owner_id, job_id, storage_key, kind, expires_at) values ('ta1', 'u1', 'j1', 'audio/j1', 'audio', now() + interval '1 day')",
    "insert into usage_records (owner_id, job_id, profile_id, protocol, operation, tokens_in, tokens_out, outcome) values ('u1', 'j1', 'p1', 'openai_compatible', 'translate', 10, 8, 'ok')",
    "insert into watch_progress (id, owner_id, video_id, library_item_id, position_ms) values ('w1', 'u1', 'v1', 'l1', 1200)",
]
KEPT = {"users": 1, "videos": 1, "model_profiles": 1, "sessions": 1, "source_cues": 3, "subtitle_versions": 1, "jobs": 1, "translated_cues": 3, "job_chunks": 1,
        "job_events": 1, "library_items": 1, "processed_intervals": 1, "temporary_assets": 1, "usage_records": 1, "watch_progress": 1}


def test_t4_migrations_step_by_step_with_rows():
    import os
    import subprocess
    import sys

    from sqlalchemy import create_engine

    url = f"postgresql+psycopg://vco:vco-dev-only@127.0.0.1:5432/{MIG_DB}"
    env = {**os.environ, "VCO_DATABASE_URL": url}
    subprocess.run(["dropdb", "--if-exists", MIG_DB], check=True)
    subprocess.run(["createdb", "-O", "vco", MIG_DB], check=True)
    eng = create_engine(url)

    def step(*args) -> list[str]:
        r = subprocess.run([sys.executable, "-c", STEPPER, *args], cwd=ROOT, env=env, capture_output=True, text=True)
        assert r.returncode == 0, r.stdout[-2000:] + r.stderr[-4000:]  # 哪一步升 / 降不了：输出最后一行之后那一步
        return r.stdout.split()

    def check() -> None:
        with eng.connect() as c:
            for t, n in KEPT.items():
                assert c.scalar(text(f"select count(*) from {t}")) == n, t
            assert c.scalar(text("select status from jobs where id = 'j1'")) == "completed"
            assert dict(c.execute(text("select cue_id, target_text from translated_cues")).all()) == {"c1": "你好，", "c2": "朋友。", "c3": "再见。"}

    try:
        subprocess.run([sys.executable, "-m", "alembic", "upgrade", FIRST], cwd=ROOT, env=env, check=True, capture_output=True)
        with eng.begin() as c:
            for sql in SEED:
                c.execute(text(sql))
        ups = step("up", "head", FIRST)
        assert len(ups) // 2 == len(list((ROOT / "migrations" / "versions").glob("*.py"))) - 1  # 第一个之后的每一个迁移都升过
        check()
        with eng.connect() as c:
            # 后来的迁移补填的字段（F08.1-v2 整句编号、F10.9 用量记录的模型与域名）
            assert dict(c.execute(text("select cue_id, sentence_id from translated_cues")).all()) == {"c1": "c1", "c2": "c1", "c3": "c3"}
            assert c.execute(text("select model, endpoint_host from usage_records")).one() == ("m-translate", "api.example.com")
        downs = step("down", FIRST)
        assert downs[-1] == FIRST
        with eng.connect() as c:
            assert c.scalar(text("select version_num from alembic_version")) == FIRST
        check()
        step("up", "head", FIRST)
        check()
    finally:
        eng.dispose()
        subprocess.run(["dropdb", "--if-exists", MIG_DB], check=False)


# ---------------- T1b / T1c 每天定时多算好常用画面（Q10 = A） ----------------

D_TODAY = __import__("datetime").date(2026, 10, 22)
D_NOW = datetime(2026, 10, 22, 4, 0, tzinfo=UTC)  # 北京时间 12:00（与 test_dashboard.py 相同）
ADMIN = "/api/v1/admin"


@pytest.fixture
def dash(app, monkeypatch):
    """看板模拟数据（tests/dashboard_data.seed 的小规模），按北京时间 10-22 算到 10-21；每类只预先算前 2 个值，便于测“第 3 个仍现算”。"""
    from tests.admin_helpers import admin_client, super_admin
    from tests.dashboard_data import seed
    from vco.app import dashboard as D

    monkeypatch.setattr(D, "utcnow", lambda: D_NOW)
    monkeypatch.setattr("tests.dashboard_data.today", lambda: D_TODAY)
    monkeypatch.setattr(get_settings(), "dashboard_prebuild_top_n", 2)
    with session_scope() as db:
        seed(db, "normal", users=160, days=120, rec_days=45)
    with session_scope() as db:
        assert D.build(db, get_settings(), now=D_NOW)
    loads: list[int] = []
    real = D.load
    monkeypatch.setattr(D, "load", lambda db, s: (loads.append(1), real(db, s))[1])
    with admin_client(app) as c:
        super_admin(c)
        yield c, loads, real


def _ranked(real, key):
    from collections import Counter

    with session_scope() as db:
        data = real(db, get_settings())
    rows = data.users.values() if key == "country" else data.jobs
    return [v for v, _ in sorted(Counter(x[key] for x in rows).items(), key=lambda x: (-x[1], x[0]))]


def test_t1b_common_views_served_without_recompute(dash):
    c, loads, real = dash
    y = D_TODAY - timedelta(days=1)
    for key in ("country", "pair", "platform"):
        vals = _ranked(real, key)
        for v in vals[:2]:
            for n in get_settings().dashboard_ranges:
                r = c.get(f"{ADMIN}/dashboard", params={"days": n, key: v})
                assert r.status_code == 200 and r.json()["meta"]["yesterday"] == y.isoformat()
        assert loads == [], key  # 前 2 个值：直接用算好的，不读数据
        if len(vals) > 2:
            assert c.get(f"{ADMIN}/dashboard", params={"days": 30, key: vals[2]}).status_code == 200
            assert loads == [1], key  # 第 3 个：照旧现算
            loads.clear()
    for n in (7, 90, 180):
        r = c.get(f"{ADMIN}/dashboard/metric/M3", params={"from": (y - timedelta(days=n - 1)).isoformat(), "to": y.isoformat()})
        assert r.status_code == 200 and r.json()["from"] == (y - timedelta(days=n - 1)).isoformat()
    assert loads == []  # 详情页 7 / 90 / 180 天：直接用算好的
    assert c.get(f"{ADMIN}/dashboard/metric/M3", params={"from": (y - timedelta(days=9)).isoformat(), "to": y.isoformat()}).status_code == 200
    assert c.get(f"{ADMIN}/dashboard", params={"days": 30, "country": _ranked(real, "country")[0], "platform": "youtube"}).status_code == 200
    assert loads == [1, 1]  # 自定日期、两个筛选一起：照旧现算


def test_t1c_common_views_same_as_fresh(dash):
    """预先算好的与打开时现算的结果相同（同一份数据）"""
    from vco.app import dashboard as D
    from vco.models import DashboardCache

    _c, _loads, real = dash
    s = get_settings()
    with session_scope() as db:
        data = real(db, s)
        views = D.common_views(data)
        assert len(views) == 3 * (2 + 2 + 2) + 3 * len(D.DEFS)  # 3 个范围 × 每类 2 个值；每个详情页 7 / 90 / 180 天
        for key, fn in views:
            row = db.scalars(select(DashboardCache).where(DashboardCache.pkey == D._pkey(key), DashboardCache.asof == data.yesterday)).one()
            assert row.scheduled is False  # 算作当天的结果，第二天由 purge 删掉
            fresh = D._payload(data, fn)
            assert _same(row.payload, fresh), key
    with session_scope() as db:
        D.purge(db, s)  # 当天的维护清理：当天多算的常用画面不能删（审查低-1）
        n = db.scalar(select(func.count()).select_from(DashboardCache).where(DashboardCache.scheduled.is_(False), DashboardCache.asof == D_TODAY - timedelta(days=1)))
        assert n == len(views)


def _same(x, y) -> bool:
    """浮点数按相对误差 1e-9 比（load 的查询没有规定顺序，同一份代码跑两次，费用加法的尾数会差 1e-15 左右，见 docs/m8/C6/evidence/dashboard/compare-old-new.txt“改前对改前”）"""
    import math

    if isinstance(x, float) or isinstance(y, float):
        return isinstance(x, (int, float)) and isinstance(y, (int, float)) and math.isclose(x, y, rel_tol=1e-9, abs_tol=1e-12)
    if isinstance(x, dict):
        return isinstance(y, dict) and x.keys() == y.keys() and all(_same(x[k], y[k]) for k in x)
    if isinstance(x, list):
        return isinstance(y, list) and len(x) == len(y) and all(_same(p, q) for p, q in zip(x, y))
    return x == y


# ---------------- T8 取的是“此刻”的时间 ----------------


def test_t8_db_now_is_current():
    """同一个事务里过了 1 秒再取：要比事务开始时晚（clock_timestamp，不是 now()，第二节第 2 条）"""
    from vco.app.common import db_now

    with session_scope() as db:
        start = db.scalar(text("select now()"))
        db.execute(text("select pg_sleep(1.1)"))
        assert (db_now(db) - start).total_seconds() >= 1


# ---------------- 审查后补（中-1、低-1）：钟不准时的其余几处 ----------------


@pytest.mark.parametrize(("s", "ago", "state"), [(120, 3, "ok"), (-120, 60, "bad")])
def test_t2d_worker_status_by_db_time(skew, s, ago, state):
    """后台看板“处理程序有没有在报到”：报到时间由数据库记，API 的钟差 120 秒（判定界限 30 秒）也要显示对（审查中-1）：
    钟快时刚报到的不能显示成中断，钟慢时 60 秒没报到的不能显示成正常"""
    from vco.app import dashboard as D
    from vco.models import WorkerHeartbeat

    with session_scope() as db:
        db.add(WorkerHeartbeat(worker_id="w1", host="h", started_at=text("clock_timestamp()"), seen_at=text(f"clock_timestamp() - interval '{ago} seconds'")))
    skew(api=s)
    with session_scope() as db:
        w = D.worker_status(db, get_settings())
    assert w["state"] == state and abs(w["ago_s"] - ago) < TOL


def test_t2d_drain_wait_not_early(client, skew):
    """接着生成等上一个任务收尾：才等了几秒（数据库时间），处理程序的钟快过等待上限：仍要等，不能提前开始（同一段识别两次）"""
    from tests.test_audio_path import _wake
    from tests.test_c1 import _drain_then_continue
    from vco.models import AsrSegment

    first, second, _ver = _drain_then_continue(client)
    skew(worker=get_settings().continue_drain_wait_s + 100)
    for _ in range(3):
        _wake()
        with session_scope() as db:
            db.execute(update(Job).where(Job.id == first).values(run_after=text("clock_timestamp() + interval '1 hour'")))  # 第一次的收尾暂时不做
        worker.process_one("w1")
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(AsrSegment).where(AsrSegment.job_id == second)) == 0


def test_t2d_drain_limit_not_early(client, skew):
    """停止后收尾：刚停（数据库时间），处理程序的钟快 11 分钟（收尾上限 10 分钟）：不能当成收尾超时、丢掉剩下的声音"""
    job_id = _start(client)
    Capture(client, job_id).send(speech([(3.0, True), (1.0, False)]))
    assert client.post(f"/api/v1/jobs/{job_id}/cancel").json()["status"] == "cancelled"
    skew(worker=A.DRAIN_LIMIT.total_seconds() + 60)
    with session_scope() as db:
        db.execute(update(Job).where(Job.id == job_id).values(run_after=text("clock_timestamp() - interval '1 second'")))
    worker.process_one("w1")
    with session_scope() as db:
        assert db.get(Job, job_id).capture.get("drain") is True


def test_t2d_audio_rate_window_by_db_time(client, skew):
    """API 收声音“最近 1 分钟收了多少”：刚收满上限（收到时间由数据库记），API 的钟快 2 分钟：仍要拒收多出来的"""
    from vco.app import audio as app_audio

    job_id = _start(client)
    cap = Capture(client, job_id)
    assert cap.send(speech([(1.0, True)]), flush=True)[0].status_code == 200
    n = app_audio.RATE_MAX_AUDIO_S * 48_000
    with session_scope() as db:  # 刚收到的另外一批声音，正好到每分钟上限（收到时间由数据库填）
        db.add(JobChunk(job_id=job_id, epoch=9, seq=0, sample_start=0, sample_end=n, checksum="x", source="c"))
    skew(api=app_audio.RATE_WINDOW_S + 60)
    r = cap.send(speech([(1.0, True)]), flush=True)[0]
    assert r.status_code == 429 and r.json()["code"] == "audio.rate_limited"


@pytest.mark.parametrize("s", [120, -120])
def test_t2b_asr_rate_limited_wait_by_db_time(client, skew, s):
    """识别被服务商限流：写下的“等到几点”（API 拿来判断是否在等）与工作项的“稍后再试”按数据库时间"""
    import httpx

    from tests.test_audio_path import Fake

    job_id, item_id = _queued(client)
    skew(worker=s)
    fake = Fake(asr_plan=[httpx.Response(429, json={})])
    assert E.process_item("w1:s0", http_factory=fake.factory())
    now = dbnow()
    with session_scope() as db:
        until = datetime.fromisoformat(db.get(Job, job_id).capture["wait_until"])
        it = db.get(WorkItem, item_id)
        assert it.status == "queued" and near(it.not_before, until, 2)
        assert near(until, now + timedelta(seconds=10), 5)  # 第一次限流、服务没给等待时间：默认等 10 秒（engine._wait_s），不会差出 120 秒
