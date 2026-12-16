"""说明书：docs/reference/api-admin-ops.md 7.10；每个指标的口径见 PLAN-010-v1-F18.8 第二节，与本文件不一致时以本文件为准（改这里时同步更新）。

看板格子与详情页“这段时间”的数用同一个算法（DEFS），两边一定相同。
"""

from __future__ import annotations

import hashlib
import json
import re
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from functools import cached_property, lru_cache
from datetime import date, datetime, time, timedelta
from pathlib import Path
from typing import Any, Callable, get_args
from zoneinfo import ZoneInfo

from sqlalchemy import delete, select, text
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from vco.app import prices
from vco.app.common import db_now, utcnow
from vco.app.deletion import PLATFORM_USER_ID
from vco.app.library import PROCESSED as LIB_PROCESSED
from vco.app import usage as cost
from vco.app.videos import VideoResolve
from vco.config import Settings
from vco.domain import metrics as M
from vco.domain import pricing
from vco.domain import sources as SOURCES
from vco.domain.coverage import caption_ranges, coverage
from vco.models import DashboardCache, DashboardSettings, WorkerHeartbeat

SOURCE = {"human_caption": "human", "platform_auto": "xauto", "asr": "asr", "audio": "asr"}
USER_KEYS = ("country", "ui", "channel", "entry", "browser", "upair")
EVENT_KEYS = ("pair", "platform", "source", "model", "provider", "newold")
FILTER_KEYS = ("country", "pair", "platform", "source", "model", "channel", "entry")
DASH_KEYS = ("country", "pair", "platform")
_FORMAT = {
    "country": re.compile(r"[A-Z]{2}"),
    "pair": re.compile(r"[A-Za-z0-9-]{1,35}>[A-Za-z0-9-]{1,35}"),
    "platform": re.compile("|".join(map(re.escape, get_args(VideoResolve.model_fields["platform"].annotation)))),
    "source": re.compile("|".join(map(re.escape, sorted(set(SOURCE.values()))))),
    "newold": re.compile("new|old"),
}
_GENERIC = re.compile(r"[^\x00-\x1f\x7f<>\"`\\]{1,255}")
PICK_EXTRA = ("__other", "—")


def value_ok(key: str, v: str, *, pick: bool = False) -> bool:
    if pick and v in PICK_EXTRA:
        return True
    return bool(_FORMAT.get(key, _GENERIC).fullmatch(v))


def today(settings: Settings) -> date:
    return utcnow().astimezone(ZoneInfo(settings.stats_timezone)).date()


def record_start(db: Session, settings: Settings) -> date:
    """没有这一行（如测试清空后）时按今天：昨天以前都“还没有记录”。"""
    row = db.get(DashboardSettings, 1)
    return row.record_start if row is not None else today(settings)


# ======================================================================
# 读数据：一次请求读一次，之后在内存里按条件算
# ======================================================================


@dataclass
class Data:
    rec: date
    yesterday: date
    users: dict[str, dict]
    jobs: list[dict]
    usage_days: list[dict]  # 每天使用（只有还在的账户；匿名的只用来数次数，这里不需要）
    loads: list[dict]  # 加载已有字幕（含匿名）
    watch: list[dict]  # 看字幕时长（含匿名）
    downloads: list[dict]
    installs: list[dict]
    calls: list[dict]  # 翻译、识别调用（用量记录）
    versions: list[dict]
    first_use: dict[str, date]
    db: Session
    settings: Settings
    _processed: dict[str, int] = field(default_factory=dict)
    _sentences: dict[str, dict] = field(default_factory=dict)
    _by_job: dict[str, list[dict]] | None = None

    @property
    def end_at(self) -> datetime:
        """今天 0 点（统计时区）：早于它的才算“到昨天”。"""
        t = self.yesterday + timedelta(days=1)
        return datetime(t.year, t.month, t.day, tzinfo=ZoneInfo(self.settings.stats_timezone))

    def sentence_stats(self, ids: list[str]) -> dict[str, dict]:
        """这些字幕的句子数：应翻译的行、没翻译成功的行（与资料库同一判断 library._translated）、有译文的句子、改过的句子。
        只算用到的字幕（全部字幕一起算太慢），算过的记下来。"""
        need = [i for i in dict.fromkeys(ids) if i not in self._sentences]
        if need:
            for i in need:
                self._sentences[i] = {"total": 0, "untranslated": 0, "sentences": 0, "edits": 0}
            p = {"ids": need}
            for r in self.db.execute(text("""select v.id, count(sc.id) as total,
                    count(sc.id) filter (where t.cue_id is null) as untranslated
                  from subtitle_versions v join source_cues sc on sc.track_id = v.source_track_id
                  left join translated_cues t on t.version_id = v.id and t.cue_id = sc.cue_id and t.finalized
                    and (t.target_text <> '' or (t.sentence_id is not null and t.sentence_id <> t.cue_id))
                  where v.id = any(:ids) group by v.id"""), p).mappings():
                self._sentences[r["id"]].update(total=r["total"], untranslated=r["untranslated"])
            # 有译文的句子：按句去重（一句的几行算一句）；先去重再数，比 count(distinct) 快、结果相同
            for r in self.db.execute(text("""select id, count(*) as n from (select distinct version_id as id, coalesce(sentence_id, cue_id) as sid from translated_cues
                  where version_id = any(:ids) and finalized and target_text <> '') x group by id"""), p).mappings():
                self._sentences[r["id"]]["sentences"] = r["n"]
            for r in self.db.execute(text("select version_id as id, count(*) as n from sentence_edits where version_id = any(:ids) group by version_id"), p).mappings():
                self._sentences[r["id"]]["edits"] = r["n"]
        return {i: self._sentences[i] for i in ids}

    def calls_by_job(self) -> dict[str, list[dict]]:
        """每个任务的调用（M28 用）：分组一次，各时间点共用（PLAN-015-v1-C6，原来每个时间点都重新分组全部调用）。"""
        if self._by_job is None:
            self._by_job = defaultdict(list)
            for x in self.calls:
                if x["job"]:
                    self._by_job[x["job"]].append(x)
        return self._by_job

    def processed_ms(self, ids: list[str]) -> dict[str, int]:
        """这些字幕已处理的视频时长：与资料库“已有多少”同一算法（library.version_coverage → domain.coverage），
        只是一次读出要用的数据（逐份查太慢），再交给同一个 coverage 计算。算过的记下来。"""
        need = [i for i in dict.fromkeys(ids) if i not in self._processed]
        if need:
            self._load_processed(need)
        return {i: self._processed.get(i, 0) for i in ids}

    def _load_processed(self, ids: list[str]) -> None:
        for i in ids:
            self._processed[i] = 0
        p = {"ids": ids, "st": list(LIB_PROCESSED)}
        info = self.db.execute(text("""select v.id, v.status, v.source_track_id, st.source_type, vid.duration_ms from subtitle_versions v
                                        join videos vid on vid.id = v.video_id left join source_tracks st on st.id = v.source_track_id where v.id = any(:ids)"""), p).mappings().all()
        spans = {r["track_id"]: (r["a"], r["b"]) for r in self.db.execute(text("""select track_id, min(start_ms) as a, max(end_ms) as b from source_cues
                                        where track_id in (select source_track_id from subtitle_versions where id = any(:ids)) group by track_id"""), p).mappings()}
        segs: dict[str, list] = defaultdict(list)
        for r in self.db.execute(text("""select coalesce(s.version_id, j.version_id) as vid, s.media_start_ms as a, s.media_end_ms as b, s.status
                                          from asr_segments s left join jobs j on j.id = s.job_id
                                          where (s.version_id = any(:ids) or j.version_id = any(:ids))
                                            and s.status = any(:st) and s.media_start_ms is not null and s.media_end_ms is not null"""), p).mappings():
            if r["vid"] and r["b"] > r["a"]:
                segs[r["vid"]].append(r)
        kinds = {v["id"]: SOURCES.TRACK_KIND.get(v["source_type"]) if v["source_type"] else None for v in info}
        # 人工字幕路径按已有译文的行数比例折算（PLAN-015-v1-C3 Q1）：行数与没有译文的行数与资料库同一判断（library._translated），一次读出
        stats = self.sentence_stats([i for i, k in kinds.items() if SOURCES.is_caption_path(k)])
        for v in info:
            kind = kinds[v["id"]]
            total = v["duration_ms"]
            caption = None
            if SOURCES.is_caption_path(kind):
                sp = spans.get(v["source_track_id"]) or (None, None)
                processed = caption_ranges(total, sp[0], sp[1])
                silent: list = []
                caption, untranslated = stats[v["id"]]["total"], stats[v["id"]]["untranslated"]
            else:
                processed = [(int(x["a"]), int(x["b"])) for x in segs.get(v["id"], [])]
                silent = [(int(x["a"]), int(x["b"])) for x in segs.get(v["id"], []) if x["status"] == "silent"]
                untranslated = 0
            cov = coverage(complete=v["status"] == "complete", processed=processed, silent=silent, total_ms=total, untranslated=untranslated, caption_cues=caption)
            self._processed[v["id"]] = int(cov.processed_ms or 0)


def _channel(acq: dict | None, created: date, rec: date) -> str | None:
    """获取渠道：推广来源（utm_source）> 来源网站域名 > 直接访问；记录开始前注册的不知道（None）。"""
    if acq:
        return acq.get("utm_source") or acq.get("ref") or "direct"
    return "direct" if created >= rec else None


