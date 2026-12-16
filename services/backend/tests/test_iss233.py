"""ISS-233（PLAN-035-v1 阶段一）：删除字幕与处理程序同时进行时会不会数据库互等——实测。

两边都走真实代码：删除走真实接口（用户删除一项、管理后台删除、删除账户；R5 用删除一个视频的全部），处理程序走真实的 engine.process_item，
R5 走真实的维护清理 worker.main.maintenance。
测试里只临时插一个“停一下”的点让两边碰在一起，由数据库自己判断会不会互等（deadlock_timeout 默认 1 秒）。

每个测试检查停点确实到了、对面确实在等、数据最后没被弄乱；R1、R2、R4 另外判“不能互等”（PLAN-040-v1，_no_deadlock），R3、R5 只记录、不判；
设了环境变量 VCO_ISS233_RESULTS=<文件夹> 时，把每次的结果追加写进 <文件夹>/results.jsonl，并且每个场景跑 3 次。
"""

from __future__ import annotations

import json
import os
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from pathlib import Path

import psycopg
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import func, select, update
from sqlalchemy.exc import OperationalError

from tests import s3_audio as S
from tests.admin_helpers import admin_client, super_admin
from tests.concurrency import wait_waiters
from tests.conftest import login
from tests.test_iss181_s3_worker import Fake, _start, _up, _wake
from tests.test_iss210 import _video_of
from tests.test_library import _seed, _uid
from vco.app import account, admin_content, deletion
from vco.app.audio import chunk_path
from vco.app.common import utcnow
from vco.db import session_scope
from vco.models import AsrSegment, Job, JobChunk, JobEvent, LibraryItem, ModelProfile, ProcessedInterval, SubtitleVersion, UsageRecord, User, WorkItem
from vco.worker import audio as A
from vco.worker import engine as E
from vco.worker import human
from vco.worker import main as worker

RESULTS = os.environ.get("VCO_ISS233_RESULTS")
REPS = range(3 if RESULTS else 1)
ENTRIES = ("user", "admin", "account")
WAIT_S = 15


@pytest.fixture(autouse=True)
def _fast(monkeypatch):
    monkeypatch.setattr(A, "SETTLE_S", 0.0)  # 不换 time.sleep：那是全局的，会让 wait_waiters 空转（独立审查低-4）；假服务都回答 200，用不到重试等待


class Gate:
    """第一次（或第 nth 次）调用时停住：通知测试“到了”，等测试放行后再调用原来的函数"""

    def __init__(self, nth: int = 1):
        self.reached, self.go = threading.Event(), threading.Event()
        self.nth, self.n = nth, 0
        self.lock = threading.Lock()

    def wrap(self, real):
        def f(*a, **k):
            with self.lock:
                self.n += 1
                mine = self.n == self.nth
            if mine:
                self.reached.set()
                assert self.go.wait(WAIT_S), "测试没有放行"
            return real(*a, **k)

        return f

    def arrived(self) -> None:
        assert self.reached.wait(WAIT_S), "停点没有到"


class _AudioProxy:
    """只换 deletion 模块里用到的 vco.app.audio.discard：处理程序走 vco.worker.audio → vco.app.audio.discard，不受影响"""

    def __init__(self, real, gate: Gate):
        self._real, self.discard = real, gate.wrap(real.discard)

    def __getattr__(self, name):
        return getattr(self._real, name)


def _deadlock(e: BaseException) -> bool:
    return isinstance(e, OperationalError) and isinstance(e.orig, psycopg.errors.DeadlockDetected)


class Observed:
    """记下这一次两边各发生了什么"""

    def __init__(self):
        self.delete_calls = 0
        self.delete_deadlocks = 0
        self.worker_errors: list[str] = []

    def count_delete(self, real):
        def f(*a, **k):
            self.delete_calls += 1
            try:
                return real(*a, **k)
            except Exception as e:
                if _deadlock(e):
                    self.delete_deadlocks += 1
                raise

        return f

    def watch_worker(self, real, step: str):
        def f(*a, **k):
            try:
                return real(*a, **k)
            except Exception as e:
                self.worker_errors.append(f"{step}:{'deadlock' if _deadlock(e) else type(e).__name__}")
                raise

        return f


