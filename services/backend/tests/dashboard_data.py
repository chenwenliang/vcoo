"""数据看板测试数据（F18.8）：后端测试用 Builder 造少量能手算的记录；浏览器测试用 seed() 在测试库造一整套（模拟数据）。

- 日期都按统计时区（config.stats_timezone）：day(n) = 今天往前 n 天（看板只算到昨天，所以记录一般用 n ≥ 1）。
- 浏览器测试：在 services/backend 下运行 `.venv/bin/python -m tests.dashboard_data <模式>`（读 VCO_DATABASE_URL），
  模式 normal / launch / few / zero 与原型 PROTO-002-v4 的“数据情况”相同；只删除、重造本工具造的记录（邮箱 @dash.e2e、视频地址 https://dash.e2e/）。
"""

from __future__ import annotations

import random
import sys
from datetime import date, datetime, time, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import delete, insert, select, update
from sqlalchemy.orm import Session

from vco.config import get_settings
from vco.models import (
    AuthSession,
    DailyLoad,
    DailyUsage,
    DailyWatch,
    DashboardCache,
    DashboardSettings,
    ExtensionDownload,
    ExtensionInstall,
    Job,
    ModelProfile,
    SentenceEdit,
    SourceCue,
    SourceTrack,
    SubtitleVersion,
    TranslatedCue,
    UsageRecord,
    User,
    Video,
)

DOMAIN = "dash.e2e"


def tz() -> ZoneInfo:
    return ZoneInfo(get_settings().stats_timezone)


def today() -> date:
    return datetime.now(tz()).date()


def day(n: int) -> date:
    return today() - timedelta(days=n)


def at(d: date, hour: int = 12, minute: int = 0) -> datetime:
    return datetime.combine(d, time(hour, minute), tzinfo=tz())


ORDER = (User, ModelProfile, AuthSession, Video, SourceTrack, SubtitleVersion, SourceCue, TranslatedCue, SentenceEdit, Job, UsageRecord,
         DailyUsage, DailyLoad, DailyWatch, ExtensionDownload, ExtensionInstall)