def load(db: Session, settings: Settings) -> Data:
    tz = settings.stats_timezone
    rec = record_start(db, settings)
    yday = today(settings) - timedelta(days=1)
    p = {"tz": tz, "plat": PLATFORM_USER_ID, "y": yday}
    q = lambda sql: db.execute(text(sql), p).mappings().all()  # noqa: E731

    # 账户：注册日、国家、入口、渠道、界面语言、第一次有译文的时刻；用过插件、翻译模型配置、浏览器语言
    users: dict[str, dict] = {}
    for r in q("""select id, created_at, (created_at at time zone :tz)::date as d, signup_country, signup_via, acquisition,
                    preferences->>'ui_language' as ui, first_generation_at from users where id <> :plat"""):
        users[r["id"]] = {
            "id": r["id"], "created_at": r["created_at"], "d": r["d"], "country": r["signup_country"] or "ZZ", "entry": r["signup_via"] or "—",
            "channel": _channel(r["acquisition"], r["d"], rec) or "—", "ui": r["ui"] or "—", "first_gen_at": r["first_generation_at"],
            "browser": "—", "used": False, "has_model": False, "test_failed": False, "upair": "—",
        }
    for r in q("select distinct user_id from sessions where kind = 'extension'"):
        if r["user_id"] in users:
            users[r["user_id"]]["used"] = True
    for r in q("select distinct on (user_id) user_id, browser_language from extension_installs where user_id is not null order by user_id, linked_at"):
        if r["user_id"] in users:
            users[r["user_id"]]["used"] = True
            users[r["user_id"]]["browser"] = r["browser_language"] or "—"
    for r in q("select owner_id, test_status from model_profiles where purpose = 'translation'"):
        if r["owner_id"] in users:
            users[r["owner_id"]]["has_model"] = True
            users[r["owner_id"]]["test_failed"] = r["test_status"] == "failed"

    # 生成任务（Q3：用任务表；已删除账户 / 字幕的任务随之没有）
    jobs = []
    for r in q("""select j.id, j.owner_id, j.created_at, (j.created_at at time zone :tz)::date as d, j.status, j.error_code, j.first_cue_ms,
                    j.config_snapshot->>'source_path' as src, j.version_id, v.source_language as sl, v.target_language as tl, vid.platform,
                    v.generation_metadata->>'translation_model' as model,
                    exists(select 1 from translated_cues t where t.version_id = j.version_id and t.finalized and t.target_text <> '') as has_text
                  from jobs j join subtitle_versions v on v.id = j.version_id join videos vid on vid.id = j.video_id
                  where j.owner_id <> :plat and (j.created_at at time zone :tz)::date <= :y"""):
        if r["owner_id"] not in users:
            continue
        jobs.append({
            "id": r["id"], "uid": r["owner_id"], "at": r["created_at"], "d": r["d"], "status": r["status"], "reason": M.job_reason(r["error_code"]),
            "wait_s": r["first_cue_ms"] / 1000 if r["first_cue_ms"] is not None else None, "source": SOURCE.get(r["src"] or "", "—"),
            "vid": r["version_id"], "pair": f"{r['sl']}>{r['tl']}", "platform": r["platform"], "model": r["model"] or "—", "has_text": r["has_text"],
        })
    # 第一次有译文：F18.1b 起记在账户上；以前没记的，用最早一个有译文的任务（定义写进报告）
    for j in sorted(jobs, key=lambda x: x["at"]):
        u = users[j["uid"]]
        if u["upair"] == "—":
            u["upair"] = j["pair"]
        if u["first_gen_at"] is None and j["has_text"]:
            u["first_gen_at"] = j["at"]
        u["used"] = True
    for u in users.values():
        u["first_gen"] = u["first_gen_at"].astimezone(ZoneInfo(tz)).date() if u["first_gen_at"] else None

    usage_days = [dict(r) for r in q("""select user_id as uid, day as d, generations as gen, loads_own + loads_shared + loads_public as loads
                                        from daily_usage where user_id is not null and day <= :y and (generations > 0 or loads_own + loads_shared + loads_public > 0)""") if r["uid"] in users]
    for r in usage_days:
        users[r["uid"]]["used"] = True
    loads = [dict(r) for r in q("""select l.user_id as uid, l.day as d, l.kind, v.source_language || '>' || v.target_language as pair, vid.platform
                                   from daily_loads l left join subtitle_versions v on v.id = l.version_id left join videos vid on vid.id = v.video_id
                                   where l.day <= :y""")]
    watch = [dict(r) for r in q("""select w.user_id as uid, w.day as d, w.video_id as video, w.seconds as s, vid.platform
                                   from daily_watch w join videos vid on vid.id = w.video_id where w.day <= :y""")]
    downloads = [{**dict(r), "channel": r["utm_source"] or r["ref_domain"] or "direct"} for r in q(
        """select (created_at at time zone :tz)::date as d, country, ref_domain, utm->>'utm_source' as utm_source, version
           from extension_downloads where (created_at at time zone :tz)::date <= :y""")]
    installs = [dict(r) for r in q("""select (created_at at time zone :tz)::date as d, created_at, kind, country, browser_language as browser, version,
                                      user_id as uid, linked_at from extension_installs where (created_at at time zone :tz)::date <= :y""")]
    for x in downloads + installs:
        x["country"] = x["country"] or "ZZ"
        x["browser"] = x.get("browser") or "—"
    # 翻译、识别调用：费用按 F18.5 价格表（与“用量与费用”同一算法），测试连接不算
    t = prices.table(db)
    calls = []
    for r in q("""select u.owner_id as uid, u.created_at, (u.created_at at time zone :tz)::date as d, u.operation as op, u.protocol, u.model,
                    u.endpoint_host as host, u.tokens_in, u.tokens_out, u.audio_ms, u.outcome, u.error_code, u.job_id,
                    v.source_language || '>' || v.target_language as pair, vid.platform, j.config_snapshot->>'source_path' as src, j.version_id
                  from usage_records u left join jobs j on j.id = u.job_id left join subtitle_versions v on v.id = j.version_id left join videos vid on vid.id = j.video_id
                  where u.operation in ('translate', 'asr') and (u.created_at at time zone :tz)::date <= :y"""):
        if r["uid"] not in users:
            continue
        self_hosted = r["protocol"] in t.self_hosted
        entry = None if self_hosted else pricing.source_of(t, r["op"], r["host"], r["model"])
        kind = cost.kind_of(r["outcome"], self_hosted)
        counted = kind == cost.CHARGED
        usd = cost.charged_usd(t, r["op"], r["host"], r["model"], r["protocol"], r["created_at"], r["tokens_in"], r["tokens_out"], r["audio_ms"]) if kind != cost.FREE else None
        calls.append({
            "uid": r["uid"], "d": r["d"], "counted": counted, "maybe": kind == cost.MAYBE, "used": cost.used(r["op"], r["tokens_in"], r["tokens_out"], r["audio_ms"]), "failed": r["outcome"] == "error" or bool(r["error_code"]),
            "reason": "unrecorded" if (r["outcome"] == "error" and not r["error_code"] and r["d"] < rec) else M.call_reason(r["error_code"]),
            "usd": usd, "self_hosted": self_hosted, "provider": entry.provider if entry else "—", "model": r["model"] or "—", "pair": r["pair"], "platform": r["platform"],
            "source": SOURCE.get(r["src"] or "", "—"), "job": r["job_id"], "vid": r["version_id"],
        })
    versions = [dict(r) for r in q("""select v.id, v.owner_id as uid, v.video_id as video, (v.created_at at time zone :tz)::date as d, v.status, v.sharing_enabled as shared,
                                      v.source_language || '>' || v.target_language as pair, vid.platform, st.source_type as src
                                      from subtitle_versions v join videos vid on vid.id = v.video_id left join source_tracks st on st.id = v.source_track_id
                                      where (v.created_at at time zone :tz)::date <= :y""")]
    for v in versions:
        v["source"] = SOURCE.get(v["src"] or "", "—")
        v["public"] = v["uid"] == PLATFORM_USER_ID
    # 第一次使用（Q2）：每天使用记录与生成任务（含 F18.1b 以前的）里最早的一天
    first_use: dict[str, date] = {}
    for x in [*usage_days, *jobs]:
        if x["uid"] in users and (x["uid"] not in first_use or x["d"] < first_use[x["uid"]]):
            first_use[x["uid"]] = x["d"]
    return Data(rec, yday, users, jobs, usage_days, loads, watch, downloads, installs, calls, versions, first_use, db, settings)


# ======================================================================
# 按条件筛选（地区 / 语言对 / 平台 + 详情页的筛选；dim / val = 构成或分组对比里点选的一项）
# ======================================================================