def _setup_asr(client) -> tuple[str, str, str, Fake]:
    """一个录音路径的任务，传了一段 Opus 声音，处理程序已安排好一个排队中的识别工作项"""
    jid, profile = _start(client)
    _up(client, jid, S.body(0, 0, 0, 32_000))
    fake = Fake()
    _wake()
    worker.process_one("w1", http_factory=fake.factory())
    _wake()
    with session_scope() as db:
        items = db.scalars(select(WorkItem).where(WorkItem.job_id == jid, WorkItem.kind == "asr", WorkItem.status == "queued")).all()
        assert len(items) == 1, [(i.kind, i.status) for i in items]
        version = db.get(Job, jid).version_id
    return jid, version, profile, fake


def _setup_translate(client) -> tuple[str, str, str, Fake]:
    """在 _setup_asr 的基础上做完识别，处理程序已安排好一个排队中的翻译工作项"""
    jid, version, profile, fake = _setup_asr(client)
    assert E.process_item("w1:s0", http_factory=fake.factory())
    items: list = []
    for _ in range(5):
        _wake()
        worker.process_one("w1", http_factory=fake.factory())
        _wake()
        with session_scope() as db:
            items = db.scalars(select(WorkItem.id).where(WorkItem.job_id == jid, WorkItem.kind == "translate", WorkItem.status == "queued")).all()
        if items:
            break
    assert len(items) == 1, items
    return jid, version, profile, fake


def _as_server(app, c: TestClient) -> TestClient:
    """同一登录状态、但像正式环境一样把没接住的错误按统一处理回答（500 internal），而不是在测试里直接抛出"""
    q = TestClient(app, base_url=str(c.base_url), raise_server_exceptions=False)
    q.cookies = c.cookies
    q.headers.update(c.headers)
    return q


def _deleter(entry: str, client, app, version: str, monkeypatch, obs: Observed):
    """三种删除入口：返回发请求的函数；数删除被调用几次（多出来的就是自动重做）"""
    if entry == "user":
        monkeypatch.setattr(deletion, "delete_item", obs.count_delete(deletion.delete_item))
        with session_scope() as db:
            item = db.scalars(select(LibraryItem.id).where(LibraryItem.subtitle_version_id == version)).one()
        c = _as_server(app, client)
        return lambda: c.delete(f"/api/v1/library/{item}")
    if entry == "admin":
        monkeypatch.setattr(admin_content, "delete_versions", obs.count_delete(admin_content.delete_versions))
        ac = admin_client(app)
        super_admin(ac)
        c = _as_server(app, ac)
        return lambda: c.post("/api/v1/admin/content/delete", json={"ids": [version]})
    monkeypatch.setattr(account, "delete_account", obs.count_delete(account.delete_account))
    c = _as_server(app, client)
    return lambda: c.request("DELETE", "/api/v1/me", json={"confirm": True})


def _worker_run(fake: Fake, monkeypatch, obs: Observed):
    monkeypatch.setattr(E, "item_prepare", obs.watch_worker(E.item_prepare, "prepare"))
    monkeypatch.setattr(E, "item_save", obs.watch_worker(E.item_save, "save"))
    return lambda: E.process_item("w1:s0", http_factory=fake.factory())


