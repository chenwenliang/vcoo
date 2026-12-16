"""PLAN-025-v4-S2b 修订 1 C1（ISS-187）：领取查询改写后，选出的工作项与顺序必须与改写前完全相同。

改写前的查询原文保留在这里当参照（OLD_CLAIM_SQL，取自 2026-11-09 的 vco/worker/engine.py），在随机造出的多种数据库状态下
（多个用户与任务、排队 / 进行中 / 已完成混着、可以开始的时刻已到或未到、服务被暂停或用满、配置已删除、任务处于不同状态、
进行中的租约已过期），逐个比较两条查询的结果。规则不变：只领任务进行中（或已停止但仍在处理剩下的声音）、可以开始、
服务没被暂停、没用满同时数量的；排序“同一任务正在做的数 → 先后值 → 编号”，看前 50 个。
"""

from __future__ import annotations

import random
from collections import Counter
from datetime import timedelta

import pytest
from sqlalchemy import delete, text, update

from tests.test_iss181_s1_worker import _audio_user
from vco.app.common import utcnow
from vco.db import session_scope
from vco.models import Job, ProviderBudget, WorkItem
from vco.worker import engine as E

OLD_CLAIM_SQL = text(
    "select w.id, w.profile_id from work_items w join jobs j on j.id = w.job_id "
    "where w.status = 'queued' and (w.not_before is null or w.not_before <= now()) "
    "and (j.status = 'running' or (j.status = 'cancelled' and coalesce((j.capture->>'drain')::boolean, false))) "
    "and not exists (select 1 from provider_budgets b where b.profile_id = w.profile_id and b.paused_until > now()) "
    "and (w.profile_id is null or w.profile_id not in (select x.profile_id from work_items x join provider_budgets b on b.profile_id = x.profile_id "
    "where x.status = 'leased' and x.lease_expires_at > now() group by x.profile_id, b.concurrency having count(*) >= greatest(1, b.concurrency))) "
    "order by (select count(*) from work_items x where x.job_id = w.job_id and x.status = 'leased'), w.priority, w.id "
    "limit 50 for update of w skip locked"
)

JOB_STATES = ["running", "running", "running", "cancelled-drain", "cancelled", "waiting_input", "completed"]


@pytest.fixture
def world(app):
    """6 个用户、各一个没字幕视频任务（翻译、识别两个配置）"""
    return [_audio_user(app, f"c1u{i}@example.com", f"c1vid{i:06d}") for i in range(6)]


def _scenario(rng: random.Random, world, n_items: int, weights=(6, 2, 1, 1)) -> None:
    now = utcnow()
    jobs = [j for j, _, _ in world]
    profiles = [p for _, t, a in world for p in (t, a)]
    with session_scope() as db:
        db.execute(delete(WorkItem).where(WorkItem.job_id.in_(jobs)))
        db.execute(delete(ProviderBudget).where(ProviderBudget.profile_id.in_(profiles)))
        for job in jobs:
            st = rng.choice(JOB_STATES)
            cap = {"drain": True} if st == "cancelled-drain" else {}
            db.execute(update(Job).where(Job.id == job).values(status=st.split("-")[0], capture=cap))
        for pid in profiles:
            if rng.random() < 0.8:
                pause = rng.choice([None, None, now - timedelta(seconds=30), now + timedelta(seconds=60)])
                db.add(ProviderBudget(profile_id=pid, concurrency=rng.randint(0, 3), paused_until=pause))
        for _ in range(n_items):
            job, tr, asr = rng.choice(world)
            kind = rng.choice(["asr", "translate"])
            prof = rng.choice([asr if kind == "asr" else tr, asr if kind == "asr" else tr, None])
            status = rng.choices(["queued", "leased", "done", "dropped"], weights=list(weights))[0]
            nb = rng.choice([None, None, None, now - timedelta(seconds=5), now + timedelta(seconds=30)])
            lease = rng.choice([now + timedelta(seconds=120), now - timedelta(seconds=10)]) if status == "leased" else None
            db.add(WorkItem(job_id=job, kind=kind, profile_id=prof, sentences=[["x"]] if kind == "translate" else None, media_start_ms=0, media_end_ms=1000, epoch=0,
                            priority=rng.choice([0, 0, 100, 5000, rng.randint(0, 10**6), E.LOW + rng.randint(0, 10**6)]), status=status, not_before=nb,
                            lease_owner="other:x" if status == "leased" else None, lease_expires_at=lease))


def _both() -> tuple[list, list]:
    with session_scope() as db:
        old = [tuple(r) for r in db.execute(OLD_CLAIM_SQL).all()]
        db.rollback()
        new = [tuple(r) for r in db.execute(E.CLAIM_SQL).all()]
        db.rollback()
    return old, new


def test_new_claim_query_picks_exactly_what_old_did(world):
    """40 种随机状态（每个测试开始前数据库会清空，所以在一个测试里循环；不一致时报出是哪一种）"""
    bad = []
    for seed in range(40):
        rng = random.Random(seed)
        _scenario(rng, world, rng.choice([0, 5, 30, 120, 400]))
        old, new = _both()
        if new != old:
            bad.append((seed, old[:5], new[:5]))
    assert not bad