class Ctx:
    """按条件筛过的数据。各类记录用到才筛（cached_property），没有对应条件时直接用全部；按天的查找建一次索引。"""

    def __init__(self, data: Data, f: dict[str, str] | None = None):
        f = {k: v for k, v in (f or {}).items() if v not in (None, "")}
        self._others = set(f.pop("others", None) or [])
        self.f = f
        self.d = data
        self.rec = data.rec
        st = data.settings
        self.small_n, self.aha_s, self.north_s = st.dashboard_small_n, st.dashboard_aha_s, st.dashboard_north_s
        self.user_filtered = any(k in f for k in USER_KEYS)
        self._idx: dict[int, dict[date, list]] = {}

    def ok(self, key: str, v: Any) -> bool:
        if key not in self.f:
            return True
        return (v not in self._others) if self.f[key] == "__other" else v == self.f[key]

    def _newold(self, x: dict) -> str:
        fu = self.d.first_use
        return "new" if x["uid"] in fu and 0 <= (x["d"] - fu[x["uid"]]).days <= 6 else "old"

    def _rows(self, rows: list[dict], keys: tuple[str, ...], *, owner: str = "user") -> list[dict]:
        """owner：user = 必须是筛过的账户；anon = 匿名记录在没有按人的筛选时也算；none = 不看账户。keys：这类记录能按哪些条件筛。"""
        active = [k for k in keys if k in self.f]
        if not active and (owner == "none" or not self.user_filtered):
            return rows
        users = self.users
        out = []
        for x in rows:
            uid = x.get("uid")
            if owner == "user" and self.user_filtered and uid not in users:
                continue
            if owner == "anon" and self.user_filtered and (not uid or uid not in users):
                continue
            good = True
            for k in active:
                if k == "newold":
                    if not uid or not self.ok("newold", self._newold(x)):
                        good = False
                        break
                elif not self.ok(k, x.get(k)):
                    good = False
                    break
            if good:
                out.append(x)
        return out

    @cached_property
    def users(self) -> dict[str, dict]:
        if not self.user_filtered:
            return self.d.users
        return {k: u for k, u in self.d.users.items() if all(self.ok(k2, u[k2]) for k2 in USER_KEYS)}

    @cached_property
    def jobs(self) -> list[dict]:
        return self._rows(self.d.jobs, ("pair", "platform", "source", "model", "newold"))

    @cached_property
    def loads(self) -> list[dict]:
        if any(k in self.f for k in ("source", "model", "provider")):
            return []  # 加载没有字幕来源、模型、服务商
        return self._rows(self.d.loads, ("pair", "platform", "newold"), owner="anon")

    @cached_property
    def watch(self) -> list[dict]:
        return self._rows(self.d.watch, ("platform", "newold"), owner="anon")

    @cached_property
    def calls(self) -> list[dict]:
        return self._rows(self.d.calls, ("pair", "platform", "source", "model", "provider"))

    @cached_property
    def downloads(self) -> list[dict]:
        return self._rows(self.d.downloads, ("country", "channel", "version"), owner="none")

    @cached_property
    def installs(self) -> list[dict]:
        return self._rows(self.d.installs, ("country", "browser", "version"), owner="none")

    @cached_property
    def versions(self) -> list[dict]:
        return self._rows(self.d.versions, ("pair", "platform", "source"), owner="none")

    @cached_property
    def active_days(self) -> dict[str, set[date]]:
        """活跃（某人某天）：没有按语言对 / 平台等的筛选时看每天使用记录；有时看当天有没有符合条件的生成或加载。"""
        out: dict[str, set[date]] = defaultdict(set)
        rows = [*self.jobs, *self.loads] if any(k in self.f for k in EVENT_KEYS) else self.d.usage_days
        users = self.users
        for x in rows:
            if x["uid"] in users and x["d"] >= self.rec:
                out[x["uid"]].add(x["d"])
        return out

    @cached_property
    def person_days(self) -> dict[str, set[date]]:
        """按人的活跃（留存、构成、流失用）：只按人筛，不按语言对等。"""
        out: dict[str, set[date]] = defaultdict(set)
        users = self.users
        for x in self.d.usage_days:
            if x["uid"] in users and x["d"] >= self.rec:
                out[x["uid"]].add(x["d"])
        return out

    @cached_property
    def first_use(self) -> dict[str, date]:
        users = self.users
        return {k: v for k, v in self.d.first_use.items() if k in users}

    @cached_property
    def watch_by_uid(self) -> dict[str, list[dict]]:
        """每人看字幕的记录（Aha 用）：按人的指标不按平台筛（第十二节，与原型 watchOf 一致）。"""
        out: dict[str, list[dict]] = defaultdict(list)
        for x in self.d.watch:
            if x["uid"]:
                out[x["uid"]].append(x)
        return out

    @cached_property
    def _active_by_day(self) -> dict[date, set[str]]:
        out: dict[date, set[str]] = defaultdict(set)
        for uid, ds in self.active_days.items():
            for d in ds:
                out[d].add(uid)
        return out

    @cached_property
    def _users_by_day(self) -> dict[date, list[dict]]:
        out: dict[date, list[dict]] = defaultdict(list)
        for u in self.users.values():
            out[u["d"]].append(u)
        return out

    # ---- 工具 ----
    def is_rec(self, d: date) -> bool:
        return d >= self.rec

    def cover(self, days: list[date]) -> str:
        r = [self.is_rec(d) for d in days]
        return "full" if all(r) else ("part" if any(r) else "none")

    def within(self, rows: list[dict], days: list[date]) -> list[dict]:
        """这些记录里落在这几天的（按天建一次索引）。"""
        idx = self._idx.get(id(rows))
        if idx is None:
            idx = defaultdict(list)
            for x in rows:
                idx[x["d"]].append(x)
            self._idx[id(rows)] = idx
        out: list[dict] = []
        for d in days:
            out.extend(idx.get(d, ()))
        return out

    def regs(self, days: list[date]) -> list[dict]:
        out: list[dict] = []
        for d in days:
            out.extend(self._users_by_day.get(d, ()))
        return out

    def active_set(self, days: list[date]) -> set[str]:
        out: set[str] = set()
        for d in days:
            if self.is_rec(d):
                out |= self._active_by_day.get(d, set())
        return out

    def avg_dau(self, days: list[date]) -> float | None:
        rd = [d for d in days if self.is_rec(d)]
        if not rd:
            return None
        return sum(len(self._active_by_day.get(d, ())) for d in rd) / len(rd)

    def viewers(self, days: list[date]) -> int:
        m: dict[str, int] = defaultdict(int)
        for x in self.within(self.watch, days):
            if x["uid"] and self.is_rec(x["d"]):
                m[x["uid"]] += x["s"]
        return sum(1 for s in m.values() if s >= self.north_s)

    def matured(self, u: dict) -> bool:
        return (self.d.yesterday - u["d"]).days >= 6  # 注册日起 7 天都已过完（含注册当天）

    def activated7(self, u: dict) -> bool:
        return u["first_gen"] is not None and 0 <= (u["first_gen"] - u["d"]).days <= 6

    def aha(self, u: dict) -> bool:
        """注册日起 7 天内在同一个视频上累计看了 ≥ aha_s 秒（METRICS Q3）。记录开始前注册的不判断。"""
        per: dict[str, int] = defaultdict(int)
        for x in self.watch_by_uid.get(u["id"], []):
            if 0 <= (x["d"] - u["d"]).days <= 6:
                per[x["video"]] += x["s"]
        return any(s >= self.aha_s for s in per.values())

    def w1_ok(self, uid: str) -> bool:
        """次周留存能判断：第一次使用后第 7–13 天都已过完，且都在记录开始之后。"""
        f = self.first_use.get(uid)
        return f is not None and (self.d.yesterday - f).days >= 13 and f + timedelta(days=7) >= self.rec

    def active_between(self, uid: str, a: date, b: date) -> bool:
        ds = self.person_days.get(uid, set())
        return any(a + timedelta(days=i) in ds for i in range((b - a).days + 1))

    def retained_w1(self, uid: str) -> bool:
        f = self.first_use[uid]
        return self.active_between(uid, f + timedelta(days=7), f + timedelta(days=13))


# ======================================================================
# 每个指标的算法（与原型 admin-metrics.js 的 DEFS 对应）
# res：{kind: count | rate | median | pair, v, num, den, n, unit, wait(note), na(原因), parts, partsBy, extra}
# ======================================================================


def _cnt(v, **kw):
    return {"kind": "count", "v": v, **kw}


def _rate(num, den, unit, na, **kw):
    return {"kind": "rate", "num": num, "den": den, "unit": unit, "na": na, **kw}


def _parts(rows, key, val=lambda x: 1) -> dict:
    out: dict[str, float] = defaultdict(float)
    for x in rows:
        out[str(key(x))] += val(x)
    return dict(out)


def _mat_wait(c: Ctx, matured: list, regs: list) -> dict | None:
    if matured or not regs:
        return None
    first = min(u["d"] for u in regs)
    return M.note_wait_date(7, first + timedelta(days=7))


def m1(c, d):
    return _cnt(len(c.within(c.downloads, d)))


def m2(c, d):
    return _cnt(sum(1 for x in c.within(c.installs, d) if x["kind"] == "install"))


def m3(c, d):
    return _cnt(len(c.regs(d)))


def m4(c, d):
    """注册 ÷ 下载：两边都只算记录开始日起的日子（第十二节；下载在那以前没有记录）。"""
    rd = [x for x in d if c.is_rec(x)]
    return _rate(len(c.regs(rd)), len(c.within(c.downloads, rd)), M.TIMES, "no_dl")


def m5(c, d):
    """安装后 7 天内关联到账户、且这个账户是安装之后才注册的（Q5）。只算新安装、已满 7 天的。"""
    allx = [x for x in c.within(c.installs, d) if x["kind"] == "install"]
    im = [x for x in allx if (c.d.yesterday - x["d"]).days >= 6]
    def reg_after(x):
        u = c.d.users.get(x["uid"]) if x["uid"] else None
        return bool(u and x["linked_at"] and x["linked_at"] < c.d.end_at and (x["linked_at"] - x["created_at"]).days < 7 and u["created_at"] >= x["created_at"])
    wait = M.note_wait_date(7, min(x["d"] for x in allx) + timedelta(days=7)) if (not im and allx) else None
    return _rate(sum(1 for x in im if reg_after(x)), len(im), M.TIMES, "no_inst_mature", wait=wait)


def m6(c, d):
    regs = c.regs(d)
    mat = [u for u in regs if c.matured(u)]
    return _rate(sum(1 for u in mat if c.activated7(u)), len(mat), M.PEOPLE, "no_matured7", wait=_mat_wait(c, mat, regs))


def m7(c, d):
    regs = [u for u in c.regs(d) if c.is_rec(u["d"])]
    mat = [u for u in regs if c.matured(u)]
    wait = None
    if not mat:
        wait = _mat_wait(c, [], regs) if regs else (M.note_wait_date(7, c.rec + timedelta(days=7)) if (c.d.yesterday - c.rec).days < 6 else None)
    return _rate(sum(1 for u in mat if c.aha(u)), len(mat), M.PEOPLE, "no_matured7", wait=wait)


STAGES = ("notUsed", "noModel", "testFailed", "genFailed")


def m8(c, d):
    regs = c.regs(d)
    mat = [u for u in regs if c.matured(u)]
    p = {k: 0 for k in STAGES}
    for u in mat:
        if c.activated7(u):
            continue
        k = "notUsed" if not u["used"] else "noModel" if not u["has_model"] else "testFailed" if u["test_failed"] else "genFailed"
        p[k] += 1
    return _cnt(sum(p.values()), parts=p, unit=M.PEOPLE, na="no_matured7", na_if_empty=not mat, wait=_mat_wait(c, mat, regs))