def _final(jid: str, version: str, owner_email: str, asr_calls_during: int | None = None) -> dict:
    """asr_calls_during：两边同时进行的这段时间里，处理程序发出的识别调用次数（已发出的调用不能重做，最多 1 次）"""
    with session_scope() as db:
        v = db.get(SubtitleVersion, version)
        return {
            "asr_calls_during": asr_calls_during,
            "library_items": db.scalar(select(func.count()).select_from(LibraryItem).where(LibraryItem.subtitle_version_id == version)),
            "job": db.get(Job, jid) is not None,
            "version": v is not None,
            "version_public": v is not None and v.owner_id == deletion.PLATFORM_USER_ID,  # 有译文的：用户删除、删除账户时转为平台公共字幕（F10.5）
            "account": db.scalar(select(func.count()).select_from(User).where(User.email == owner_email)) == 1,
            "gaps_of_job": db.scalar(select(func.count()).select_from(ProcessedInterval).where(ProcessedInterval.job_id == jid)),
            "items_of_job": db.scalar(select(func.count()).select_from(WorkItem).where(WorkItem.job_id == jid)),
            "usage_without_job": db.scalar(select(func.count()).select_from(UsageRecord).where(UsageRecord.job_id.is_(None))),
        }


def _record(scenario: str, entry: str, rep: int, waited: str, resp, obs: Observed, final: dict) -> dict:
    body = resp.json() if resp.headers.get("content-type", "").startswith("application/json") else {}
    row = {
        "scenario": scenario,
        "entry": entry,
        "rep": rep,
        "executor": os.environ.get("VCO_TEST_WORKER_EXECUTOR") or "slots",
        "waited": waited,
        "status": resp.status_code,
        "code": body.get("code"),
        "delete_calls": obs.delete_calls,
        "delete_deadlocks": obs.delete_deadlocks,
        "worker_errors": obs.worker_errors,
        "final": final,
    }
    if RESULTS:
        Path(RESULTS).mkdir(parents=True, exist_ok=True)
        with open(Path(RESULTS) / "results.jsonl", "a", encoding="utf-8") as f:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")
    return row


def _consistent(row: dict) -> None:
    """不论互不互等，数据最后都不能乱：删除成功时任务没了、不留指向已删任务的记录，字幕删掉（用户删除、删除账户时有译文的转为平台公共字幕）；
    删除没成功时任务、字幕、资料库那一项和账户都还在，字幕还是本人的；已发出的识别调用没有重做"""
    f = row["final"]
    assert (f["asr_calls_during"] or 0) <= 1, row
    if row["status"] == 200:
        assert not f["job"] and f["gaps_of_job"] == 0 and f["items_of_job"] == 0, row
        assert not f["version"] or (row["entry"] != "admin" and f["version_public"]), row
        if row["entry"] == "account":
            assert not f["account"], row
    else:
        assert f["job"] and f["version"] and not f["version_public"] and f["library_items"] == 1 and f["account"], row


def _no_deadlock(row: dict) -> None:
    """R1、R2、R4：保存识别 / 翻译结果第一步先锁任务，和删除同序，只会一边等另一边、不能互等（PLAN-040-v1，PLAN-035 独立审查低-5）。
    互等时数据库撤回一边：用户删除自动重做（删除调用 2 次）、管理后台删除和删除账户回答 500、处理程序保存时出错——都算失败"""
    assert row["status"] == 200 and row["delete_calls"] == 1 and row["delete_deadlocks"] == 0, row
    assert not any(e.endswith(":deadlock") for e in row["worker_errors"]), row


EMAIL = "s3-worker@example.com"  # _start 登录用的账户