class Builder:
    """造记录（返回编号），先攒起来，flush() 时按外键顺序一次批量写入。后端测试里组合成能手算的场景。"""

    def __init__(self, db: Session, prefix: str = "t"):
        self.db = db
        self.p = prefix
        self.n = 0
        self.rows: dict[type, list[dict]] = {m: [] for m in ORDER}

    def add(self, table: type, /, **row) -> dict:
        self.rows[table].append(row)
        return row

    def flush(self) -> None:
        for m in ORDER:
            if self.rows[m]:
                self.db.execute(insert(m), self.rows[m])
                self.rows[m] = []

    def _id(self, kind: str) -> str:
        self.n += 1
        return f"{kind}_{self.p}{self.n:05d}"

    def record_start(self, d: date) -> None:
        self.db.execute(delete(DashboardSettings))
        self.db.execute(insert(DashboardSettings).values(id=1, record_start=d))

    def user(self, created: date, *, country: str | None = None, via: str | None = "web", acq: dict | None = None, ui: str | None = "zh",
             first_gen: datetime | None = None, hour: int = 10) -> str:
        uid = self._id("usr")
        self.add(User, id=uid, email=f"{uid}@{DOMAIN}", preferences={"ui_language": ui} if ui else {}, created_at=at(created, hour),
                                            signup_country=country, signup_via=via, acquisition=acq, first_generation_at=first_gen)
        return uid

    def profile(self, uid: str, *, test_status: str = "passed") -> None:
        self.add(ModelProfile, id=self._id("mp"), owner_id=uid, purpose="translation", protocol="openai_compatible",
                                                    endpoint="https://api.openai.com/v1", model="gpt-4o-mini", test_status=test_status)

    def extension_login(self, uid: str) -> None:
        self.add(AuthSession, id=self._id("ses"), user_id=uid, kind="extension", expires_at=at(today() + timedelta(days=30)))

    def video(self, platform: str = "youtube", duration_s: int = 600) -> str:
        vid = self._id("vid")
        self.add(Video, id=vid, platform=platform, platform_video_id=vid, canonical_url=f"https://{DOMAIN}/{vid}", duration_ms=duration_s * 1000, title=vid)
        return vid

    def version(self, uid: str, video: str, created: date, *, src: str = "en", dst: str = "zh-Hans", source_type: str = "human_caption", status: str = "complete",
                shared: bool = False, cues: int = 4, translated: int | None = None, edits: int = 0, model: str = "gpt-4o-mini") -> str:
        tid = self._id("trk")
        self.add(SourceTrack, id=tid, owner_id=uid, video_id=video, source_type=source_type, language=src)
        vid = self._id("sv")
        self.add(SubtitleVersion, id=vid, owner_id=uid, video_id=video, source_track_id=tid, source_language=src, target_language=dst, domain_id="general",
                                                       domain_hash="g", status=status, sharing_enabled=shared, created_at=at(created),
                                                       generation_metadata={"translation_model": model})
        translated = cues if translated is None else translated
        for i in range(cues):
            cid = f"c{i}"
            self.add(SourceCue, track_id=tid, cue_id=cid, start_ms=i * 5000, end_ms=i * 5000 + 4000, text=f"s{i}")
            if i < translated:
                self.add(TranslatedCue, version_id=vid, cue_id=cid, revision=1, start_ms=i * 5000, end_ms=i * 5000 + 4000, source_text=f"s{i}", target_text=f"t{i}", finalized=True)
        for i in range(edits):
            self.add(SentenceEdit, version_id=vid, sentence_id=f"c{i}", cue_ids=[f"c{i}"], text="e", machine={})
        return vid

    def job(self, uid: str, video: str, version: str, created: date, *, status: str = "completed", error: str | None = None, wait_ms: int | None = None,
            source_path: str = "human_caption", hour: int = 12) -> str:
        jid = self._id("job")
        self.add(Job, id=jid, owner_id=uid, video_id=video, version_id=version, mode="generate", source_policy="human_then_audio", status=status,
                                           config_snapshot={"source_path": source_path}, idempotency_key=jid, request_hash="h", created_at=at(created, hour),
                                           updated_at=at(created, hour), error_code=error, first_cue_ms=wait_ms)
        return jid

    def call(self, uid: str, created: date, *, job: str | None = None, model: str = "gpt-4o-mini", host: str = "api.openai.com", tokens_in: int = 1_000_000,
             tokens_out: int = 0, outcome: str = "ok", error: str | None = None, op: str = "translate", protocol: str = "openai_compatible") -> None:
        self.add(UsageRecord, owner_id=uid, job_id=job, protocol=protocol, operation=op, model=model, endpoint_host=host,
                                                   tokens_in=tokens_in, tokens_out=tokens_out, outcome=outcome, error_code=error, created_at=at(created))

    def usage(self, uid: str | None, d: date, *, gen: int = 0, own: int = 0, shared: int = 0, public: int = 0) -> None:
        self.add(DailyUsage, user_id=uid, day=d, generations=gen, loads_own=own, loads_shared=shared, loads_public=public)

    def load(self, uid: str | None, d: date, version: str, kind: str) -> None:
        self.add(DailyLoad, user_id=uid, day=d, version_id=version, kind=kind)

    def watch(self, uid: str | None, d: date, video: str, seconds: int) -> None:
        self.add(DailyWatch, user_id=uid, day=d, video_id=video, seconds=seconds)

    def download(self, d: date, *, country: str | None = "CN", ref: str | None = None, utm: dict | None = None, version: str = "0.2.0",
                 hour: int = 12, minute: int = 0) -> None:
        self.add(ExtensionDownload, version=version, country=country, ref_domain=ref, utm=utm or {}, created_at=at(d, hour, minute))

    def install(self, d: date, *, kind: str = "install", country: str | None = "CN", browser: str | None = "zh-CN", version: str = "0.2.0",
                uid: str | None = None, linked: datetime | None = None, hour: int = 9) -> str:
        iid = f"{self.p}{self.n:04d}-0000-4000-8000-{random.randrange(16**12):012x}"[:36]
        self.n += 1
        self.add(ExtensionInstall, install_id=iid, kind=kind, version=version, browser_language=browser, country=country, user_id=uid,
                                                        linked_at=linked, created_at=at(d, hour))
        return iid