def m9(c, d):
    mat = [u for u in c.regs(d) if c.matured(u)]
    act = [u for u in mat if c.activated7(u)]
    vals = [max(0.2, (u["first_gen_at"] - u["created_at"]).total_seconds() / 3600) for u in act]
    return {"kind": "median", "v": M.median(vals), "vals": vals, "n": len(vals), "unit": M.PEOPLE, "na": "no_act" if mat else "no_matured7"}


def m10(c, d):
    v = c.avg_dau(d)
    return _cnt(v)


def m10_bucket(c, d):
    return _cnt(len(c.active_set(d)))


def m11(c, d):
    w = M.last_days(d[-1], 7)
    if all(c.is_rec(x) for x in w):
        return _cnt(c.viewers(w))
    return _cnt(None, wait=None if c.cover(d) == "none" else M.note_wait_date(7, c.rec + timedelta(days=7)))


def m11_week(c, d):
    return _cnt(c.viewers(d) if all(c.is_rec(x) for x in d) else None)


def m12(c, d):
    cov = c.cover(d)
    mau = len(c.active_set(d))
    return _rate(c.avg_dau(d) or 0, mau, M.PEOPLE, "no_active", wait=M.note_wait_date(len(d), c.rec + timedelta(days=len(d))) if cov == "part" else None, num_decimals=1)


def m13(c, d):
    s = set(d)
    in_d = [u for u in c.users.values() if c.first_use.get(u["id"]) in s]
    cohort = [u for u in in_d if c.w1_ok(u["id"])]
    pending = len(in_d) - len(cohort)
    wait = None
    if not cohort:
        if len(d) < 14:
            wait = M.note_wait_range(14)
        elif pending:
            wait = M.note_wait_date(14, d[0] + timedelta(days=14))
        elif (c.d.yesterday - c.rec).days < 13:
            wait = M.note_wait_date(14, c.rec + timedelta(days=14))
    return _rate(sum(1 for u in cohort if c.retained_w1(u["id"])), len(cohort), M.PEOPLE, "no_matured14", wait=wait)


def m14(c, d):
    pool = [u for u in c.regs(d) if c.is_rec(u["d"]) and c.w1_ok(u["id"])]
    yes = [u for u in pool if c.aha(u)]
    no = [u for u in pool if not c.aha(u)]
    r = lambda lst: M.pct(sum(1 for u in lst if c.retained_w1(u["id"])), len(lst)) if lst else None  # noqa: E731
    wait = None if pool else (M.note_wait_range(14) if len(d) < 14 else None)
    return {"kind": "pair", "v": r(yes), "v2": r(no), "n": len(yes), "n2": len(no), "unit": M.PEOPLE, "na": "no_matured14", "wait": wait}


def m15(c, d):
    prev = M.days_between(d[0] - timedelta(days=len(d)), d[0] - timedelta(days=1))
    cur = c.active_set(d)
    before = c.active_set(prev)
    p = {"new": 0, "continuing": 0, "returning": 0}
    s = set(d)
    for uid in cur:
        if c.first_use.get(uid) in s:
            p["new"] += 1
        elif uid in before:
            p["continuing"] += 1
        else:
            p["returning"] += 1
    need_prev = c.cover(prev) != "full"
    return _cnt(None if need_prev else len(cur), parts=p, unit=M.PEOPLE,
                wait={"k": "need_prev"} if (need_prev and c.cover(d) != "none") else None)


def m16(c, d):
    end = d[-1]
    l30 = M.last_days(end, 30)
    cov = c.cover(l30)
    if cov != "full":
        return _cnt(None, wait=None if cov == "none" else M.note_wait_date(30, c.rec + timedelta(days=30)))
    # 用过（按筛选的语言对 / 平台：生成，或记录开始后的加载）、但近 30 天这个人什么都没用（与原型 M16 一致）
    ever = {j["uid"] for j in c.jobs if j["d"] <= end} | {x["uid"] for x in c.loads if x["uid"] and c.is_rec(x["d"]) and x["d"] <= end}
    s30 = set(l30)
    return _cnt(sum(1 for uid in ever if not (c.person_days.get(uid, set()) & s30)))


def m17(c, d):
    j = c.within(c.jobs, d)
    return _cnt(len(j), extra={"done": sum(1 for x in j if x["status"] in ("completed", "partial"))})


LOAD_KINDS = ("own", "shared", "public")


def m18(c, d):
    rows = [x for x in c.within(c.loads, d) if c.is_rec(x["d"])]
    p = {k: sum(1 for x in rows if x["kind"] == k) for k in LOAD_KINDS}
    return _cnt(sum(p.values()), parts=p)


def m19(c, d):
    w = [x for x in c.within(c.watch, d) if c.is_rec(x["d"])]
    viewers = len({x["uid"] for x in w if x["uid"] and x["s"]})
    return _cnt(sum(x["s"] for x in w), n=viewers, unit=M.PEOPLE, extra={"viewers": viewers})


def m20(c, d):
    j = c.within(c.jobs, d)
    users: dict[str, set] = defaultdict(set)
    for x in j:
        users[x["pair"]].add(x["uid"])
    return _cnt(len(j), parts=_parts(j, lambda x: x["pair"]), users={k: len(v) for k, v in users.items()})


def m21(c, d):
    r = c.regs(d)
    by = {"country": _parts(r, lambda u: u["country"]), "ui": _parts(r, lambda u: u["ui"]), "browser": _parts(r, lambda u: u["browser"])}
    return _cnt(len(r), parts=by["country"], partsBy=by)


def ch(c, d):
    r = c.regs(d)
    return _cnt(len(r), parts=_parts(r, lambda u: u["channel"]))


def m22(c, d):
    j = c.within(c.jobs, d)
    failed = [x for x in j if x["status"] == "failed"]
    return _rate(len(failed), len(j), M.TIMES, "no_gen", n=len(j), parts=_parts(failed, lambda x: x["reason"]))


def _version_ids(c: Ctx, d: list[date]) -> tuple[list[str], int]:
    j = c.within(c.jobs, d)
    return list(dict.fromkeys(x["vid"] for x in j)), len(j)


def m23(c, d):
    vids, n = _version_ids(c, d)
    s = list(c.d.sentence_stats(vids).values())
    return _rate(sum(x.get("untranslated", 0) for x in s), sum(x.get("total", 0) for x in s), M.TIMES, "no_gen", n=n)


def m24(c, d):
    vids, n = _version_ids(c, d)
    s = list(c.d.sentence_stats(vids).values())
    return _rate(sum(x.get("edits", 0) for x in s), sum(x.get("sentences", 0) for x in s), M.TIMES, "no_gen", n=n)


def m25(c, d):
    vals = [x["wait_s"] for x in c.within(c.jobs, d) if c.is_rec(x["d"]) and x["wait_s"] is not None]
    return {"kind": "median", "v": M.median(vals), "vals": vals, "n": len(vals), "p90": M.p90(vals) if len(vals) >= 10 else None, "unit": M.TIMES, "na": "no_record_period"}


def m26(c, d):
    s = set(d)
    vs = [v for v in c.versions if v["d"] in s and not v["public"] and v["uid"] in c.users]
    loads = sum(1 for x in c.within(c.loads, d) if c.is_rec(x["d"]) and x["kind"] == "shared")
    return _rate(sum(1 for v in vs if v["shared"]), len(vs), M.TIMES, "no_subs", extra={"loads": loads})


def m27(c, d):
    within = c.within(c.calls, d)
    calls = [x for x in within if x["counted"]]
    maybe = cost.maybe_blank()
    for x in within:
        if x["maybe"]:
            cost.add_maybe(maybe, x["usd"], x["used"])
    return _cnt(sum(x["usd"] or 0 for x in calls), parts=_parts([x for x in calls if x["usd"] is not None and not x["self_hosted"]], lambda x: x["provider"], lambda x: x["usd"]),
                extra={"no_price": any(x["usd"] is None for x in calls), "maybe": maybe})


def model_cost(c: Ctx, d: list[date]) -> list[dict]:
    """M28：按翻译模型的每小时字幕成本，从低到高、没有价格的放最后（Q19）。费用 = 这些任务的调用费用；时长 = 这些任务所属字幕已处理的视频时长。"""
    j = c.within(c.jobs, d)
    by_job = c.d.calls_by_job()
    rows: dict[str, dict] = {}
    for x in j:
        m = rows.setdefault(x["model"], {"model": x["model"], "cost": 0.0, "priced": False, "unpriced": False, "vids": set(), "n": 0})
        m["n"] += 1
        m["vids"].add(x["vid"])
        for call in by_job.get(x["id"], []):
            if not call["counted"]:
                continue
            if call["usd"] is None:
                m["unpriced"] = True
            else:
                m["cost"] += call["usd"]
                m["priced"] = True
    done = c.d.processed_ms([v for m in rows.values() for v in m["vids"]])
    out = []
    for m in rows.values():
        sec = sum(done[v] for v in m.pop("vids")) / 1000
        m["sec"] = sec
        m["per_hour"] = m["cost"] / (sec / 3600) if (m["priced"] and sec) else None
        out.append(m)
    return sorted(out, key=lambda m: (m["per_hour"] is None, m["per_hour"] or 0))


def m28(c, d):
    rows = model_cost(c, d)
    priced = [m for m in rows if m["priced"]]
    hours = sum(m["sec"] for m in priced) / 3600
    return {"kind": "median", "v": (sum(m["cost"] for m in priced) / hours) if hours else None, "n": sum(m["n"] for m in rows), "unit": M.TIMES, "na": "no_record_period"}


def m29(c, d):
    calls = c.within(c.calls, d)
    failed = [x for x in calls if x["failed"]]
    return _rate(len(failed), len(calls), M.TIMES, "no_calls", parts=_parts(failed, lambda x: x["reason"]))


