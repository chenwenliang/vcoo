"""F18.1b 开始记录看板数据（PLAN-010-v1-F18.1b 第四节）。

下载（记一次再转、限次只转不记、记录出错照常转）、插件安装（只记第一次、更新另记、关联第一个账户、不读网站 Cookie、限次）、
每天使用（真正建任务才算生成、加载分自己 / 共享 / 平台公共、国家只记当天第一次、记录出错不影响加载）、
看字幕时长（按视频累加、同一编号只算一次、没权限的不记、每份与每天上限、需要登录）、注册（国家 / 入口 / 渠道，渠道不合格只是不记）、
首条字幕与第一次成功生成、用量失败原因、汇总编号清理、删除账户、不存网络地址、迁移可降可升。
"""

from __future__ import annotations

import uuid
from datetime import timedelta

import httpx
import pytest
from sqlalchemy import func, select, text, update

from tests.conftest import login, new_client, register
from tests.test_auth_google_extension import ext_login
from tests.test_f11_2 import _complete, _reuse, _two
from tests.test_human_path import FakeModel, _job, _run, _translation_profile, _upload, _video
from tests.test_library import _seed, _uid
from vco.app import stats
from vco.app.deletion import PLATFORM_USER_ID, ensure_platform
from vco.config import get_settings
from vco.db import session_scope
from vco.models import DailyUsage, DailyWatch, ExtensionDownload, ExtensionInstall, Job, UsageRecord, User, WatchReport

API = "/api/v1"
REAL_COUNTRY_OF = stats.country_of  # 导入时取原函数；下面的 fixture 只在每个测试里换掉模块属性


@pytest.fixture(autouse=True)
def _country(monkeypatch):
    """测试客户端的地址是 "testclient"：当作美国，其他地址查不到（不依赖本机有没有地址库文件）。"""
    monkeypatch.setattr(stats, "country_of", lambda settings, ip: "US" if ip == "testclient" else None)


def _rows(model, *where):
    with session_scope() as db:
        return db.scalars(select(model).where(*where)).all()


def _daily(uid):
    with session_scope() as db:
        return db.scalars(select(DailyUsage).where(DailyUsage.user_id == uid)).one_or_none()


# ---------------- 下载（M1） ----------------


def test_download_records_then_redirects(client):
    r = client.get(f"{API}/extension/download", params={"ref": "www.Example.com", "utm_source": "x", "utm_medium": "post", "other": "y"}, follow_redirects=False)
    assert r.status_code == 302
    latest = client.get(f"{API}/extension/latest").json()
    assert r.headers["location"] == "http://127.0.0.1:8710" + latest["download_url"]
    (d,) = _rows(ExtensionDownload)
    assert (d.version, d.country, d.ref_domain, d.utm) == (latest["version"], "US", "example.com", {"utm_source": "x", "utm_medium": "post"})


def test_download_bad_ref_still_downloads(client):
    r = client.get(f"{API}/extension/download", params={"ref": "https://a b/" + "x" * 400, "utm_campaign": "c" * 101}, follow_redirects=False)
    assert r.status_code == 302
    (d,) = _rows(ExtensionDownload)
    assert d.ref_domain is None and d.utm == {}


def test_download_rate_cap_still_redirects(client, monkeypatch):
    from vco.config import get_settings

    monkeypatch.setattr(get_settings(), "download_count_per_ip_hour", 2)
    codes = [client.get(f"{API}/extension/download", follow_redirects=False).status_code for _ in range(4)]
    assert codes == [302] * 4
    assert len(_rows(ExtensionDownload)) == 2


def test_download_record_error_still_redirects(client, monkeypatch):
    def boom(*a, **k):
        raise RuntimeError("db down")

    monkeypatch.setattr(stats, "record_download", boom)
    assert client.get(f"{API}/extension/download", follow_redirects=False).status_code == 302
    assert _rows(ExtensionDownload) == []


def test_download_release_unavailable(client):
    # F18.7 起版本信息在数据库：没有当前版本时（不应出现）不转、不记
    with session_scope() as db:
        db.execute(text("update release_state set current_id = null"))
    r = client.get(f"{API}/extension/download", follow_redirects=False)
    assert r.status_code == 503 and r.json()["code"] == "service.unavailable"
    assert _rows(ExtensionDownload) == []