def clear(db: Session) -> None:
    """删除本工具造的记录（邮箱 @dash.e2e、视频 https://dash.e2e/、本工具造的下载 / 安装）与当天保存的看板结果。"""
    users = select(User.id).where(User.email.like(f"%@{DOMAIN}"))
    videos = select(Video.id).where(Video.canonical_url.like(f"https://{DOMAIN}/%"))
    for tbl in (DailyUsage, DailyLoad, DailyWatch):
        db.execute(delete(tbl).where(tbl.user_id.in_(users)))
    db.execute(delete(DailyWatch).where(DailyWatch.video_id.in_(videos)))
    db.execute(delete(DailyLoad).where(DailyLoad.user_id.is_(None)))
    db.execute(delete(DailyUsage).where(DailyUsage.user_id.is_(None)))
    db.execute(delete(ExtensionDownload).where(ExtensionDownload.utm["dash"].astext == "1"))
    db.execute(delete(ExtensionInstall).where(ExtensionInstall.install_id.like("d%-0000-4000-8000-%")))
    db.execute(delete(User).where(User.email.like(f"%@{DOMAIN}")))  # 字幕、任务、用量、配置、登录随账户删除
    db.execute(delete(SubtitleVersion).where(SubtitleVersion.video_id.in_(videos)))
    db.execute(delete(SourceTrack).where(SourceTrack.video_id.in_(videos)))
    db.execute(delete(Video).where(Video.canonical_url.like(f"https://{DOMAIN}/%")))
    db.execute(delete(DashboardCache))


COUNTRIES = [("CN", 30), ("JP", 16), ("US", 12), ("TW", 9), ("KR", 6), ("DE", 4), ("GB", 4), (None, 3)]
PAIRS = [("en", "zh-Hans", 40), ("ja", "zh-Hans", 20), ("en", "ja", 15), ("ja", "en", 12), ("ko", "en", 8), ("zh-Hans", "en", 5)]
MODELS = [("gpt-4o-mini", "api.openai.com", 50), ("gpt-5.4-mini", "api.openai.com", 30), ("my-local-llm", "llm.example.org", 20)]
SOURCES = [("human_caption", 50), ("asr", 35), ("platform_auto", 15)]
FAIL = ["model.rate_limited", "model.auth_failed", "model.quota_exceeded", "translation.all_failed", "configuration.key_missing", "source.invalid", "job.blocked_expired"]
CALL_FAIL = ["model.rate_limited", "model.auth_failed", "model.timeout", "model.network_error", "model.invalid_response"]
CHANNELS = [({"utm_source": "newsletter"}, 10), ({"ref": "google.com"}, 20), ({"ref": "x.com"}, 12), (None, 30)]


def pick(rnd: random.Random, items):
    total = sum(w for *_, w in items)
    r = rnd.random() * total
    for it in items:
        r -= it[-1]
        if r <= 0:
            return it[:-1] if len(it) > 2 else it[0]
    return items[-1][:-1] if len(items[-1]) > 2 else items[-1][0]