def _videos_upto(c: Ctx, end: date) -> dict[str, dict]:
    pv: dict[str, dict] = {}
    for v in c.versions:
        if v["d"] > end:
            continue
        x = pv.setdefault(v["video"], {"complete": False, "first": v["d"], "n": 0})
        x["n"] += 1
        x["complete"] = x["complete"] or v["status"] == "complete"
        x["first"] = min(x["first"], v["d"])
    return pv


def m31(c, d):
    vids = list(_videos_upto(c, d[-1]).values())
    done = sum(1 for v in vids if v["complete"])
    s = set(d)
    return _cnt(len(vids), partsBy={"done": {"complete": done, "partial": len(vids) - done}}, extra={"complete": done, "fresh": sum(1 for v in vids if v["first"] in s)})


def m32(c, d):
    vids = list(_videos_upto(c, d[-1]).values())
    n = len(vids)
    p = {"1": 0, "2": 0, "3": 0, "4": 0}
    for v in vids:
        p[str(min(4, v["n"]))] += 1
    return {"kind": "median", "v": (sum(v["n"] for v in vids) / n) if n else None, "n": n, "unit": M.TIMES, "na": "no_videos", "parts": p}


@dataclass(frozen=True)
class Def:
    res: Callable[[Ctx, list[date]], dict]
    kind: str
    rec: bool = False
    point: bool = False  # 截至最后一天的值（不是这段时间的合计）
    no_country: bool = False
    gran: tuple[str, ...] = ("day", "week", "month")
    bucket: Callable | None = None
    compose: tuple[str, ...] = ()
    groups: tuple[str, ...] = ()
    filters: tuple[str, ...] = ()
    cat: str | None = None
    order: tuple[str, ...] | None = None
    tabs: tuple[str, ...] = ()
    reasons: bool = False
    up_good: bool = True
    no_delta: bool = False
    ignores: tuple[str, ...] = ()


DEFS: dict[str, Def] = {
    "M1": Def(m1, "count", rec=True, compose=("channel", "country", "version"), filters=("country",), ignores=("pair", "platform")),
    "M2": Def(m2, "count", rec=True, compose=("country", "browser", "version"), filters=("country",), ignores=("pair", "platform")),
    "M3": Def(m3, "count", compose=("channel", "country", "ui", "entry"), filters=("country",), ignores=("pair", "platform")),
    "M4": Def(m4, "rate", rec=True, groups=("country",), filters=("country",), ignores=("pair", "platform")),
    "M5": Def(m5, "rate", rec=True, groups=("country", "version"), filters=("country",), ignores=("pair", "platform")),
    "M6": Def(m6, "rate", groups=("channel", "country", "ui"), filters=("country",), ignores=("pair", "platform")),
    "M7": Def(m7, "rate", rec=True, groups=("channel", "country", "ui"), filters=("country",), ignores=("pair", "platform")),
    "M8": Def(m8, "dist", cat="stage", order=STAGES, filters=("country", "channel"), ignores=("pair", "platform")),
    "M9": Def(m9, "time", groups=("channel", "country"), filters=("country",), ignores=("pair", "platform")),
    "M10": Def(m10, "count", rec=True, bucket=m10_bucket, compose=("newold", "country"), filters=("country", "pair", "platform")),
    "M11": Def(m11, "count", rec=True, point=True, gran=("day", "week"), compose=("country", "newold"), filters=("country", "platform"), ignores=("pair",)),
    "M12": Def(m12, "rate", rec=True, gran=("week", "month"), groups=("country",), filters=("country",)),
    "M13": Def(m13, "retention", rec=True, gran=("week", "month"), groups=("channel", "country", "upair"), filters=("country", "channel"), ignores=("pair", "platform")),
    "M14": Def(m14, "retention", rec=True, filters=("country", "channel"), ignores=("pair", "platform")),
    "M15": Def(m15, "dist", rec=True, cat="comp", order=("new", "continuing", "returning"), filters=("country", "pair", "platform")),
    "M16": Def(m16, "count", rec=True, point=True, compose=("country",), filters=("country", "pair", "platform")),
    "M17": Def(m17, "count", compose=("pair", "platform", "source", "model", "country"), filters=("country", "pair", "platform")),
    "M18": Def(m18, "dist", rec=True, cat="kind", order=LOAD_KINDS, filters=("pair",)),
    "M19": Def(m19, "count", rec=True, compose=("country", "platform"), filters=("country", "platform"), ignores=("pair",)),
    "M20": Def(m20, "dist", cat="pair", filters=("country", "platform", "source", "model")),
    "M21": Def(m21, "dist", cat="country", tabs=("country", "ui", "browser"), filters=("channel", "entry"), ignores=("pair", "platform")),
    "CH": Def(ch, "dist", cat="channel", filters=("country", "entry"), ignores=("pair", "platform")),
    "M22": Def(m22, "rate", reasons=True, up_good=False, groups=("model", "platform", "source", "pair"), filters=("country", "pair", "platform")),
    "M23": Def(m23, "rate", up_good=False, groups=("model", "pair", "source"), filters=("country", "pair", "platform")),
    "M24": Def(m24, "rate", up_good=False, groups=("model", "pair", "source"), filters=("country", "pair", "platform")),
    "M25": Def(m25, "time", rec=True, groups=("source", "model", "platform"), filters=("country", "pair", "platform")),
    "M26": Def(m26, "rate", no_delta=True, groups=("pair",), filters=("pair", "platform")),
    "M27": Def(m27, "count", up_good=False, compose=("provider", "model", "pair", "country"), filters=("country", "pair", "platform")),
    "M28": Def(m28, "time", filters=("pair", "source")),
    "M29": Def(m29, "rate", reasons=True, up_good=False, groups=("provider", "model"), filters=("country", "pair")),
    "M31": Def(m31, "count", point=True, no_country=True, compose=("platform", "done"), filters=("platform", "pair", "source"), ignores=("country",)),
    "M32": Def(m32, "dist", point=True, no_country=True, cat="versions", order=("1", "2", "3", "4"), filters=("platform", "pair"), ignores=("country",)),
}


def cell_of(id_: str, c: Ctx, cur: list[date], prev: list[date] | None, r: dict | None = None) -> dict:
    """与原型 cellOf 同一规则。"""
    df = DEFS[id_]
    r = r if r is not None else df.res(c, cur)
    rp = df.res(c, prev) if prev else None
    cov_c = c.cover(cur)
    cov_p = c.cover(prev) if prev else "none"
    raw = {k: r.get(k) for k in ("num", "den", "n", "v2", "n2", "p90", "extra", "unit") if r.get(k) is not None}
    if df.rec and cov_c == "none":
        return M.cell("none", notes=[M.note_rec(c.rec)], r=raw)
    if r.get("wait"):
        return M.cell("wait", notes=[r["wait"]], r=raw)
    part = [M.note_rec(c.rec)] if (df.rec and cov_c == "part" and not df.point) else []
    small_n = c.small_n
    if r["kind"] == "count":
        if r.get("v") is None or r.get("na_if_empty"):
            return M.cell("na", notes=[M.note_na(r["na"])] if r.get("na") else [], r=raw)
        v = r["v"]
        n = r.get("n")
        small = n is not None and v and n < small_n
        comparable = (not df.rec) or (cov_c == "full" and cov_p == "full") or df.point
        pv = rp.get("v") if (rp and comparable) else None
        d = None if (small or df.no_delta) else M.delta(v, pv)
        return M.cell("zero" if v == 0 else "small" if small else "ok", v, part + ([M.note_small(n, r["unit"])] if small else []), d, has_delta=not (small or df.no_delta), r=raw)
    if r["kind"] == "rate":
        if not r["den"]:
            return M.cell("na", notes=[M.note_na(r["na"])], r=raw)
        v = M.pct(r["num"], r["den"])
        n = r["n"] if r.get("n") is not None else r["den"]
        if n < small_n:
            return M.cell("small", v, [M.note_small(n, r["unit"])], r=raw)
        pn = (rp["n"] if rp.get("n") is not None else rp["den"]) if rp else 0
        pv = M.pct(rp["num"], rp["den"]) if (rp and rp["den"] and pn >= small_n and (not df.rec or cov_p == "full")) else None
        return M.cell("ok", v, part, None if df.no_delta else M.delta(v, pv), has_delta=not df.no_delta, r=raw)
    # median / pair
    if r.get("v") is None:
        return M.cell("na", notes=[M.note_na(r["na"])], r=raw)
    if r["n"] < small_n:
        return M.cell("small", r["v"], [M.note_small(r["n"], r["unit"])], r=raw)
    return M.cell("ok", r["v"], part, r=raw)


# ======================================================================
# 看板首页（与原型 PROTO-002-v4 的 compute 对应）
# ======================================================================


def _series_point(c: Ctx, df: Def, bucket_days: list[date], gran: str, id_: str) -> dict:
    if id_ == "M11" and gran == "week":
        r = m11_week(c, bucket_days)
    elif df.bucket:
        r = df.bucket(c, bucket_days)
    else:
        r = df.res(c, bucket_days)
    rec_ok = (not df.rec) or any(c.is_rec(x) for x in bucket_days)
    v = None
    if rec_ok and not r.get("wait"):
        v = (M.pct(r["num"], r["den"]) if r["den"] else None) if r["kind"] == "rate" else r.get("v")
    n = (r["n"] if r.get("n") is not None else r.get("den")) if r["kind"] == "rate" else r.get("n")
    return {"v": v, "num": r.get("num"), "den": r.get("den"), "n": n, "small": bool(v is not None and n is not None and n < c.small_n), "wait": r.get("wait"),
            "p90": r.get("p90"), "extra": r.get("extra")}


def series(id_: str, c: Ctx, a: date, b: date, gran: str) -> list[dict]:
    df = DEFS[id_]
    out = []
    for bk in M.buckets(a, b, gran):
        out.append({"label": bk.label.isoformat(), "first": bk.days[0].isoformat(), "last": bk.days[-1].isoformat(), "incomplete": bk.incomplete, **_series_point(c, df, bk.days, gran, id_)})
    return out