def test_new_claim_query_same_with_long_queue(world):
    """排队几千个（ISS-187 的情形）：结果仍完全相同"""
    rng = random.Random(9187)
    _scenario(rng, world, 3000)
    old, new = _both()
    assert len(old) == 50 and new == old


def test_new_claim_query_fast_with_long_queue(world):
    """排队约 2 万个时：新查询比旧查询快得多（ISS-187：旧查询对每个候选各数一次进行中的数）。只比快慢，不设绝对时限（机器不同）；
    两条查询都在统计信息更新后计时，各取几次里最快的一次"""
    import time

    rng = random.Random(187)
    _scenario(rng, world, 20000, weights=(95, 1, 3, 1))  # 接近 ISS-187 的情形：大量排队、进行中的很少
    with session_scope() as db:
        db.execute(text("analyze work_items"))  # 正式数据库有自动更新的统计信息；刚造的测试数据先更新一次，两条查询同等对待

    def timed(sql, n):
        best = None
        for _ in range(n):
            with session_scope() as db:
                t = time.perf_counter()
                db.execute(sql).all()
                dt = time.perf_counter() - t
                db.rollback()
            best = dt if best is None else min(best, dt)
        return best

    old, new = timed(OLD_CLAIM_SQL, 3), timed(E.CLAIM_SQL, 3)
    print(f"\n排队约 2 万个：旧查询 {old * 1000:.1f} 毫秒，新查询 {new * 1000:.1f} 毫秒")
    assert new * 5 < old


# ---- PLAN-025-v4-S2b 修订 2 C7′：“已用满同时数量的服务不进候选”改为先按服务计数再比上限（规则不变，上面的新旧对照测试同样覆盖） ----


FULL_OLD = (
    "select x.profile_id from work_items x join provider_budgets b on b.profile_id = x.profile_id "
    "where x.status = 'leased' and x.lease_expires_at > now() group by x.profile_id, b.concurrency having count(*) >= greatest(1, b.concurrency)"
)
FULL_NEW = (
    "select x.profile_id from (select profile_id, count(*) as n from work_items where status = 'leased' and lease_expires_at > now() group by profile_id) x "
    "join provider_budgets b on b.profile_id = x.profile_id where x.n >= greatest(1, b.concurrency)"
)


def test_full_profile_rule_edge_cases(world):
    """逐条边界（新旧选法相同，且符合规则）：刚好用满的服务不进候选；差一个没满的照旧；上限为 0 时按 1 算；
    没有预算记录的服务不算用满（无论进行中多少）；租约已过期的不算进行中；配置已删除（profile_id 为空）的进行中不算任何服务的数；
    同一服务的进行中分在两个任务里时合起来算（独立审查 C7′ 低 1：防止误写成按服务 + 任务分组）"""
    now = utcnow()
    (j0, t0, a0), (j1, t1, a1), (j2, t2, a2), (j3, t3, a3), (j4, t4, _a4), (j5, t5, _a5) = world
    profiles = [p for _, t, a in world for p in (t, a)]
    jobs = [j for j, _, _ in world]
    with session_scope() as db:
        db.execute(delete(WorkItem).where(WorkItem.job_id.in_(jobs)))
        db.execute(delete(ProviderBudget).where(ProviderBudget.profile_id.in_(profiles)))
        db.execute(update(Job).where(Job.id.in_(jobs)).values(status="running", capture={}))
        for pid, conc in ((t0, 2), (t1, 3), (t2, 0), (t4, 1), (t5, 1), (a0, 2), (a1, 2)):  # t3 没有预算记录
            db.add(ProviderBudget(profile_id=pid, concurrency=conc))

        def add(job, prof, status, lease_s=120, pr=0):
            db.add(WorkItem(job_id=job, kind="translate", profile_id=prof, sentences=[["x"]], media_start_ms=0, media_end_ms=1000, epoch=0, priority=pr, status=status,
                            lease_owner="other:x" if status == "leased" else None, lease_expires_at=now + timedelta(seconds=lease_s) if status == "leased" else None))

        for _ in range(2):
            add(j0, t0, "leased")  # t0：上限 2、进行中 2 → 用满
        for _ in range(2):
            add(j1, t1, "leased")  # t1：上限 3、进行中 2 → 没满
        add(j2, t2, "leased")  # t2：上限 0 按 1 算、进行中 1 → 用满
        for _ in range(5):
            add(j3, t3, "leased")  # t3：没有预算记录 → 不算用满
        for _ in range(3):
            add(j4, t4, "leased", lease_s=-10)  # t4：只有过期的租约 → 进行中算 0，没满
        for _ in range(3):
            add(j5, None, "leased")  # 配置已删除的进行中：不算 t5 的
        add(j0, a0, "leased")
        add(j1, a0, "leased")  # a0：上限 2、进行中分在两个任务里各 1 个 → 合起来 2，用满
        add(j1, a1, "leased")  # a1：上限 2、进行中 1 → 没满（对照）
        for job, prof in ((j0, t0), (j1, t1), (j2, t2), (j3, t3), (j4, t4), (j5, t5), (j0, None), (j0, a0), (j1, a1)):
            add(job, prof, "queued", pr=5)
    old, new = _both()
    assert new == old
    with session_scope() as db:
        got = {db.get(WorkItem, i).profile_id for i, _ in new}
    assert got == {t1, t3, t4, t5, a1, None}  # t0、t2、a0 用满不进候选