def seed(db: Session, mode: str = "normal", *, users: int = 160, days: int = 120, rec_days: int = 45, seed_n: int = 20261023) -> dict:
    """浏览器测试用的一整套模拟数据（固定随机种子，每次一样）。mode：
    normal 记录了 rec_days 天；launch 记录开始日 = 今天（昨天以前没有新记录）；few 记录了 5 天、9 个用户；zero 最近 120 天什么都没有。"""
    rnd = random.Random(seed_n)
    random.seed(seed_n)
    clear(db)
    b = Builder(db, prefix="d")
    if mode == "launch":
        rec = today()
    elif mode == "few":
        rec, users, days = day(5), 9, 12
    elif mode == "zero":
        rec, days = day(rec_days + 200), 240
    else:
        rec = day(rec_days)
    b.record_start(rec)
    newest = 121 if mode == "zero" else 1
    vids_all: list[tuple[str, str]] = []
    for _ in range(40 if mode != "few" else 4):
        plat = "youtube" if rnd.random() < 0.7 else "x"
        vids_all.append((b.video(plat, 120 + int(rnd.random() * 900)), plat))
    for i in range(users):
        off = newest + int((rnd.random() ** 1.6) * (days - newest)) if mode != "few" else 1 + i % 10
        created = day(off)
        rec_user = created >= rec
        country = pick(rnd, COUNTRIES) if rec_user else None
        acq = pick(rnd, CHANNELS) if rec_user else None
        uid = b.user(created, country=country, via="extension" if rnd.random() < 0.6 else "web", acq=acq, ui="ja" if country == "JP" else ("en" if country in ("US", "GB", "DE") else "zh"))
        urow = b.rows[User][-1]
        used = rnd.random() < 0.85
        if not used:
            continue
        b.extension_login(uid)
        if rnd.random() < 0.85:
            b.profile(uid, test_status="failed" if rnd.random() < 0.1 else "passed")
        else:
            continue
        if rnd.random() < 0.15:
            continue  # 配好了还没成功生成
        first = max(newest, off - (0 if rnd.random() < 0.6 else 1 + int(rnd.random() * 4)))
        engaged = rnd.random() < 0.6
        first_gen = None
        for o in range(first, newest - 1, -1):
            if o != first and rnd.random() > (0.18 if engaged else 0.06):
                continue
            d = day(o)
            src, dst = pick(rnd, PAIRS)
            model, host = pick(rnd, MODELS)
            path = pick(rnd, SOURCES)
            video, plat = vids_all[int(rnd.random() * len(vids_all))]
            failed = rnd.random() < 0.08
            status = "failed" if failed else ("partial" if rnd.random() < 0.15 else "completed")
            v = b.version(uid, video, d, src=src, dst=dst, source_type="asr" if path == "asr" else path, status="complete" if status == "completed" else "partial",
                          shared=rnd.random() < 0.25, cues=4, translated=0 if failed else (4 if rnd.random() < 0.9 else 3), edits=1 if rnd.random() < 0.2 else 0, model=model)
            wait = None if (failed or d < rec) else int((1 + rnd.random() * 2 if path == "human_caption" else 3 + rnd.random() * 9) * 1000)
            j = b.job(uid, video, v, d, status=status, error=FAIL[int(rnd.random() * len(FAIL))] if failed else None, wait_ms=wait, source_path=path)
            if not failed and first_gen is None:
                first_gen = at(d, 12)
            for _ in range(2 + int(rnd.random() * 4)):
                bad = rnd.random() < 0.05
                b.call(uid, d, job=j, model=model, host=host, tokens_in=20000 + int(rnd.random() * 30000), tokens_out=5000, outcome="error" if bad else "ok",
                       error=(CALL_FAIL[int(rnd.random() * len(CALL_FAIL))] if (bad and d >= rec) else None))
            if d >= rec:
                loads = 1 if rnd.random() < 0.4 else 0
                b.usage(uid, d, gen=1, own=loads)
                if loads:
                    b.load(uid, d, v, "own")
                b.watch(uid, d, video, int((200 + rnd.random() * 1200) if engaged else (20 + rnd.random() * 60)))
        if first_gen is not None:
            urow["first_generation_at"] = first_gen
        if created >= rec:
            b.install(created, country=country or "CN", uid=uid, linked=at(created, 11))
    # 没注册的安装、下载（记录开始之后）
    for o in range(max(1, (today() - rec).days), newest - 1, -1):
        d = day(o)
        if d < rec or d >= today():
            continue
        for _ in range(int(rnd.random() * 3)):
            b.install(d, country=pick(rnd, COUNTRIES) or "CN")
        for _ in range(1 + int(rnd.random() * 5)):
            b.download(d, country=pick(rnd, COUNTRIES), ref=rnd.choice([None, "google.com", "x.com"]), utm={"dash": "1"})
    b.flush()
    db.commit()
    return {"rec_start": rec.isoformat(), "users": users}


if __name__ == "__main__":
    from vco.db import get_engine

    from vco.app import dashboard as dash

    import time as clock

    with Session(get_engine()) as s:
        # 测试服务的处理程序正在定时算时先等它算完（最多 2 分钟），免得它算完把按旧数据算的结果写回来
        for _ in range(240):
            if not s.scalar(select(DashboardSettings.build_lease_until).where(DashboardSettings.id == 1)):
                break
            s.rollback()
            clock.sleep(0.5)
        s.rollback()
        out = seed(s, sys.argv[1] if len(sys.argv) > 1 else "normal")
        # 换一份数据后：记为“今天已定时算过”，处理程序不再按旧数据定时算；再清一次保存的结果，页面第一次打开时按新数据现算并保存
        st = get_settings()
        s.execute(update(DashboardSettings).values(built_asof=dash.today(st) - timedelta(days=1), built_version=dash.version(st), build_lease_until=None))
        s.execute(delete(DashboardCache))
        s.commit()
    print(out)