def dashboard(data: Data, n: int, f: dict) -> dict:
    y = data.yesterday
    cur = M.last_days(y, n)
    prev = M.last_days(cur[0] - timedelta(days=1), n)
    c = Ctx(data, f)
    last30 = M.last_days(y, 30)
    tiles = {k: cell_of(k, c, cur, prev) for k in DEFS if k not in ("M12", "M16", "M14")}
    tiles["M12"] = {**cell_of("M12", c, last30, None), "has_delta": False, "delta": None}
    tiles["M16"] = {**cell_of("M16", c, last30, None), "has_delta": False, "delta": None}
    for k in ("M19", "M31"):
        tiles[k]["has_delta"] = False
        tiles[k]["delta"] = None
    def roll(d0: date, w: int):
        ds = M.last_days(d0, w)
        return len(c.active_set(ds)) if all(c.is_rec(x) for x in ds) else None
    def north(d0: date):
        ds = M.last_days(d0, 7)
        return c.viewers(ds) if all(c.is_rec(x) for x in ds) else None
    dau = lambda d0: len(c.active_set([d0])) if c.is_rec(d0) else None  # noqa: E731
    series_ = {
        "dau": [[dau(x) for x in cur], [dau(x) for x in prev]],
        "wau": [[roll(x, 7) for x in cur], [roll(x, 7) for x in prev]],
        "mau": [[roll(x, 30) for x in cur], [roll(x, 30) for x in prev]],
        "north": [[north(x) for x in cur], [north(x) for x in prev]],
    }
    regs = c.regs(cur)
    fdays = [x for x in cur if c.is_rec(x) and (y - x).days >= 13]
    funnel = None
    if fdays:
        cohort = c.regs(fdays)
        aha = [u for u in cohort if c.aha(u)]
        funnel = [["download", len(c.within(c.downloads, fdays))], ["install", sum(1 for x in c.within(c.installs, fdays) if x["kind"] == "install")],
                  ["register", len(cohort)], ["activate", sum(1 for u in cohort if c.activated7(u))], ["aha", len(aha)],
                  ["retain", sum(1 for u in aha if c.w1_ok(u["id"]) and c.retained_w1(u["id"]))]]
    cohorts = []
    for k in range(9, 1, -1):
        ds = M.last_days(y - timedelta(days=7 * k - 7), 7)
        members = [u for u in c.users.values() if c.first_use.get(u["id"]) in set(ds)]
        cells = []
        for w in range(1, 5):
            if (y - ds[-1]).days - 7 * w - 6 < 0:
                cells.append({"st": "wait"})
            elif ds[0] + timedelta(days=7 * w) < c.rec:
                cells.append({"st": "none"})
            elif not members:
                cells.append({"st": "empty"})
            else:
                kept = sum(1 for u in members if c.active_between(u["id"], c.first_use[u["id"]] + timedelta(days=7 * w), c.first_use[u["id"]] + timedelta(days=7 * w + 6)))
                cells.append({"st": "ok", "v": M.pct(kept, len(members))})
        cohorts.append({"start": ds[0].isoformat(), "size": len(members), "cells": cells})
    m14r = m14(c, cur)
    comp = m15(c, cur)
    waits = defaultdict(list)
    for j in c.within(c.jobs, cur):
        if c.is_rec(j["d"]) and j["wait_s"] is not None:
            waits[j["source"]].append(j["wait_s"])
    calls_cur = c.within(c.calls, cur)
    priced = [x for x in calls_cur if x["counted"]]
    return {
        "kind": "dashboard", "days": n, "cur": [cur[0].isoformat(), y.isoformat()], "prev": [prev[0].isoformat(), prev[-1].isoformat()],
        "dates": [x.isoformat() for x in cur], "prev_dates": [x.isoformat() for x in prev],
        "cover_cur": c.cover(cur), "cover_prev": c.cover(prev),
        "tiles": tiles, "series": series_, "funnel": funnel, "cohorts": cohorts,
        "dist": {
            "country": _parts(regs, lambda u: u["country"]), "ui": _parts(regs, lambda u: u["ui"]), "browser": _parts(regs, lambda u: u["browser"]),
            "channel": _parts(regs, lambda u: u["channel"]), "regs": len(regs),
            "pairs": {k: {"times": v, "users": m20(c, cur)["users"].get(k, 0)} for k, v in m20(c, cur)["parts"].items()},
            "stages": m8(c, cur)["parts"], "matured": sum(1 for u in regs if c.matured(u)),
            "comp": comp["parts"], "comp_need_prev": comp.get("wait") is not None or c.cover(M.days_between(cur[0] - timedelta(days=n), cur[0] - timedelta(days=1))) != "full",
            "active": len(c.active_set(cur)),
            "aha": {"yes_n": m14r["n"], "no_n": m14r["n2"], "yes": m14r["v"], "no": m14r["v2"]},
            "loads": m18(c, cur)["parts"],
            "fail_reasons": m22(c, cur)["parts"],
            "waits": {k: {"n": len(v), "median": M.median(v), "p90": M.p90(v) if len(v) >= 10 else None} for k, v in waits.items()},
            "versions": m32(c, cur)["parts"], "videos": m31(c, cur)["v"],
            "providers": m27(c, cur)["parts"], "no_price": any(x["usd"] is None for x in priced),
            "models": [{k: m[k] for k in ("model", "cost", "sec", "per_hour", "priced", "n")} for m in model_cost(c, cur)],
            "call_fail": m29(c, cur)["parts"], "calls": len(calls_cur), "gens": len(c.within(c.jobs, cur)),
        },
    }


# ======================================================================
# 详情页（第十节、第十一节）
# ======================================================================


def breakdown(data: Data, id_: str, f: dict, cur: list[date], prev: list[date], dim: str, top: int) -> list[dict]:
    """构成 / 分组对比：这个维度的每一项（只在这一项里算），从大到小，最多 top 项，其余合成“其他”。"""
    base = Ctx(data, f)
    df = DEFS[id_]
    if dim == "done":
        r = df.res(base, cur)
        rp = df.res(base, prev)
        return [{"val": k, "cell": M.cell("ok" if v else "zero", v, dlt=M.delta(v, rp["partsBy"]["done"][k]), has_delta=True)} for k, v in r["partsBy"]["done"].items()]
    values: set[str] = set()
    if dim in USER_KEYS:
        values |= {u[dim] for u in base.users.values()}
    if dim in ("country", "channel", "version"):
        values |= {x[dim] for x in base.downloads}
    if dim in ("country", "browser", "version"):
        values |= {x[dim] for x in base.installs}
    if dim in ("pair", "platform", "source", "model"):
        values |= {x[dim] for x in base.jobs} | {x.get(dim) for x in base.calls if x.get(dim)}
        if dim in ("pair", "platform", "source"):
            values |= {v[dim] for v in base.versions}
    if dim == "provider":
        values |= {x["provider"] for x in base.calls}
    if dim == "newold":
        values |= {"new", "old"}
    values.discard(None)
    rows = []
    for val in values:
        cc = Ctx(data, {**f, dim: val})
        cl = cell_of(id_, cc, cur, prev)
        rows.append({"val": val, "cell": cl})
    rows.sort(key=lambda x: (-(x["cell"]["v"] if x["cell"]["v"] is not None else -1), x["val"]))
    if len(rows) > top:
        keep = [x["val"] for x in rows[:top]]
        cc = Ctx(data, {**f, dim: "__other", "others": keep})
        rows = rows[:top] + [{"val": "__other", "cell": cell_of(id_, cc, cur, prev)}]
    return rows


def _auto_gran(n: int) -> str:
    return "day" if n <= 31 else "week" if n <= 180 else "month"


def category_rows(c: Ctx, df: Def, cur: list[date], prev: list[date], tab: str | None, a: date, b: date, top: int) -> tuple[list[dict], str]:
    """分布类的排行、比率类的原因构成：每一类的数、占比、比上一时段、小趋势线。固定顺序的不按多少排。"""
    pick = lambda r: (r.get("partsBy", {}).get(tab) if tab else r.get("parts")) or {}  # noqa: E731
    now = pick(df.res(c, cur))
    before = pick(df.res(c, prev))
    g = _auto_gran(len(cur))
    bks = M.buckets(a, b, g)
    per = [None if (df.rec and c.cover(bk.days) == "none") else pick(df.res(c, bk.days)) for bk in bks]
    keys = list(df.order) if df.order and not tab else [k for k, v in sorted(now.items(), key=lambda kv: -kv[1]) if v > 0]
    comparable = (not df.rec) or c.cover(prev) == "full"
    rows = [{"val": k, "v": now.get(k, 0), "delta": M.delta(now.get(k, 0), before.get(k, 0)) if comparable else None, "spark": [None if p is None else p.get(k, 0) for p in per]} for k in keys]
    if not (df.order and not tab) and len(rows) > top:
        rest = rows[top:]
        rows = rows[:top] + [{"val": "__other", "v": sum(x["v"] for x in rest), "delta": None, "spark": None}]
    return rows, g