def test_full_profile_rule_fast_with_many_in_flight(world):
    """进行中很多、排队很少时（300 人混合的情形：300 个服务、约 140 个进行中）：新写法明显更快。
    原写法先把每个服务与每个进行中的工作项逐一比对（数据库估错数量时约 4 万次），新写法先按服务计数再比。只比快慢，不设绝对时限。
    依赖数据库对原写法选逐一比对（独立审查低 4）：以后升级数据库或加了统计信息后如果这条变红，先看参照查询的执行计划，不一定是代码出了问题"""
    import time

    from vco.models import ModelProfile

    jobs = [j for j, _, _ in world]
    later = utcnow() + timedelta(seconds=300)
    with session_scope() as db:
        db.execute(delete(WorkItem).where(WorkItem.job_id.in_(jobs)))
        db.execute(update(Job).where(Job.id.in_(jobs)).values(status="running", capture={}))
        pids = [f"c7p{i:03d}" for i in range(300)]
        for i, pid in enumerate(pids):  # 每个用户每种用途只有一个配置：300 个服务对应 300 个用户
            db.execute(text("insert into users (id) values (:u)"), {"u": f"c7u{i:03d}"})
            db.add(ModelProfile(id=pid, owner_id=f"c7u{i:03d}", purpose="translation", protocol="openai_compatible", endpoint="http://x", model="m"))
        db.flush()
        for pid in pids:
            db.add(ProviderBudget(profile_id=pid, concurrency=3))
        rng = random.Random(7)
        for i in range(140):  # 每个服务最多 1 个进行中（7 与 300 互质），都没满；下面另让 10 个服务各用满 3 个，选法核对才有内容（独立审查低 2）
            db.add(WorkItem(job_id=rng.choice(jobs), kind="translate", profile_id=pids[(i * 7) % 300], sentences=[["x"]], media_start_ms=0, media_end_ms=1000, epoch=0,
                            priority=i, status="leased", lease_owner="other:x", lease_expires_at=later))
        full = [pids[k] for k in range(0, 300, 30)]
        have = Counter(pids[(i * 7) % 300] for i in range(140))
        for pid in full:  # 这 10 个服务补到 3 个进行中（用满），并各排 1 个最靠前的工作项：不排除就会被选上
            for _ in range(3 - have[pid]):
                db.add(WorkItem(job_id=rng.choice(jobs), kind="translate", profile_id=pid, sentences=[["x"]], media_start_ms=0, media_end_ms=1000, epoch=0,
                                priority=0, status="leased", lease_owner="other:x", lease_expires_at=later))
            db.add(WorkItem(job_id=rng.choice(jobs), kind="translate", profile_id=pid, sentences=[["x"]], media_start_ms=0, media_end_ms=1000, epoch=0,
                            priority=-1, status="queued"))
        for i in range(60):
            db.add(WorkItem(job_id=rng.choice(jobs), kind="translate", profile_id=pids[(i * 13) % 300], sentences=[["x"]], media_start_ms=0, media_end_ms=1000, epoch=0,
                            priority=i, status="queued"))
        for i in range(3000):
            db.add(WorkItem(job_id=rng.choice(jobs), kind="translate", profile_id=pids[i % 300], sentences=[["x"]], media_start_ms=0, media_end_ms=1000, epoch=0,
                            priority=i, status="done"))
    with session_scope() as db:
        db.execute(text("analyze work_items"))
        db.execute(text("analyze provider_budgets"))
    old, new = _both()
    assert new == old and len(new) == 50
    with session_scope() as db:
        assert not {db.get(WorkItem, i).profile_id for i, _ in new} & set(full)  # 用满的 10 个服务一个也没选上

    def timed(sql, n):
        """数据库自己报告的执行用时（不含连接往返），取几次里最快的一次"""
        best = None
        for _ in range(n):
            with session_scope() as db:
                plan = db.execute(text("explain (analyze, format json) " + sql.text)).scalar()
                db.rollback()
            dt = plan[0]["Execution Time"] / 1000
            best = dt if best is None else min(best, dt)
        return best

    # 参照只差这一段：把现在的查询里“已用满服务”换回原写法（其余与现在相同），单独比 C7′ 的快慢
    assert FULL_NEW in E.CLAIM_SQL.text and FULL_OLD in OLD_CLAIM_SQL.text
    ref = text(E.CLAIM_SQL.text.replace(FULL_NEW, FULL_OLD))
    o, n = timed(ref, 7), timed(E.CLAIM_SQL, 7)
    print(f"\n300 个服务、140 个进行中：原写法 {o * 1000:.2f} 毫秒，新写法 {n * 1000:.2f} 毫秒")
    assert n * 2 < o