# ---------------- 插件安装（M2、M5） ----------------


def _install(c, iid, kind="install", token=None, **over):
    h = {"authorization": f"Bearer {token}"} if token else {}
    return c.post(f"{API}/extension/installs", json={"install_id": iid, "kind": kind, "version": "0.2.0", "browser_language": "zh-CN", **over}, headers=h)


def test_install_once_and_link_first_account(client, app):
    iid = str(uuid.uuid4())
    ext = new_client(app)
    assert _install(ext, iid).json() == {"ok": True}
    assert _install(ext, iid, kind="update", version="9.9.9").status_code == 200  # 重复：只记第一次
    (i,) = _rows(ExtensionInstall)
    assert (i.kind, i.version, i.browser_language, i.country, i.user_id) == ("install", "0.2.0", "zh-CN", "US", None)
    me = login(client, "first@example.com")
    t = ext_login(client)
    assert _install(ext, iid, token=t["access_token"]).status_code == 200
    other = new_client(app)
    login(other, "second@example.com")
    t2 = ext_login(other)
    assert _install(ext, iid, token=t2["access_token"]).status_code == 200  # 换账户登录：不改原来的关联
    (i,) = _rows(ExtensionInstall)
    assert i.user_id == me["id"] and i.linked_at is not None


def test_install_update_kind_and_bad_values(client):
    iid = str(uuid.uuid4())
    assert _install(client, iid, kind="update", version="bad version!", browser_language="中文").status_code == 200
    (i,) = _rows(ExtensionInstall)
    assert (i.kind, i.version, i.browser_language) == ("update", None, None)
    r = _install(client, "x" * 36)
    assert r.status_code == 422 and r.json()["code"] == "request.invalid"
    assert _install(client, str(uuid.uuid4()), kind="other").status_code == 422


def test_install_invalid_token_and_web_cookie_not_linked(client):
    login(client)  # 网站 Cookie 在这个客户端上：安装报告不读 Cookie
    iid = str(uuid.uuid4())
    assert _install(client, iid, token="not-a-token").status_code == 200
    assert _install(client, iid).status_code == 200
    (i,) = _rows(ExtensionInstall)
    assert i.user_id is None


def test_install_rate_limited(client, monkeypatch):
    from vco.config import get_settings

    monkeypatch.setattr(get_settings(), "install_report_per_ip_hour", 2)
    codes = [_install(client, str(uuid.uuid4())).status_code for _ in range(3)]
    assert codes == [200, 200, 429]
    assert len(_rows(ExtensionInstall)) == 2


# ---------------- 每天使用（M10、M18） ----------------