def detail(data: Data, id_: str, p: dict) -> dict:
    """详情页：p = {from, to, gran, 筛选…, dim, val, tab}（已校验）。"""
    s = data.settings
    df = DEFS[id_]
    a, b = p["from"], p["to"]
    cur = M.days_between(a, b)
    prev = M.days_between(a - timedelta(days=len(cur)), a - timedelta(days=1))
    f = {k: p[k] for k in FILTER_KEYS if p.get(k)}
    top = s.dashboard_top_n
    others = None
    if p.get("dim") and p.get("val") == "__other":
        others = [x["val"] for x in breakdown(data, id_, f, cur, prev, p["dim"], top) if x["val"] != "__other"][:top]
    sel = {**f}
    if p.get("dim"):
        sel[p["dim"]] = p["val"]
        if others is not None:
            sel["others"] = others
    c = Ctx(data, sel)
    main = cell_of(id_, c, cur, prev)
    r = df.res(c, cur)
    out: dict[str, Any] = {"kind": "detail", "id": id_, "type": df.kind, "from": a.isoformat(), "to": b.isoformat(), "gran": p["gran"], "summary": main,
                           "prev": [prev[0].isoformat(), prev[-1].isoformat()], "cover_cur": c.cover(cur), "cover_prev": c.cover(prev)}
    if id_ == "M10":
        extra = {}
        for key, n in (("wau", 7), ("mau", 30)):
            ds = M.last_days(b, n)
            cov = c.cover(ds)
            extra[key] = {"st": "none"} if cov == "none" else {"st": "wait", "notes": [M.note_wait_date(n, c.rec + timedelta(days=n))]} if cov != "full" else {"st": "ok" if len(c.active_set(ds)) else "zero", "v": len(c.active_set(ds))}
        out["m10"] = extra
    if df.kind in ("count", "rate", "time") or id_ in ("M13", "M32"):
        out["trend"] = series(id_, c, a, b, p["gran"])
        out["trend_prev"] = series(id_, c, prev[0], prev[-1], p["gran"])
    if df.compose:
        tab = p.get("tab") or df.compose[0]
        if tab == "done":
            out["compose"] = breakdown(data, id_, f, cur, prev, "done", top)
        else:
            # 从有到 0 的照列，看得出“没了”
            rows = [x for x in breakdown(data, id_, f, cur, prev, tab, top) if not (x["cell"]["v"] == 0 and (x["cell"]["delta"] is None or x["cell"]["delta"]["dir"] == "flat"))]
            g = _auto_gran(len(cur))
            for x in rows:
                if x["val"] != "__other":
                    cc = Ctx(data, {**f, tab: x["val"]})
                    x["spark"] = [pt["v"] for pt in series(id_, cc, a, b, g)]
            out["compose"] = rows
        out["compose_tab"] = tab
        out["spark_gran"] = _auto_gran(len(cur))
    if df.groups:
        tab = p.get("tab") if p.get("tab") in df.groups else df.groups[0]
        out["groups"] = [x for x in breakdown(data, id_, f, cur, prev, tab, top) if not (x["cell"]["st"] == "na" and not ((x["cell"].get("r") or {}).get("den") or (x["cell"].get("r") or {}).get("n")))]
        out["groups_tab"] = tab
    if df.reasons:
        rows, g = category_rows(c, df, cur, prev, None, a, b, top)
        out["reasons"] = rows
        out["spark_gran"] = g
    if df.kind == "dist":
        tab = (p.get("tab") if p.get("tab") in df.tabs else df.tabs[0]) if df.tabs else None
        if df.rec and c.cover(cur) == "none":
            out["rank"] = None
        elif r.get("wait"):
            out["rank"] = None
            out["rank_wait"] = r["wait"]
        else:
            rows, g = category_rows(c, df, cur, prev, tab, a, b, top)
            if id_ == "M20":
                for x in rows:
                    x["users"] = r["users"].get(x["val"], 0)
            out["rank"] = rows
            out["spark_gran"] = g
        out["rank_tab"] = tab
        if id_ == "M20":
            out["matrix"] = r["parts"]
    if df.kind == "time" and id_ != "M28":
        edges = s.dashboard_m9_bins_h if id_ == "M9" else s.dashboard_m25_bins_s
        out["bins"] = {"edges": list(edges), "counts": M.bin_counts(r.get("vals") or [], edges), "n": len(r.get("vals") or [])} if not (df.rec and c.cover(cur) == "none") else None
    if id_ == "M28":
        out["models"] = [{k: m[k] for k in ("model", "cost", "sec", "per_hour", "priced", "n")} for m in model_cost(c, cur)]
    if id_ == "M13":
        out["cohort"] = cohort_table(c, a, b)
    if id_ == "M14":
        out["aha_weekly"] = aha_weekly(c, a, b)
    if id_ == "M26":
        out["loads"] = [{"label": bk.label.isoformat(), "first": bk.days[0].isoformat(), "last": bk.days[-1].isoformat(), "incomplete": bk.incomplete,
                         "v": None if c.cover(bk.days) == "none" else m26(c, bk.days)["extra"]["loads"]} for bk in M.buckets(a, b, p["gran"])]
    return out


def check_detail(settings: Settings, id_: str, a: date | None, b: date | None, gran: str | None, filters: dict, dim: str | None, val: str | None, tab: str | None) -> dict:
    from vco.errors import AppError

    df = DEFS.get(id_)
    if df is None:
        raise AppError("request.invalid", details={"field": "metric"})
    y = today(settings) - timedelta(days=1)
    if a is None and b is None:
        a, b = y - timedelta(days=29), y
    if a is None or b is None:
        raise AppError("request.invalid", details={"field": "from" if a is None else "to"})
    if b > y:
        raise AppError("request.invalid", details={"field": "to"})
    if a > b:
        raise AppError("request.invalid", details={"field": "from"})
    if (b - a).days + 1 > settings.dashboard_max_span_days:
        raise AppError("request.invalid", details={"field": "span"})
    if gran is None:
        gran = "week" if (df.kind in ("rate", "time") and (b - a).days + 1 > 14 and "week" in df.gran) else df.gran[0]
    if gran not in df.gran:
        raise AppError("request.invalid", details={"field": "gran"})
    for k, v in filters.items():
        if v and not value_ok(k, v):
            raise AppError("request.invalid", details={"field": k})
        # 拒绝手写地址里的条件：免得数悄悄变了却看不出来（第二轮复核低-1）
        if v and k not in df.filters and k not in DASH_KEYS:
            raise AppError("request.invalid", details={"field": k})
    # ignores 的条件不进保存键；其余从看板带来的条件照常使用，与看板格子两边的数一定相同（第 10.3 节）
    filters = {k: v for k, v in filters.items() if k not in df.ignores}
    picks = df.compose or df.groups
    if dim is not None and (dim not in picks or dim == "done" or not val):
        raise AppError("request.invalid", details={"field": "dim"})
    if dim is not None and not value_ok(dim, val, pick=True):
        raise AppError("request.invalid", details={"field": "val"})
    tabs = df.tabs or picks
    if tab is not None and tab not in tabs:
        raise AppError("request.invalid", details={"field": "tab"})
    return {"from": a, "to": b, "gran": gran, **{k: v for k, v in filters.items() if v}, "dim": dim, "val": val if dim else None, "tab": tab}


def cohort_table(c: Ctx, a: date, b: date) -> list[dict]:
    """M13 留存表：所选时间里每一周第一次使用的人，第 1–8 周还活跃的比例（最多 52 周）。"""
    y = c.d.yesterday
    rows = []
    for w in M.buckets(a, b, "week")[-52:]:
        s = set(w.days)
        members = [u for u in c.users.values() if c.first_use.get(u["id"]) in s]
        cells = []
        for k in range(1, 9):
            if (y - w.days[-1]).days - 7 * k - 6 < 0:
                cells.append({"st": "wait"})
            elif w.days[0] + timedelta(days=7 * k) < c.rec:
                cells.append({"st": "none"})
            elif not members:
                cells.append({"st": "empty"})
            else:
                kept = sum(1 for u in members if c.active_between(u["id"], c.first_use[u["id"]] + timedelta(days=7 * k), c.first_use[u["id"]] + timedelta(days=7 * k + 6)))
                cells.append({"st": "ok", "v": M.pct(kept, len(members))})
        rows.append({"start": w.days[0].isoformat(), "size": len(members), "incomplete": w.incomplete, "cells": cells})
    return rows


def aha_weekly(c: Ctx, a: date, b: date) -> list[dict]:
    """M14：按注册周，达到 / 没达到 Aha 的人各自的次周留存。"""
    out = []
    for w in M.buckets(a, b, "week"):
        regs = [u for u in c.regs(w.days) if c.is_rec(u["d"])]
        pool = [u for u in regs if c.w1_ok(u["id"])]
        yes = [u for u in pool if c.aha(u)]
        no = [u for u in pool if not c.aha(u)]
        rate = lambda lst: M.pct(sum(1 for u in lst if c.retained_w1(u["id"])), len(lst)) if lst else None  # noqa: E731
        out.append({"label": w.days[0].isoformat(), "last": w.days[-1].isoformat(), "incomplete": w.incomplete, "yes": rate(yes), "no": rate(no),
                    "n_yes": len(yes), "n_no": len(no), "waiting": bool(not pool and regs)})
    return out


# ======================================================================
# 共同部分：处理程序状态（此刻，不存）、筛选可选项、当天结果保存（Q12）
# ======================================================================


def worker_status(db: Session, settings: Settings) -> dict:
    """看板 M30、/health、运行状态页与告警共用这一个判断（说明书 api.md 5.7）。报到时间都按数据库时间比（C6 审查中-1）。"""
    rows = db.execute(select(WorkerHeartbeat.worker_id, WorkerHeartbeat.host, WorkerHeartbeat.started_at, WorkerHeartbeat.seen_at)).all()
    base = {"every_s": settings.worker_heartbeat_s, "dead_s": settings.worker_dead_s}
    if not rows:
        return {"state": "none", "ago_s": None, "workers": [], **base}
    now = db_now(db)
    workers = []
    for wid, host, started, seen in rows:
        ago = max(0.0, (now - seen).total_seconds())
        state = "ok" if ago <= settings.worker_dead_s else "bad"
        if state == "bad" and any(w2 != wid and h == host and st > seen for w2, h, st, _s in rows):
            state = "replaced"
        workers.append({"id": wid, "host": host, "ago_s": ago, "state": state})
    workers.sort(key=lambda w: w["id"])
    bad = [w["ago_s"] for w in workers if w["state"] == "bad"]
    if bad:
        return {"state": "bad", "ago_s": max(bad), "workers": workers, **base}
    return {"state": "ok", "ago_s": min(w["ago_s"] for w in workers), "workers": workers, **base}