@pytest.mark.worker_errors_expected
@pytest.mark.parametrize("rep", REPS)
@pytest.mark.parametrize("entry", ENTRIES)
def test_r1_delete_while_saving_asr_result(client, app, monkeypatch, entry, rep):
    """R1（登记的情况）：处理程序保存识别结果，已锁住任务后停住；这时删除。删除等任务；检查：不互等（_no_deadlock）"""
    jid, version, _profile, fake = _setup_asr(client)
    obs = Observed()
    gate = Gate()
    monkeypatch.setattr(A, "record_asr_usage", gate.wrap(A.record_asr_usage))  # item_save 锁住任务后第一件事
    run_worker = _worker_run(fake, monkeypatch, obs)
    delete = _deleter(entry, client, app, version, monkeypatch, obs)
    before = len(fake.asr_calls)
    with ThreadPoolExecutor(2) as ex:
        fw = ex.submit(run_worker)
        gate.arrived()
        fd = ex.submit(delete)
        wait_waiters(1, "jobs")  # 删除在等任务
        gate.go.set()
        fw.result(WAIT_S)
        resp = fd.result(WAIT_S)
    row = _record("R1", entry, rep, "删除等 jobs", resp, obs, _final(jid, version, EMAIL, len(fake.asr_calls) - before))
    _consistent(row)
    _no_deadlock(row)


@pytest.mark.worker_errors_expected
@pytest.mark.parametrize("rep", REPS)
@pytest.mark.parametrize("entry", ENTRIES)
def test_r2_save_asr_result_while_deleting(client, app, monkeypatch, entry, rep):
    """R2：删除锁住任务后、删临时声音之前停住；这时处理程序准备、调用、保存识别结果。按代码预计：处理程序在保存时等任务，删除做完后它看到任务没了；检查：不互等（_no_deadlock）"""
    jid, version, _profile, fake = _setup_asr(client)
    obs = Observed()
    gate = Gate()
    monkeypatch.setattr(deletion, "audio", _AudioProxy(deletion.audio, gate))
    run_worker = _worker_run(fake, monkeypatch, obs)
    delete = _deleter(entry, client, app, version, monkeypatch, obs)
    before = len(fake.asr_calls)
    with ThreadPoolExecutor(2) as ex:
        fd = ex.submit(delete)
        gate.arrived()
        fw = ex.submit(run_worker)
        wait_waiters(1, "jobs")  # 处理程序在等任务
        gate.go.set()
        resp = fd.result(WAIT_S)
        fw.result(WAIT_S)
    row = _record("R2", entry, rep, "处理程序等 jobs", resp, obs, _final(jid, version, EMAIL, len(fake.asr_calls) - before))
    _consistent(row)
    _no_deadlock(row)


@pytest.mark.worker_errors_expected
@pytest.mark.parametrize("rep", REPS)
@pytest.mark.parametrize("entry", ENTRIES)
def test_r4_delete_while_saving_translation(client, app, monkeypatch, entry, rep):
    """R4：处理程序保存翻译结果，已锁住任务后停住；这时删除。同 R1，删除等任务；检查：不互等（_no_deadlock）"""
    jid, version, _profile, fake = _setup_translate(client)
    obs = Observed()
    gate = Gate()
    monkeypatch.setattr(human, "record_usage", gate.wrap(human.record_usage))  # item_save 锁住任务后第一件事
    run_worker = _worker_run(fake, monkeypatch, obs)
    delete = _deleter(entry, client, app, version, monkeypatch, obs)
    before = len(fake.asr_calls)
    with ThreadPoolExecutor(2) as ex:
        fw = ex.submit(run_worker)
        gate.arrived()
        fd = ex.submit(delete)
        wait_waiters(1, "jobs")  # 删除在等任务
        gate.go.set()
        fw.result(WAIT_S)
        resp = fd.result(WAIT_S)
    row = _record("R4", entry, rep, "删除等 jobs", resp, obs, _final(jid, version, EMAIL, len(fake.asr_calls) - before))
    _consistent(row)
    _no_deadlock(row)


def _make_gap_case(gap: str, jid: str, profile: str) -> None:
    """让处理程序“准备识别”时走到记缺口的那几条（engine._prepare_asr 第 655、666、681 行）"""
    with session_scope() as db:
        if gap in ("attempts", "drain"):
            db.execute(update(AsrSegment).where(AsrSegment.job_id == jid).values(attempts=1))  # 已发出过一次、结果未知
        if gap == "drain":
            job = db.get(Job, jid)
            job.status, job.capture = "cancelled", {**(job.capture or {}), "drain": True}  # 已停止、还在把收到的声音处理完
        if gap == "opus":
            db.execute(update(ModelProfile).where(ModelProfile.id == profile).values(capabilities={"asr_timestamps": "supported", "asr_opus": "unsupported"}))
        if gap == "missing":
            for c in db.scalars(select(JobChunk).where(JobChunk.job_id == jid)).all():
                chunk_path(jid, c.epoch, c.seq, c.format).unlink()  # 临时声音找不到了