def test_generation_counts_only_real_jobs(client):
    login(client)
    uid = _uid(client)
    pid = _translation_profile(client)
    vid = _video(client)
    job_id = _job(client, vid, pid, key="key-stats-0001")
    # 同一个键重复提交：不算
    r = client.post(f"{API}/jobs", json={"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "computing"}, "source_path": "human_caption", "video_meta": {"title": "Demo"}, "translation_profile_id": pid}, headers={"Idempotency-Key": "key-stats-0001"})
    assert r.status_code == 200
    d = _daily(uid)
    assert (d.generations, d.country, d.day) == (1, "US", stats.stats_day(get_settings()))
    assert _upload(client, job_id).json()["accepted"]
    _run(FakeModel())
    # 命中已有字幕：不建任务、不算生成
    r = client.post(f"{API}/jobs", json={"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "computing"}, "source_path": "human_caption", "video_meta": {"title": "Demo"}, "translation_profile_id": pid}, headers={"Idempotency-Key": "key-stats-0002"})
    assert r.json()["cache_hit"] is True
    assert _daily(uid).generations == 1


def test_loads_own_shared_public(client, app):
    owner, other, oid = _two(client, app)
    _, own_ver, _ = _complete(oid)
    _, shared_ver, _ = _complete(owner)
    with session_scope() as db:
        ensure_platform(db)
    _, pub_ver, _ = _complete(PLATFORM_USER_ID)
    assert _reuse(other, shared_ver).status_code == 200
    assert _reuse(other, pub_ver).status_code == 200
    for v in (own_ver, own_ver, shared_ver, pub_ver):
        assert other.get(f"{API}/subtitle-versions/{v}/cues").status_code == 200
    d = _daily(oid)
    assert (d.loads_own, d.loads_shared, d.loads_public, d.generations) == (1, 1, 1, 0)  # 同一份当天读两次只算一次
    # 读不到（没有授权）：不记
    _, private_ver, _ = _complete(owner, shared=False)
    assert other.get(f"{API}/subtitle-versions/{private_ver}/cues").status_code == 404
    assert _daily(oid).loads_shared == 1


def test_country_only_first_of_day(client, monkeypatch):
    login(client)
    uid = _uid(client)
    vers = [_seed(uid, cues=[(0, "a", "甲")])[1] for _ in range(3)]
    monkeypatch.setattr(stats, "country_of", lambda settings, ip: None)
    client.get(f"{API}/subtitle-versions/{vers[0]}/cues")
    monkeypatch.setattr(stats, "country_of", lambda settings, ip: "JP")
    client.get(f"{API}/subtitle-versions/{vers[1]}/cues")
    monkeypatch.setattr(stats, "country_of", lambda settings, ip: "US")
    client.get(f"{API}/subtitle-versions/{vers[2]}/cues")
    d = _daily(uid)
    assert (d.loads_own, d.country) == (3, "JP")  # 第一次查不到，之后第一次查到的国家


def test_load_once_per_person_day_version(client, app, monkeypatch):
    """加载已有字幕：每人每天每份字幕只算一次（用户 2026-10-21 选 A）；第二天、另一个人、另一份都另算。"""
    from datetime import date

    from vco.models import DailyLoad

    owner, other, oid = _two(client, app)
    uid = _uid(client)
    _, ver = _seed(uid, cues=[(0, "a", "甲")], shared=True)
    for _ in range(3):  # 刷新、重连、重新打开
        assert client.get(f"{API}/subtitle-versions/{ver}/cues").status_code == 200
    assert _daily(uid).loads_own == 1
    monkeypatch.setattr(stats, "stats_day", lambda settings, at=None: date(2099, 1, 2))
    client.get(f"{API}/subtitle-versions/{ver}/cues")
    client.get(f"{API}/subtitle-versions/{ver}/cues")
    rows = _rows(DailyLoad, DailyLoad.user_id == uid)
    assert sorted((r.day.isoformat(), r.kind) for r in rows)[-1] == ("2099-01-02", "own") and len(rows) == 2
    with session_scope() as db:
        assert db.scalar(select(func.sum(DailyUsage.loads_own)).where(DailyUsage.user_id == uid)) == 2
    # 另一份：另算；另一个人（有授权）读同一份：另算
    _, ver2 = _seed(uid, cues=[(0, "b", "乙")])
    client.get(f"{API}/subtitle-versions/{ver2}/cues")
    assert _reuse(other, ver).status_code == 200
    other.get(f"{API}/subtitle-versions/{ver}/cues")
    other.get(f"{API}/subtitle-versions/{ver}/cues")
    assert len(_rows(DailyLoad, DailyLoad.user_id == uid)) == 3
    assert [(r.version_id, r.kind) for r in _rows(DailyLoad, DailyLoad.user_id == oid)] == [(ver, "shared")]


def test_stats_error_does_not_break_load_or_job(client, monkeypatch):
    def boom(*a, **k):
        raise RuntimeError("stats down")

    monkeypatch.setattr(stats, "bump_daily", boom)
    login(client)
    uid = _uid(client)
    _, ver = _seed(uid, cues=[(0, "a", "甲")])
    r = client.get(f"{API}/subtitle-versions/{ver}/cues")
    assert r.status_code == 200 and len(r.json()["cues"]) == 1
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid, key="key-stats-0101")
    with session_scope() as db:
        assert db.get(Job, job_id) is not None
    assert _daily(uid) is None


def test_bump_daily_atomic_under_concurrency(client):
    """两个请求同时更新同一天同一用户：原子累加，不丢不重复。"""
    import threading

    from vco.config import get_settings

    login(client)
    uid = _uid(client)
    s = get_settings()
    barrier = threading.Barrier(8)

    def one():
        barrier.wait()
        with session_scope() as db:
            stats.bump_daily(db, s, uid, None, "loads_own")

    ts = [threading.Thread(target=one) for _ in range(8)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    assert _daily(uid).loads_own == 8


# ---------------- 看字幕时长（M7、M11、M19） ----------------


def _watch(c, items, rid=None, token=None):
    h = {"authorization": f"Bearer {token}"} if token else {}
    return c.post(f"{API}/usage/watch", json={"report_id": rid or str(uuid.uuid4()), "items": [{"version_id": v, "seconds": s} for v, s in items]}, headers=h)


def _watch_rows(uid):
    with session_scope() as db:
        return {r.video_id: r.seconds for r in db.scalars(select(DailyWatch).where(DailyWatch.user_id == uid)).all()}


def test_watch_per_video_and_dedupe(client, app):
    login(client)
    uid = _uid(client)
    t = ext_login(client)
    ext = new_client(app)
    _, v1 = _seed(uid, cues=[(0, "a", "甲")])
    _, v2 = _seed(uid, cues=[(0, "a", "甲")])
    _, v1b = _seed(uid, cues=[(0, "a", "甲")], video=_video_of(v1))  # 同一视频的另一份字幕：合到同一视频
    rid = str(uuid.uuid4())
    r = _watch(ext, [(v1, 100), (v2, 30), (v1b, 20)], rid, t["access_token"])
    assert r.json() == {"recorded_s": 150}
    assert _watch(ext, [(v1, 100)], rid, t["access_token"]).json() == {"recorded_s": 0}  # 网络重试：同一份不重复加
    assert _watch(ext, [(v1, 5)], token=t["access_token"]).json() == {"recorded_s": 5}
    assert _watch_rows(uid) == {_video_of(v1): 125, _video_of(v2): 30}


def _video_of(ver):
    from vco.models import SubtitleVersion

    with session_scope() as db:
        return db.get(SubtitleVersion, ver).video_id


def test_watch_only_readable_versions(client, app):
    owner, other, oid = _two(client, app)
    _, private_ver, _ = _complete(owner, shared=False)
    _, shared_ver, _ = _complete(owner)
    assert _reuse(other, shared_ver).status_code == 200
    r = _watch(other, [(private_ver, 60), ("sub_missing", 60), (shared_ver, 40)])
    assert r.json() == {"recorded_s": 40}
    assert _watch_rows(oid) == {_video_of(shared_ver): 40}


def test_watch_caps(client, monkeypatch):
    from vco.config import get_settings

    login(client)
    uid = _uid(client)
    _, v = _seed(uid, cues=[(0, "a", "甲")])
    monkeypatch.setattr(get_settings(), "watch_report_max_s", 100)
    assert _watch(client, [(v, 80), (v, 80)]).json() == {"recorded_s": 100}  # 一份上限
    with session_scope() as db:
        db.execute(update(DailyWatch).where(DailyWatch.user_id == uid).values(seconds=86400 - 30))
    assert _watch(client, [(v, 80)]).json() == {"recorded_s": 30}  # 当天合计不超过一天
    assert _watch(client, [(v, 80)]).json() == {"recorded_s": 0}
    assert sum(_watch_rows(uid).values()) == 86400


def test_watch_requires_login_and_valid_body(client):
    r = _watch(client, [("sub_x", 10)])
    assert r.status_code == 401
    login(client)
    assert _watch(client, [("sub_x", 10)], rid="not-a-uuid-" + "x" * 25).status_code == 422
    assert client.post(f"{API}/usage/watch", json={"report_id": str(uuid.uuid4()), "items": []}).status_code == 422
    assert client.post(f"{API}/usage/watch", json={"report_id": str(uuid.uuid4()), "items": [{"version_id": "sub_x", "seconds": 0}]}).status_code == 422


def test_watch_day_by_stats_timezone():
    """按北京时间分天：世界时 16:30 已是北京时间第二天。"""
    from datetime import UTC, datetime

    from vco.config import get_settings

    s = get_settings()
    assert stats.stats_day(s, datetime(2026, 10, 21, 16, 30, tzinfo=UTC)).isoformat() == "2026-10-22"
    assert stats.stats_day(s, datetime(2026, 10, 21, 15, 59, tzinfo=UTC)).isoformat() == "2026-10-21"


def test_watch_report_purge(client):
    from vco.config import get_settings

    login(client)
    uid = _uid(client)
    _, v = _seed(uid, cues=[(0, "a", "甲")])
    _watch(client, [(v, 10)])
    _watch(client, [(v, 10)])
    with session_scope() as db:
        old = db.scalars(select(WatchReport)).first()
        old.received_at = old.received_at - timedelta(days=8)
    with session_scope() as db:
        stats.purge(db, get_settings())
    assert len(_rows(WatchReport)) == 1
    assert sum(_watch_rows(uid).values()) == 20  # 只删编号，不动已记的时长


# ---------------- 注册（M3、M21） ----------------


def test_signup_records_country_entry_channel(client):
    r = register(client, "sig@example.com", signup_via="extension", acquisition={"ref": "News.Example.org", "utm_source": "tw", "utm_campaign": "launch", "evil": "x"})
    assert r.status_code == 200
    with session_scope() as db:
        u = db.get(User, r.json()["user"]["id"])
        assert (u.signup_country, u.signup_via, u.acquisition) == ("US", "extension", {"ref": "news.example.org", "utm_source": "tw", "utm_campaign": "launch"})


@pytest.mark.parametrize("acq,via", [("not-a-dict", "app"), ({"ref": 5, "utm_source": "x" * 101}, None), ([1, 2], 3)])
def test_signup_bad_channel_still_registers(client, acq, via):
    r = register(client, "bad@example.com", signup_via=via, acquisition=acq)
    assert r.status_code == 200, r.text
    with session_scope() as db:
        u = db.get(User, r.json()["user"]["id"])
        assert (u.signup_via, u.acquisition, u.signup_country) == (None, None, "US")


def test_signup_without_new_fields(client):
    r = register(client, "plain@example.com")
    assert r.status_code == 200
    with session_scope() as db:
        u = db.get(User, r.json()["user"]["id"])
        assert (u.signup_via, u.acquisition) == (None, None)


# ---------------- 首条字幕与第一次成功生成（M25、M6） ----------------


def test_first_cue_and_first_generation(client):
    login(client)
    uid = _uid(client)
    pid = _translation_profile(client)
    vid = _video(client)
    job_id = _job(client, vid, pid, key="key-stats-0201")
    with session_scope() as db:
        db.execute(update(Job).where(Job.id == job_id).values(created_at=func.now() - timedelta(seconds=7)))
    assert _upload(client, job_id).json()["accepted"]
    _run(FakeModel())
    with session_scope() as db:
        j = db.get(Job, job_id)
        first = db.get(User, uid).first_generation_at
        assert j.status == "completed" and 7000 <= j.first_cue_ms < 60_000
        assert first is not None
    job2 = _job(client, _video(client, "abcdefghijk"), pid, key="key-stats-0202")
    assert _upload(client, job2).json()["accepted"]
    _run(FakeModel())
    with session_scope() as db:
        assert db.get(Job, job2).first_cue_ms is not None
        assert db.get(User, uid).first_generation_at == first  # 以后不变


def test_no_translation_no_first_generation(client):
    login(client)
    uid = _uid(client)
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid, key="key-stats-0301")
    assert _upload(client, job_id).json()["accepted"]
    _run(FakeModel(plan=[httpx.Response(401, json={})] * 20))
    with session_scope() as db:
        assert db.get(Job, job_id).first_cue_ms is None
        assert db.get(User, uid).first_generation_at is None


# ---------------- 用量失败原因（M29） ----------------


def test_usage_error_code(client):
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid, key="key-stats-0401")
    assert _upload(client, job_id).json()["accepted"]
    _run(FakeModel(plan=[httpx.Response(429, json={})]))
    codes = [(r.outcome, r.error_code) for r in _rows(UsageRecord, UsageRecord.job_id == job_id)]
    assert codes == [("error", "model.rate_limited")]


@pytest.mark.parametrize("behave,outcome,code", [
    (lambda req: httpx.Response(200, json={}), "ok", None),
    (lambda req: httpx.Response(401, json={}), "error", "model.auth_failed"),
    (lambda req: httpx.Response(402, json={}), "error", "model.quota_exceeded"),
    ("timeout", "unknown", "model.timeout"),
    ("connect", "error", "model.network_error"),
])
def test_attempt_error_codes(behave, outcome, code, monkeypatch):
    """每次调用记下的失败原因与抛出的错误码一致（成功为空）。"""
    from vco.adapters import http_call

    monkeypatch.setattr(http_call.time, "sleep", lambda s: None)

    def handler(req):
        if behave == "timeout":
            raise httpx.ReadTimeout("t", request=req)
        if behave == "connect":
            raise httpx.ConnectError("c", request=req)
        return behave(req)

    attempts: list = []
    with httpx.Client(transport=httpx.MockTransport(handler)) as http:
        try:
            http_call.send(http, "translate", attempts, lambda: http.post("https://93.184.216.34/v1/x"))
            raised = None
        except http_call.CallError as e:
            raised = e.code
    assert raised == code
    assert attempts and all((a.outcome, a.error) == (outcome, code) for a in attempts)


@pytest.mark.parametrize("protocol,body,code", [
    ("openai_compatible", {"choices": []}, "model.invalid_response"),
    ("gemini", {"candidates": []}, "model.invalid_response"),
    ("anthropic", {"stop_reason": "refusal", "usage": {"input_tokens": 3, "output_tokens": 1}}, "model.refused"),
])
def test_failure_after_200_has_reason(protocol, body, code):
    """服务已回答（HTTP 200）但回答格式不对 / 拒答：最后一次调用结果仍记“已处理”，并带上失败原因（审查中-2）。"""
    from vco.adapters import http_call, translate

    attempts: list = []
    with httpx.Client(transport=httpx.MockTransport(lambda req: httpx.Response(200, json=body))) as http:
        with pytest.raises(http_call.CallError) as e:
            translate.translate(http, protocol, "https://93.184.216.34", "m", "k", "sys", "user", attempts)
    assert e.value.code == code
    assert [(a.outcome, a.error) for a in attempts] == [("ok", code)]


def test_asr_bad_answer_has_reason():
    from vco.adapters import asr, http_call

    attempts: list = []
    with httpx.Client(transport=httpx.MockTransport(lambda req: httpx.Response(200, text="not json"))) as http:
        with pytest.raises(http_call.CallError):
            asr.transcribe(http, "openai_compatible", "https://93.184.216.34/v1", "whisper-1", "k", asr.to_wav(b"\0\0" * 16000), "wav", 16000, None, "", attempts)
    assert [(a.outcome, a.error) for a in attempts] == [("ok", "model.invalid_response")]


# ---------------- 删除账户（Q4）与不存网络地址 ----------------


def test_delete_account_keeps_anonymous_stats(client, app):
    """删除账户（Q4 用户改选 B）：每天使用、看字幕时长、安装记录只去掉关联、匿名保留；汇总编号（只防重复）随账户删除。"""
    me = login(client, "gone@example.com")
    t = ext_login(client)
    iid = str(uuid.uuid4())
    _install(new_client(app), iid, token=t["access_token"])
    _, v = _seed(me["id"], cues=[(0, "a", "甲")])
    client.get(f"{API}/subtitle-versions/{v}/cues")
    _watch(client, [(v, 30)])
    assert client.request("DELETE", f"{API}/me", json={"confirm": True}).status_code == 200
    (d,) = _rows(DailyUsage)
    assert (d.user_id, d.loads_own, d.country) == (None, 1, "US")
    (w,) = _rows(DailyWatch)
    assert (w.user_id, w.seconds) == (None, 30)
    from vco.models import DailyLoad

    (ld,) = _rows(DailyLoad)
    assert (ld.user_id, ld.kind) == (None, "own")
    assert _rows(WatchReport) == []
    (i,) = _rows(ExtensionInstall)
    assert i.user_id is None and i.linked_at is not None  # 安装本身与“关联过”这件事保留（用户 2026-10-21 决定）
    # 同一邮箱重新注册：新账户的记录从头记，不与匿名记录混在一起
    again = login(new_client(app), "gone@example.com")
    c2 = new_client(app)
    login(c2, "gone@example.com")
    _, v2 = _seed(again["id"], cues=[(0, "a", "甲")])
    c2.get(f"{API}/subtitle-versions/{v2}/cues")
    assert len(_rows(DailyUsage)) == 2 and _daily(again["id"]).loads_own == 1


def test_items_over_config_rejected(client, monkeypatch):
    login(client)
    monkeypatch.setattr(get_settings(), "watch_report_max_items", 2)
    r = _watch(client, [("sub_a", 1), ("sub_b", 1), ("sub_c", 1)])
    assert r.status_code == 422 and r.json()["code"] == "request.invalid"


def test_rate_keys_and_logs_have_no_ip(client, caplog):
    """按来源限次的键只存散列；统计记录出错时日志只写错误类型（不带地址等原文）。"""
    client.get(f"{API}/extension/download", follow_redirects=False)
    _install(client, str(uuid.uuid4()))
    with session_scope() as db:
        keys = [k for (k,) in db.execute(__import__("sqlalchemy").text("select key from rate_limits")).all()]
    assert keys and not any("testclient" in k for k in keys)
    assert any(k.startswith("download_ip:") for k in keys) and any(k.startswith("install_ip:") for k in keys)

    def boom():
        raise RuntimeError("detail with 203.0.113.9")

    with session_scope() as db, caplog.at_level("ERROR", logger="vco.stats"):
        stats.record_safely(db, "测试", boom)
    assert "RuntimeError" in caplog.text and "203.0.113.9" not in caplog.text


def test_no_ip_columns():
    """新记录里没有网络地址字段。"""
    from vco.models import DailyLoad

    for model in (ExtensionDownload, ExtensionInstall, DailyUsage, DailyWatch, DailyLoad, WatchReport):
        assert not any("ip" in c.name.split("_") or "addr" in c.name for c in model.__table__.columns), model.__tablename__


def test_country_lookup_with_real_database():
    """本机装了地址库时核对真实文件读得对；没装时跳过（地址库不进 Git，见 scripts/update-geoip.sh）。"""
    from pathlib import Path

    from vco.config import get_settings

    s = get_settings()
    if not Path(s.geoip_db_path).is_file():
        pytest.skip("本机没有地址库文件")
    real = REAL_COUNTRY_OF
    assert real(s, "8.8.8.8") == "US"
    assert real(s, "114.114.114.114") == "CN"
    assert real(s, "127.0.0.1") is None and real(s, "10.0.0.1") is None and real(s, "unknown") is None and real(s, None) is None


def test_country_missing_database(tmp_path):
    from vco.config import get_settings

    s = get_settings().model_copy(update={"geoip_db_path": str(tmp_path / "none.mmdb")})
    assert REAL_COUNTRY_OF(s, "8.8.8.8") is None


def test_migration_down_and_up():
    """迁移 c3e5a7b9d1f2 可降可升（在临时数据库上，不动测试库）。"""
    import os
    import subprocess
    import sys

    from tests.conftest import ROOT

    db = "vco_test_mig_f181b"
    url = f"postgresql+psycopg://vco:vco-dev-only@127.0.0.1:5432/{db}"
    subprocess.run(["dropdb", "--if-exists", db], check=True)
    subprocess.run(["createdb", "-O", "vco", db], check=True)
    env = {**os.environ, "VCO_DATABASE_URL": url}
    names = "('extension_downloads','extension_installs','daily_usage','daily_watch','daily_loads','watch_reports')"
    q = f"select count(*) from information_schema.tables where table_schema = 'public' and table_name in {names}"
    count = lambda: int(subprocess.run(["psql", "-d", db, "-Atc", q], check=True, capture_output=True, text=True).stdout.strip())  # noqa: E731
    cq = ("select count(*) from information_schema.columns where table_schema = 'public' and ((table_name = 'users' and column_name in ('signup_country','signup_via','acquisition','first_generation_at'))"
          " or (table_name = 'jobs' and column_name = 'first_cue_ms') or (table_name = 'usage_records' and column_name = 'error_code'))")
    cols = lambda: int(subprocess.run(["psql", "-d", db, "-Atc", cq], check=True, capture_output=True, text=True).stdout.strip())  # noqa: E731
    alembic = lambda *a: subprocess.run([sys.executable, "-m", "alembic", *a], cwd=ROOT, env=env, check=True, capture_output=True)  # noqa: E731
    try:
        alembic("upgrade", "head")
        assert count() == 6
        assert cols() == 6
        alembic("downgrade", "b2d4f6a8c0e1")  # 降到 F18.1b 之前（之后还有 F18.2 的迁移，不能只降一步）
        assert count() == 0
        assert cols() == 0  # 加在已有表上的字段也一起去掉
        alembic("upgrade", "head")
        assert count() == 6
    finally:
        subprocess.run(["dropdb", "--if-exists", db], check=True)