def options(data: Data) -> dict:
    users = data.users.values()
    return {
        "country": sorted({u["country"] for u in users} | {x["country"] for x in data.downloads} | {x["country"] for x in data.installs}),
        "pair": sorted({j["pair"] for j in data.jobs} | {v["pair"] for v in data.versions}),
        "platform": sorted({j["platform"] for j in data.jobs} | {v["platform"] for v in data.versions} | {"youtube", "x"}),
        "source": ["human", "xauto", "asr"],
        "model": sorted({j["model"] for j in data.jobs if j["model"] != "—"}),
        "channel": sorted({u["channel"] for u in users if u["channel"] != "—"}),
        "entry": sorted({u["entry"] for u in users if u["entry"] != "—"}),
    }


def meta(data: Data) -> dict:
    s = data.settings
    return {"rec_start": data.rec.isoformat(), "rec_days": max(0, (data.yesterday - data.rec).days + 1), "yesterday": data.yesterday.isoformat(),
            "small_n": s.dashboard_small_n, "top_n": s.dashboard_top_n, "ranges": list(s.dashboard_ranges), "presets": list(s.dashboard_detail_presets),
            "max_span": s.dashboard_max_span_days, "timezone": s.stats_timezone, "build_at": s.dashboard_build_at, "usd_to_cny": prices.table(data.db).rates.get("CNY", 0.0),
            "defs": defs_info()}


def defs_info() -> dict:
    return {k: {"kind": d.kind, "up_good": d.up_good, "filters": list(d.filters), "compose": list(d.compose), "groups": list(d.groups), "gran": list(d.gran),
                "tabs": list(d.tabs), "cat": d.cat, "fixed_order": bool(d.order), "ignores": list(d.ignores)} for k, d in DEFS.items()}


# ======================================================================
# 保存与每天定时计算（第十二节，替代 Q12“当天第一次打开时算”）
# ======================================================================

# 算法版本：这些程序文件与看板配置一变就是新版本，旧版本算的结果不再使用
_ALGO_FILES = ("app/dashboard.py", "domain/metrics.py", "domain/pricing.py", "domain/coverage.py", "domain/sources.py", "app/prices.py", "app/library.py", "app/usage.py")
_ROOT = Path(__file__).resolve().parent.parent


@lru_cache(maxsize=1)
def _code_hash() -> bytes:
    """程序文件运行中不变（升级要重启），读一次。"""
    h = hashlib.sha256()
    for f in _ALGO_FILES:
        h.update((_ROOT / f).read_bytes())
    return h.digest()


def version(settings: Settings) -> str:
    h = hashlib.sha256(_code_hash())
    conf = {k: getattr(settings, k) for k in sorted(type(settings).model_fields) if k.startswith("dashboard_") or k == "stats_timezone"}
    h.update(json.dumps(conf, sort_keys=True, default=str).encode())
    return h.hexdigest()


def _pkey(params: dict) -> str:
    return hashlib.sha256(json.dumps(params, sort_keys=True, default=str).encode()).hexdigest()


def home_key(days: int, f: dict) -> dict:
    """网页接口与每天定时多算的常用画面共用这个键，两边一定对得上（C6 Q10）。"""
    return {"page": "dashboard", "days": days} if not any(f.get(k) for k in DASH_KEYS) else {"page": "dashboard", "days": days, **{k: f.get(k) for k in DASH_KEYS}}


def detail_key(settings: Settings, id_: str, params: dict) -> tuple[dict, bool]:
    """返回 (键, 是否默认画面)；params 是 check_detail 的结果。网页接口与每天定时多算的常用画面共用这个键（C6 Q10）。"""
    if params == check_detail(settings, id_, None, None, None, {}, None, None, None):
        return {"page": "metric", "id": id_, "view": "default"}, True
    return {"page": "metric", "id": id_, **{k: (v.isoformat() if isinstance(v, date) else v) for k, v in params.items()}}, False


def common_views(data: Data) -> list[tuple[dict, Callable[[Data], dict]]]:
    s = data.settings
    rank = {"country": Counter(u["country"] for u in data.users.values()), "pair": Counter(j["pair"] for j in data.jobs), "platform": Counter(j["platform"] for j in data.jobs)}
    out: list[tuple[dict, Callable[[Data], dict]]] = []
    for k in DASH_KEYS:
        for val, _ in sorted(rank[k].items(), key=lambda x: (-x[1], x[0]))[: s.dashboard_prebuild_top_n]:
            if not value_ok(k, val):
                continue  # 网页接口不接受的值（如没有平台）不会有人打开
            f = {k: val}
            for n in s.dashboard_ranges:
                out.append((home_key(n, f), (lambda n, f: lambda d: dashboard(d, n, f))(n, f)))
    for id_ in DEFS:
        for n in s.dashboard_detail_presets:
            params = check_detail(s, id_, data.yesterday - timedelta(days=n - 1), data.yesterday, None, {}, None, None, None)
            key, default = detail_key(s, id_, params)
            if not default:
                out.append((key, (lambda i, pr: lambda d: detail(d, i, pr))(id_, params)))
    return out


def scheduled_views(settings: Settings) -> list[tuple[dict, Callable[[Data], dict]]]:
    out: list[tuple[dict, Callable[[Data], dict]]] = [({"page": "dashboard", "days": n}, (lambda n: lambda data: dashboard(data, n, {}))(n)) for n in settings.dashboard_ranges]
    for id_ in DEFS:
        out.append(({"page": "metric", "id": id_, "view": "default"}, (lambda i: lambda data: detail(data, i, check_detail(settings, i, None, None, None, {}, None, None, None)))(id_)))
    return out


def _payload(data: Data, build: Callable[[Data], dict]) -> dict:
    return json.loads(json.dumps({**build(data), "meta": meta(data), "options": options(data)}, default=_json))


def cached(db: Session, settings: Settings, params: dict, build: Callable[[Data], dict], *, scheduled: bool = False) -> dict:
    v = version(settings)
    pk = _pkey(params)
    y = today(settings) - timedelta(days=1)
    q = select(DashboardCache).where(DashboardCache.pkey == pk, DashboardCache.version == v)
    q = q.order_by(DashboardCache.asof.desc()).limit(1) if scheduled else q.where(DashboardCache.asof == y)
    row = db.scalars(q).first()
    if row is not None:
        return row.payload
    data = load(db, settings)
    payload = _payload(data, build)
    _save(db, v, pk, data.yesterday, scheduled, payload, replace=False)
    db.commit()
    return payload


def _save(db: Session, v: str, pk: str, asof: date, scheduled: bool, payload: dict, *, replace: bool) -> None:
    key = _pkey({"v": v, "pk": pk, "asof": asof.isoformat()})
    stmt = insert(DashboardCache).values(key=key, pkey=pk, version=v, asof=asof, scheduled=scheduled, payload=payload)
    stmt = stmt.on_conflict_do_update(index_elements=["key"], set_={"payload": payload, "scheduled": scheduled, "created_at": utcnow()}) if replace else stmt.on_conflict_do_nothing(index_elements=["key"])
    db.execute(stmt)


class BuildStopped(Exception):
    """处理程序要停止：本次定时计算放弃，不留半截结果。"""


def build_due(db: Session, settings: Settings, now: datetime | None = None) -> bool:
    st = db.get(DashboardSettings, 1)
    if st is None:
        return False
    if st.built_version != version(settings):
        return True
    local = (now or utcnow()).astimezone(ZoneInfo(settings.stats_timezone))
    hh, mm = (int(x) for x in settings.dashboard_build_at.split(":"))
    return local.time() >= time(hh, mm) and st.built_asof != local.date() - timedelta(days=1)


def build(db: Session, settings: Settings, halt: Callable[[], bool] = lambda: False, now: datetime | None = None) -> bool:
    """几台处理程序同时到点时只有一台算（占用到 build_lease_until）；中途出错或要停止就整批放弃、放开占用。返回是否算了。"""
    if not build_due(db, settings, now):
        db.rollback()
        return False
    got = db.execute(text("update dashboard_settings set build_lease_until = now() + make_interval(secs => :s) "
                          "where id = 1 and (build_lease_until is null or build_lease_until < now())"), {"s": settings.dashboard_build_lease_s}).rowcount
    db.commit()
    if not got:
        return False
    v = version(settings)
    try:
        data = load(db, settings)
        rows = []
        for params, fn in scheduled_views(settings):
            if halt():
                raise BuildStopped
            rows.append((_pkey(params), _payload(data, fn), True))
        for params, fn in common_views(data):
            if halt():
                raise BuildStopped
            rows.append((_pkey(params), _payload(data, fn), False))  # 常用画面算作当天的结果（C6 Q10），第二天由 purge 删掉
        for pk, payload, scheduled in rows:
            _save(db, v, pk, data.yesterday, scheduled, payload, replace=True)
        db.execute(text("update dashboard_settings set built_asof = :y, built_version = :v, build_lease_until = null where id = 1"), {"y": data.yesterday, "v": v})
        db.commit()
        return True
    except BaseException:
        db.rollback()
        db.execute(text("update dashboard_settings set build_lease_until = null where id = 1"))
        db.commit()
        raise


def _json(x: Any) -> Any:
    if isinstance(x, (date, datetime)):
        return x.isoformat()
    if isinstance(x, set):
        return sorted(x)
    raise TypeError(type(x))


def purge(db: Session, settings: Settings) -> int:
    y = today(settings) - timedelta(days=1)
    n = db.execute(delete(DashboardCache).where(DashboardCache.version != version(settings))).rowcount or 0
    n += db.execute(delete(DashboardCache).where(DashboardCache.scheduled.is_(False), DashboardCache.asof < y)).rowcount or 0
    n += db.execute(text("delete from dashboard_cache c where c.scheduled and c.asof < "
                         "(select max(x.asof) from dashboard_cache x where x.pkey = c.pkey and x.version = c.version)")).rowcount or 0
    return n