@pytest.mark.worker_errors_expected
@pytest.mark.parametrize("rep", REPS)
@pytest.mark.parametrize("entry", ENTRIES)
@pytest.mark.parametrize("order", ["delete_first", "worker_first"])
@pytest.mark.parametrize("gap", ["attempts", "opus", "missing", "drain"])
def test_r3_delete_while_preparing_gap(client, app, monkeypatch, gap, order, entry, rep):
    """R3 / R3b（新发现）：处理程序准备识别、要记缺口：已锁工作项和识别段，提交时写缺口记录要在任务行上加共享锁；删除先锁任务、再等工作项。
    delete_first：处理程序停在 _gap，删除来了、在等工作项，再放开处理程序（删除先等）。
    worker_first：删除停在锁住任务后、删临时声音之前，处理程序走到提交、在等任务，再放开删除（处理程序先等）。
    按代码预计：互等，撤回先开始等的那一边。实测如此（PLAN-035-v1 第十节复查；第一轮看到的“不固定”是测试把全局 time.sleep 换成不等造成的）"""
    jid, version, profile, fake = _setup_asr(client)
    _make_gap_case(gap, jid, profile)
    obs = Observed()
    gate = Gate()
    if order == "delete_first":
        monkeypatch.setattr(E, "_gap", gate.wrap(E._gap))
    else:
        monkeypatch.setattr(deletion, "audio", _AudioProxy(deletion.audio, gate))
    run_worker = _worker_run(fake, monkeypatch, obs)
    delete = _deleter(entry, client, app, version, monkeypatch, obs)
    before = len(fake.asr_calls)
    with ThreadPoolExecutor(2) as ex:
        if order == "delete_first":
            fw = ex.submit(run_worker)
            gate.arrived()
            fd = ex.submit(delete)
            wait_waiters(1, "work_items")  # 删除在等工作项
            waited = "删除先等 work_items"
        else:
            fd = ex.submit(delete)
            gate.arrived()
            fw = ex.submit(run_worker)
            # 处理程序提交时写缺口记录，外键检查要在任务行上加共享锁，在等删除的事务；这种等法有时不留“行锁”记录，
            # 所以按“本库有连接在等锁”判断：删除这时停在测试的停点上、不在等锁，在等的只会是处理程序
            wait_waiters(1, None)
            waited = "处理程序先等 jobs（外键检查）"
        gate.go.set()
        fw.result(WAIT_S)
        resp = fd.result(WAIT_S)
    row = _record(f"R3-{gap}-{order}", entry, rep, waited, resp, obs, _final(jid, version, EMAIL, len(fake.asr_calls) - before))
    _consistent(row)


OLD = timedelta(days=365)  # 早于事件保留期、“需要处理”自动停止的时限、声音分段的清理时限


def _two_versions(client, example: str) -> tuple[str, str, str, str]:
    """同一视频两份字幕（删除一个视频时按字幕编号逐份处理）：返回 (视频, 先处理那份的任务, 后处理那份的任务, 本人账户)。
    例二：先处理那份的任务有旧事件；后处理那份的任务“需要处理”已超时（维护会先锁住它）。
    例一：先处理那份的任务早已结束、有声音分段；后处理那份的任务有旧事件。"""
    login(client)
    me = _uid(client)
    item1, ver1 = _seed(me, target="zh-Hans", job_status="completed")
    video = _video_of(item1)
    _item2, ver2 = _seed(me, target="ja", job_status="completed", video=video)
    first, second = sorted([ver1, ver2])
    now = utcnow()
    with session_scope() as db:
        k = db.scalars(select(Job).where(Job.version_id == first)).one()
        j = db.scalars(select(Job).where(Job.version_id == second)).one()
        old_events_of = k if example == "2" else j
        db.add(JobEvent(job_id=old_events_of.id, event_seq=1, type="job.state", payload={"status": old_events_of.status}, created_at=now - OLD))
        old_events_of.last_event_seq = 1
        if example == "2":
            j.status, j.updated_at = "blocked_configuration", now - OLD
        else:
            k.finished_at = now - OLD
            db.add(JobChunk(job_id=k.id, epoch=0, seq=0, sample_start=0, sample_end=16_000, checksum="0" * 64, stage="done"))
        return video, k.id, j.id, me


@pytest.mark.worker_errors_expected
@pytest.mark.parametrize("rep", REPS)
@pytest.mark.parametrize("example", ["2", "1"])
def test_r5_maintenance_while_deleting_a_video(client, app, monkeypatch, example, rep):
    """R5：维护清理（一个事务）与删除一个视频的两份字幕同时进行（设计预审中-1 的两个例子）。
    例二：维护锁住超时的任务后停住；删除处理完第一份（连带删了它的旧事件）、在等第二份的任务；放开维护，它要删那些旧事件（删除先等）。
    例一：维护删了第二份任务的旧事件后停住；删除处理完第一份（连带删了它的声音分段）、锁住第二份的任务后停住；放开维护，它要删第一份的声音分段，在等；
    再放开删除，它要连带删第二份任务的旧事件（维护先等）。按代码预计：可能互等"""
    video, k, j, _me = _two_versions(client, example)
    obs = Observed()
    monkeypatch.setattr(deletion, "delete_video", obs.count_delete(deletion.delete_video))
    c = _as_server(app, client)
    m_gate, d_gate = Gate(), Gate(nth=2)
    if example == "2":
        monkeypatch.setattr(worker, "audit", m_gate.wrap(worker.audit))  # expire_blocked 停掉超时任务之后
    else:
        monkeypatch.setattr(A, "purge_finished", m_gate.wrap(A.purge_finished))  # 删完旧事件之后
        monkeypatch.setattr(deletion, "audio", _AudioProxy(deletion.audio, d_gate))  # 第二份的任务锁住之后

    def run_maintenance():
        try:
            worker.maintenance()
        except Exception as e:
            obs.worker_errors.append(f"maintenance:{'deadlock' if _deadlock(e) else type(e).__name__}")

    with ThreadPoolExecutor(2) as ex:
        fm = ex.submit(run_maintenance)
        m_gate.arrived()
        fd = ex.submit(lambda: c.delete(f"/api/v1/library/videos/{video}"))
        if example == "2":
            wait_waiters(1, "jobs")  # 删除在等被维护锁住的任务
            waited = "删除先等 jobs，维护后等 job_events"
            m_gate.go.set()
        else:
            d_gate.arrived()
            m_gate.go.set()
            wait_waiters(1, None)  # 维护在等删除已连带删掉的声音分段（删除这时停在停点、不在等锁）
            waited = "维护先等 job_chunks，删除后等 job_events"
            d_gate.go.set()
        resp = fd.result(WAIT_S)
        fm.result(WAIT_S)
    with session_scope() as db:
        final = {"jobs_left": db.scalar(select(func.count()).select_from(Job).where(Job.id.in_([k, j]))), "items_left": db.scalar(select(func.count()).select_from(LibraryItem).where(LibraryItem.video_id == video))}
    row = _record(f"R5-例{'二' if example == '2' else '一'}", "user-video", rep, waited, resp, obs, final)
    if row["status"] == 200:
        assert final == {"jobs_left": 0, "items_left": 0}, row
    else:
        assert final == {"jobs_left": 2, "items_left": 2}, row
