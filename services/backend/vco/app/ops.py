"""说明书：页面数据 docs/reference/api-admin-ops.md 7.8；写记录、告警判断、汇总 docs/reference/modules.md 1.12（改这里时同步更新）。

处理程序是否活着与看板 M30 同一个函数 dashboard.worker_status（S4 修订 1）。
"""

from __future__ import annotations

import logging
import threading
import time
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from sqlalchemy import delete, select, text
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from vco.app import dashboard, mailer
from vco.app.common import db_now
from vco.config import Settings, get_settings
from vco.db import session_scope
from vco.domain import ops as O
from vco.models import DevOutbox, MailSettings, OpsAlert, OpsMinute, OpsRollup, OpsState

log = logging.getLogger("vco.ops")

ALERT_ORDER = ("worker", "queue95", "queue99", "inflight", "api", "push", "record")  # 同级别时的先后，按原型


# ======================================================================
# 写记录
# ======================================================================


def _ts(minute: int) -> datetime:
    return datetime.fromtimestamp(minute, timezone.utc)


class Flusher:

    def __init__(self, proc: str, kind: str, rec: O.Recorder | None = None, clock=time.time):
        self.proc, self.kind = proc[:120], kind
        self._rec = rec
        self.clock = clock
        self.last: int | None = None

    def due(self) -> bool:
        return O.minute_of(self.clock()) != self.last

    def rows(self, bye: bool = False) -> list[dict]:
        now = O.minute_of(self.clock())
        cells = (self._rec or O.REC).take(everything=bye)
        self.last = now
        out = [{"minute": _ts(m), "metric": metric, "key": key[:200], "proc": self.proc, **c.row()} for m, metric, key, c in cells]
        mark = now if bye else now - 60
        minutes = {m for m, *_ in cells} | {mark}
        for m in sorted(minutes):
            out.append({"minute": _ts(m), "metric": O.PROC, "key": self.kind, "proc": self.proc, "n": 1, "total": 0.0, "max": None,
                        "last": -1.0 if bye and m == mark else None, "cap": None, "bins": None})
        return out

    def flush(self, bye: bool = False) -> bool:
        rows = self.rows(bye)
        try:
            write(rows)
            return True
        except Exception:
            log.warning("ops: %d record rows not written, dropped (%s)", len(rows), self.proc, exc_info=True)
            return False


def write(rows: list[dict]) -> None:
    if not rows:
        return
    with session_scope() as db:
        db.execute(insert(OpsMinute).values(rows).on_conflict_do_nothing(index_elements=["minute", "metric", "key", "proc"]))


def purge(db: Session, settings: Settings) -> None:
    """每个接口一行的记录只用于“最近几分钟最慢的接口”，所以只留 ops_endpoint_keep_min，免得占太多空间。"""
    now = db_now(db)
    cutoff = now - timedelta(days=settings.ops_retention_days)
    db.execute(delete(OpsMinute).where(OpsMinute.minute < cutoff))
    db.execute(delete(OpsMinute).where(OpsMinute.metric == O.API, OpsMinute.key != "", OpsMinute.minute < now - timedelta(minutes=settings.ops_endpoint_keep_min)))
    db.execute(delete(OpsAlert).where(OpsAlert.ended_at.is_not(None), OpsAlert.ended_at < cutoff))
    db.execute(delete(OpsRollup).where(OpsRollup.bucket < cutoff))


# ======================================================================
# 最近一段时间的数（“此刻”、告警判断、趋势图共用）
# ======================================================================


def _minute_now(db: Session) -> datetime:
    return db.scalar(text("select date_trunc('minute', clock_timestamp())"))


def window(db: Session, settings: Settings, end: datetime) -> dict:
    start = end - timedelta(seconds=settings.ops_window_s)
    rows = db.execute(select(OpsMinute.metric, OpsMinute.key, OpsMinute.proc, OpsMinute.minute, OpsMinute.n, OpsMinute.max, OpsMinute.last, OpsMinute.cap, OpsMinute.bins)
                      .where(OpsMinute.minute >= start, OpsMinute.minute < end, OpsMinute.metric.in_((O.QUEUE, O.API, O.PUSH, O.INFLIGHT, O.PROC)))).all()
    hist: dict[str, list] = {O.QUEUE: [], O.API: [], O.PUSH: []}
    top: dict[str, float] = defaultdict(float)
    kinds: dict[str, list] = defaultdict(list)
    kind_top: dict[str, float] = defaultdict(float)
    eps: dict[str, list] = defaultdict(list)
    ep_top: dict[str, float] = defaultdict(float)
    inflight: dict[datetime, dict[str, tuple]] = defaultdict(dict)
    procs = 0
    for metric, key, proc, minute, n, mx, last, cap, bins in rows:
        if metric == O.PROC:
            procs += 1
            continue
        if metric == O.INFLIGHT:
            inflight[minute][proc] = (mx or 0.0, last or 0.0, cap or 0)
            continue
        if metric == O.API and key:  # 每个接口一行（最慢的几个用）；合计那行 key 为空
            eps[key].append(bins)
            ep_top[key] = max(ep_top[key], mx or 0.0)
            continue
        hist[metric].append(bins)
        top[metric] = max(top[metric], mx or 0.0)
        if metric == O.QUEUE:
            kinds[key].append(bins)
            kind_top[key] = max(kind_top[key], mx or 0.0)

    def stat(bins_list: list, mx: float) -> dict:
        b = O.merge_bins(*bins_list)
        n = sum(b.values())
        return {"n": n, "p50": O.percentile(b, 50, mx), "p95": O.percentile(b, 95, mx), "p99": O.percentile(b, 99, mx)}

    last_min = max(inflight) if inflight else None
    cur = inflight.get(last_min, {}) if last_min else {}
    slow = sorted(({"ep": k, **stat(v, ep_top[k])} for k, v in eps.items()), key=lambda x: (-(x["p95"] or 0), x["ep"]))[: settings.ops_slow_top_n]
    return {
        "start": start, "end": end, "records": procs,
        "queue": stat(hist[O.QUEUE], top[O.QUEUE]),
        "kinds": {k: stat(kinds.get(k, []), kind_top.get(k, 0.0)) for k in O.QUEUE_KINDS},
        "api": stat(hist[O.API], top[O.API]),
        "push": stat(hist[O.PUSH], top[O.PUSH]),
        "slow": slow,
        "inflight": {"n": sum(v[1] for v in cur.values()), "max": sum(v[0] for v in cur.values()), "per": {p: {"n": v[1], "cap": v[2]} for p, v in cur.items()},
                     "minute": last_min},
    }


def evaluate(settings: Settings, w: dict, workers: dict, cap: int, records_missing: list[str]) -> dict[str, tuple[str, dict]]:
    out: dict[str, tuple[str, dict]] = {}
    enough = lambda s: s["n"] >= settings.ops_min_samples  # noqa: E731
    for k, stat, p, th in (("queue95", w["queue"], "p95", settings.ops_queue95_s), ("queue99", w["queue"], "p99", settings.ops_queue99_s),
                           ("api", w["api"], "p95", settings.ops_api95_s), ("push", w["push"], "p95", settings.ops_push95_s)):
        if not enough(stat):
            continue
        lvl = O.level(stat[p], *th)
        if lvl != "ok":
            out[k] = (lvl, {"v": round(stat[p], 4), "th": th[1] if lvl == "alarm" else th[0]})
    if cap > 0 and w["inflight"]["minute"] is not None:
        pct = w["inflight"]["max"] / cap * 100
        lvl = O.level(pct, settings.ops_inflight_warn_pct, 100, at_least=True)
        if lvl != "ok":
            out["inflight"] = (lvl, {"v": round(pct), "n": w["inflight"]["max"], "cap": cap, "th": 100 if lvl == "alarm" else settings.ops_inflight_warn_pct})
    if workers["state"] == "none":
        out["worker"] = ("alarm", {"state": "none"})
    elif workers["state"] == "bad":
        bad = max((x for x in workers["workers"] if x["state"] == "bad"), key=lambda x: x["ago_s"])
        out["worker"] = ("alarm", {"state": "bad", "worker": bad["id"], "ago_s": round(bad["ago_s"]), "n": sum(1 for x in workers["workers"] if x["state"] == "bad")})
    if records_missing:
        out["record"] = ("warn", {"proc": records_missing[0], "n": len(records_missing)})
    return out


def missing_records(db: Session, settings: Settings, now_min: datetime) -> list[str]:
    since = now_min - timedelta(minutes=settings.ops_record_lookback_min)
    last = db.execute(text(
        "select distinct on (proc) proc, minute, coalesce(last, 0) from ops_minutes where metric = :m and minute >= :since order by proc, minute desc"
    ), {"m": O.PROC, "since": since}).all()
    cutoff = now_min - timedelta(minutes=settings.ops_record_miss_min + 1)  # 正在进行的这一分钟、刚结束的一分钟不算
    return sorted(p for p, minute, bye in last if bye >= 0 and minute < cutoff)


def inflight_cap(settings: Settings, workers: dict) -> int:
    return settings.worker_max_inflight * sum(1 for x in workers["workers"] if x["state"] == "ok")


# ======================================================================
# 告警判断（每分钟一次；后端服务、处理程序同一分钟只有一个进程判断）
# ======================================================================


def _take_minute(db: Session, minute: datetime) -> bool:
    got = db.execute(text(
        "insert into ops_state (id, judged_minute) values (1, :m) on conflict (id) do update set judged_minute = :m "
        "where ops_state.judged_minute is null or ops_state.judged_minute < :m returning id"
    ), {"m": minute}).first()
    return got is not None


def _worse(level: str, value: dict, peak_level: str, peak: dict) -> bool:
    if O.LEVELS.index(level) != O.LEVELS.index(peak_level):
        return O.LEVELS.index(level) > O.LEVELS.index(peak_level)
    for k in ("v", "ago_s", "n"):
        if k in value:
            return (value.get(k) or 0) > (peak.get(k) or 0)
    return True


def _recipients(db: Session) -> list[str]:
    row = db.get(MailSettings, 1)
    return list(row.alert_to or []) if row is not None else []


def _settle_stuck_mail(db: Session, settings: Settings, now: datetime) -> None:
    cutoff = now - timedelta(seconds=settings.ops_mail_stuck_s)
    rows = db.scalars(select(OpsAlert).where(OpsAlert.started_at >= now - timedelta(days=settings.ops_retention_days),
                                             text("((mail->'start'->>'status') = 'pending' or (mail->'end'->>'status') = 'pending')")).with_for_update()).all()
    for a in rows:
        mail = dict(a.mail or {})
        for k in ("start", "end"):
            m = mail.get(k) or {}
            if m.get("status") == "pending" and datetime.fromisoformat(m["at"]) < cutoff:
                mail[k] = {**m, "status": "failed", "reason": "other"}
        a.mail = mail


def judge(db: Session, settings: Settings, minute: datetime | None = None) -> list[tuple[int, str]] | None:
    """调用者提交事务后再发邮件。minute 不给 = 数据库此刻（测试用固定值）"""
    minute = minute or _minute_now(db)
    if not _take_minute(db, minute):
        return None
    db.commit()  # 先占下这一分钟（短事务），别的进程不再等这一行
    try:
        rollup(db, settings)  # 每 15 分钟汇总（S4 修订 8）：同一分钟只这一个进程做；出错不影响告警判断
        db.commit()
    except Exception:
        db.rollback()
        log.warning("ops: rollup failed", exc_info=True)
    now = db_now(db)
    w = window(db, settings, minute)
    workers = dashboard.worker_status(db, settings)
    found = evaluate(settings, w, workers, inflight_cap(settings, workers), missing_records(db, settings, minute))
    _settle_stuck_mail(db, settings, now)
    open_ = {a.key: a for a in db.scalars(select(OpsAlert).where(OpsAlert.ended_at.is_(None)).with_for_update()).all()}
    rcpt = None
    mails: list[tuple[int, str]] = []

    def start_mail(a: OpsAlert) -> None:
        nonlocal rcpt
        if rcpt is None:
            rcpt = _recipients(db)
        if not rcpt:
            a.mail = {**(a.mail or {}), "start": {"status": "none", "n": 0, "at": now.isoformat()}}
            return
        gap = now - timedelta(seconds=settings.ops_mail_gap_s)
        recent = db.scalar(select(OpsAlert.id).where(OpsAlert.key == a.key, OpsAlert.id != (a.id or 0), OpsAlert.started_at >= gap - timedelta(days=1),
                                                    text("(mail->'start'->>'status') = 'sent' and (mail->'start'->>'at')::timestamptz >= :gap")).params(gap=gap).limit(1))
        if recent is not None:
            a.mail = {**(a.mail or {}), "start": {"status": "limited", "n": len(rcpt), "at": now.isoformat()}}
            return
        a.mail = {**(a.mail or {}), "start": {"status": "pending", "n": len(rcpt), "at": now.isoformat()}}
        db.flush()
        mails.append((a.id, "start"))

    for key, (lvl, value) in found.items():
        a = open_.pop(key, None)
        if a is None:
            a = OpsAlert(key=key, level=lvl, peak_level=lvl, started_at=now, seen_at=now, value=value, peak=value, mail={})
            db.add(a)
            db.flush()
            (log.error if lvl == "alarm" else log.warning)("ops alert start: %s %s %s", key, lvl, value)
            if lvl == "alarm":
                start_mail(a)
            continue
        escalated = lvl == "alarm" and a.level != "alarm"
        if lvl != a.level:
            (log.error if lvl == "alarm" else log.warning)("ops alert level: %s %s -> %s %s", key, a.level, lvl, value)
        a.level, a.value, a.seen_at = lvl, value, now
        if _worse(lvl, value, a.peak_level, a.peak):
            a.peak_level, a.peak = O.LEVELS[max(O.LEVELS.index(lvl), O.LEVELS.index(a.peak_level))], value
        if escalated and "start" not in (a.mail or {}):
            start_mail(a)
    # 样本太少不判断的：已有的告警保持原状，不发恢复邮件（S4 修订 9：系统卡住时样本也会变少）
    few = {k for k, stat in (("queue95", w["queue"]), ("queue99", w["queue"]), ("api", w["api"]), ("push", w["push"])) if stat["n"] < settings.ops_min_samples}
    for key in few & set(open_):
        open_.pop(key)
    for key, a in open_.items():
        a.ended_at = now
        (log.error if a.peak_level == "alarm" else log.warning)("ops alert end: %s (peak %s %s)", key, a.peak_level, a.peak)
        if (a.mail or {}).get("start", {}).get("status") in ("sent", "pending"):
            n = len(_recipients(db))
            a.mail = {**a.mail, "end": {"status": "pending" if n else "none", "n": n, "at": now.isoformat()}}
            if n:
                mails.append((a.id, "end"))
    return mails


# ---------------- 邮件 ----------------

ALERT_NAME = {
    "queue95": ("排队等待（95%）", "Queue wait (95%)"),
    "queue99": ("排队等待（99%）", "Queue wait (99%)"),
    "inflight": ("同时在等模型回复占上限", "Waiting for model replies vs limit"),
    "api": ("接口回答用时（95%）", "API response time (95%)"),
    "push": ("字幕推送延迟（95%）", "Subtitle push delay (95%)"),
    "worker": ("处理程序没报到", "Worker not reporting"),
    "record": ("运行记录没写进去", "Operations records not written"),
}


def describe(key: str, value: dict) -> tuple[str, str]:
    """告警此刻的数（邮件、日志用；后台页面按语言包自己写）"""
    if key == "worker":
        if value.get("state") == "none":
            return "一个处理程序都没有", "No workers running"
        m = max(1, round((value.get("ago_s") or 0) / 60))
        return f"{value.get('worker')} 已 {m} 分钟没报到", f"{value.get('worker')} silent for {m} min"
    if key == "record":
        return f"{value.get('proc')} 连续 {get_settings().ops_record_miss_min} 分钟没有写入", f"{value.get('proc')} wrote nothing for {get_settings().ops_record_miss_min} min"
    if key == "inflight":
        return f"{value.get('v')}%（{value.get('n'):.0f} / {value.get('cap')}）", f"{value.get('v')}% ({value.get('n'):.0f} / {value.get('cap')})"
    return f"{value.get('v')} 秒（线 {value.get('th')} 秒）", f"{value.get('v')} s (line {value.get('th')} s)"


def _mail_text(settings: Settings, a: OpsAlert, kind: str) -> tuple[str, str]:
    zh, en = ALERT_NAME.get(a.key, (a.key, a.key))
    vz, ve = describe(a.key, a.peak if kind == "end" else a.value)
    tz = ZoneInfo(settings.stats_timezone)
    at = lambda d: d.astimezone(tz).strftime("%Y-%m-%d %H:%M") + f"（{settings.stats_timezone}）"  # noqa: E731
    link = settings.admin_origin.rstrip("/") + "/ops"
    if kind == "start":
        subject = f"[VCO] 报警：{zh} {vz} / Alarm: {en} {ve}"
        body = f"VCO 运行状态报警\n\n{zh}：{vz}\n开始：{at(a.started_at)}\n\nAlarm: {en}: {ve}\nSince: {at(a.started_at)}\n\n{link}\n"
    else:
        subject = f"[VCO] 已恢复：{zh} / Recovered: {en}"
        body = f"VCO 运行状态报警已恢复\n\n{zh}\n开始：{at(a.started_at)}\n恢复：{at(a.ended_at)}\n最严重时：{vz}\n\nRecovered: {en}\nWorst: {ve}\n\n{link}\n"
    return subject, body


def send_mails(settings: Settings, mails: list[tuple[int, str]]) -> None:
    """在单独的线程里调用；发信时不占数据库事务。"""
    for alert_id, kind in mails:
        try:
            with session_scope() as db:
                a = db.get(OpsAlert, alert_id)
                if a is None:
                    continue
                rcpt = _recipients(db)
                cfg = mailer.effective(db, settings, with_password=True)
                subject, body = _mail_text(settings, a, kind)
            reason, code = None, None
            if not rcpt:
                status = "none"
            elif not cfg.available:
                status, reason = "failed", "unavailable"
            elif cfg.mode == "dev_outbox":
                with session_scope() as db:
                    for to in rcpt:
                        db.add(DevOutbox(to_email=to, subject=subject, body=body))
                status = "sent"
            else:
                status = "sent"
                for to in rcpt:
                    try:
                        mailer.deliver(settings, cfg, to, subject, body)
                    except mailer.MailFailure as e:
                        status, reason, code = "failed", e.reason, e.code
                    except Exception:
                        status, reason = "failed", "other"
            if status == "failed":
                log.warning("ops alert mail not sent: %s %s (%s)", alert_id, kind, reason)
            with session_scope() as db:
                a = db.get(OpsAlert, alert_id, with_for_update=True)
                if a is not None:
                    a.mail = {**(a.mail or {}), kind: {"status": status, "n": len(rcpt), "reason": reason, "code": code, "at": db_now(db).isoformat()}}
        except Exception:
            log.warning("ops alert mail failed: %s %s", alert_id, kind, exc_info=True)


def judge_and_mail(settings: Settings, mail_async: bool = True) -> bool:
    """返回这一分钟是否由本进程判断（后端服务、处理程序都调它）"""
    with session_scope() as db:
        mails = judge(db, settings)
    if mails is None:
        return False
    if mails:
        if mail_async:
            threading.Thread(target=send_mails, args=(settings, mails), name="ops-mail", daemon=True).start()
        else:
            send_mails(settings, mails)
    return True


# ======================================================================
# 后台页面的数据（GET /admin/ops）
# ======================================================================

RANGES = {"1h": (60, 1), "24h": (96, 15), "7d": (84, 120)}  # 点数、每点几分钟
def _bucket_sql(unit_min: int) -> str:
    """把分钟归到“从 :start 起、每 unit_min 分钟一段”的段号（0 = 最早一段）"""
    return f"floor(extract(epoch from (minute - :start)) / {unit_min * 60})::int"


def series(db: Session, settings: Settings, rng: str, end: datetime) -> dict:
    """页面的 24 小时 / 7 天用 series_rollup；这里仍能算，测试用来与汇总对照。"""
    cnt, step = RANGES[rng]
    win = settings.ops_window_s // 60 if rng == "1h" else 1  # 每点合并几段
    unit = 1 if rng == "1h" else step  # 每段几分钟
    load_from = end - timedelta(minutes=(cnt - 1 + win) * unit)
    params = {"start": load_from, "end": end}
    bsql = _bucket_sql(unit)
    by: dict[tuple[int, str], dict[int, int]] = defaultdict(dict)
    tops: dict[tuple[int, str], float] = defaultdict(float)
    for b, metric, bin_, c, mx in _hist_rows(db, bsql, params):
        by[(b, metric)][int(bin_)] = int(c)
        tops[(b, metric)] = max(tops[(b, metric)], mx or 0.0)
    imap = {b: (s_, c) for b, s_, c in db.execute(text(
        f"select {bsql} as b, max(s), max(c) from (select minute, sum(max) as s, sum(cap) as c from ops_minutes where metric = 'inflight' "
        "and minute >= :start and minute < :end group by minute) x group by b"), params).all()}
    amap = {b: t for b, t in db.execute(text(
        f"select {bsql} as b, sum(total) from ops_minutes where metric = 'audio' and minute >= :start and minute < :end group by b"), params).all()}

    def pct(metric: str, k: int, p: float) -> float | None:
        span = range(k, k + win)
        v = O.percentile(O.merge_bins(*(by.get((j, metric), {}) for j in span)), p, max((tops.get((j, metric), 0.0) for j in span), default=0.0))
        return None if v is None else round(v, 4)

    out: dict[str, list] = {k: [] for k in ("labels", "q95", "q99", "api", "push", "inflight", "cap", "audio")}
    for k in range(cnt):
        last = k + win - 1  # 这一点的最后一段
        out["labels"].append((load_from + timedelta(minutes=(last + 1) * unit)).isoformat())
        out["q95"].append(pct(O.QUEUE, k, 95))
        out["q99"].append(pct(O.QUEUE, k, 99))
        out["api"].append(pct(O.API, k, 95))
        out["push"].append(pct(O.PUSH, k, 95))
        s_, c = imap.get(last, (None, None))
        out["inflight"].append(s_)
        out["cap"].append(c)
        out["audio"].append(int(amap.get(last) or 0))
    return out


def _hist_rows(db: Session, bsql: str, params: dict) -> list:
    """（段号，指标，分档，计数，这一段这项指标的最大值）；接口只读合计行（key 为空）"""
    return db.execute(text(
        f"select b, metric, bin, sum(c), max(mx) from (select {bsql} as b, o.metric, (e).key::int as bin, (e).value::bigint as c, o.max as mx "
        "from ops_minutes o, jsonb_each(o.bins) as e where o.minute >= :start and o.minute < :end "
        "and (o.metric in ('queue', 'push') or (o.metric = 'api' and o.key = ''))) x group by b, metric, bin"
    ), params).all()


def series_rollup(db: Session, settings: Settings, rng: str) -> dict:
    cnt, step = RANGES[rng]
    unit = settings.ops_rollup_min
    per = max(1, step // unit)  # 每点合并几段汇总
    st = db.get(OpsState, 1)
    end = st.rolled_until if st is not None and st.rolled_until is not None else _rollup_upto(db, settings)
    start = end - timedelta(minutes=cnt * per * unit)
    rows = db.execute(select(OpsRollup.bucket, OpsRollup.metric, OpsRollup.max, OpsRollup.cap, OpsRollup.total, OpsRollup.bins)
                      .where(OpsRollup.bucket >= start, OpsRollup.bucket < end)).all()
    pts: dict[tuple[int, str], list] = defaultdict(list)
    for bucket, metric, mx, cap, total, bins in rows:
        k = int((bucket - start).total_seconds() // (per * unit * 60))
        pts[(k, metric)].append((mx, cap, total, bins))

    def pct(metric: str, k: int, p: float) -> float | None:
        got = pts.get((k, metric), [])
        v = O.percentile(O.merge_bins(*(g[3] for g in got)), p, max((g[0] or 0.0 for g in got), default=0.0))
        return None if v is None else round(v, 4)

    out: dict[str, list] = {k: [] for k in ("labels", "q95", "q99", "api", "push", "inflight", "cap", "audio")}
    for k in range(cnt):
        out["labels"].append((start + timedelta(minutes=(k + 1) * per * unit)).isoformat())
        out["q95"].append(pct(O.QUEUE, k, 95))
        out["q99"].append(pct(O.QUEUE, k, 99))
        out["api"].append(pct(O.API, k, 95))
        out["push"].append(pct(O.PUSH, k, 95))
        inf = pts.get((k, O.INFLIGHT), [])
        out["inflight"].append(max((g[0] for g in inf if g[0] is not None), default=None))
        out["cap"].append(max((g[1] for g in inf if g[1] is not None), default=None))
        out["audio"].append(int(sum(g[2] or 0 for g in pts.get((k, O.AUDIO), []))))
    return out


# ---------------- 每 15 分钟汇总（S4 修订 8，同 recording rules） ----------------

_BUCKET = "to_timestamp(floor(extract(epoch from minute) / :sec) * :sec)"


def _rollup_upto(db: Session, settings: Settings) -> datetime:
    sec = settings.ops_rollup_min * 60
    return db.scalar(text("select to_timestamp(floor(extract(epoch from clock_timestamp() - make_interval(secs => :settle)) / :sec) * :sec)"),
                     {"sec": sec, "settle": settings.ops_rollup_settle_s})


def rollup(db: Session, settings: Settings) -> int:
    """同一段重算结果相同，可以重做。返回这次汇总了几段"""
    sec = settings.ops_rollup_min * 60
    upto = _rollup_upto(db, settings)
    st = db.get(OpsState, 1, with_for_update=True)
    if st is None:
        db.execute(insert(OpsState).values(id=1).on_conflict_do_nothing(index_elements=["id"]))
        st = db.get(OpsState, 1, with_for_update=True, populate_existing=True)
    since = st.rolled_until or (upto - timedelta(days=settings.ops_retention_days))
    if since >= upto:
        return 0
    p = {"a": since, "b": upto, "sec": sec}
    up = "on conflict (bucket, metric) do update set n = excluded.n, total = excluded.total, max = excluded.max, cap = excluded.cap, bins = excluded.bins"
    db.execute(text(
        "insert into ops_rollups (bucket, metric, n, total, max, cap, bins) "
        "select b, metric, sum(c), 0, max(mx), null, jsonb_object_agg(bin, c) from ("
        f"select {_BUCKET} as b, o.metric, (e).key as bin, sum((e).value::bigint) as c, max(o.max) as mx "
        "from ops_minutes o, jsonb_each(o.bins) as e where o.minute >= :a and o.minute < :b "
        "and (o.metric in ('queue', 'push') or (o.metric = 'api' and o.key = '')) group by 1, 2, 3) x group by b, metric " + up), p)
    db.execute(text(
        "insert into ops_rollups (bucket, metric, n, total, max, cap, bins) "
        f"select {_BUCKET.replace('minute', 'm')} as b, 'inflight', count(*), 0, max(s), max(c), null from ("
        "select minute as m, sum(max) as s, sum(cap) as c from ops_minutes where metric = 'inflight' and minute >= :a and minute < :b group by minute) x group by 1 " + up), p)
    db.execute(text(
        "insert into ops_rollups (bucket, metric, n, total, max, cap, bins) "
        f"select {_BUCKET} as b, 'audio', sum(n), sum(total), null, null, null from ops_minutes where metric = 'audio' and minute >= :a and minute < :b group by 1 " + up), p)
    st.rolled_until = upto
    return int((upto - since).total_seconds() // sec)


def audio_days(db: Session, settings: Settings) -> list[dict]:
    tz = settings.stats_timezone
    today = dashboard.today(settings)
    first = today - timedelta(days=6)
    rows = db.execute(text(
        "select (minute at time zone :tz)::date as d, key, sum(total) from ops_minutes where metric = 'audio' "
        "and minute >= (:first)::timestamp at time zone :tz group by d, key"
    ), {"tz": tz, "first": datetime(first.year, first.month, first.day)}).all()
    by = defaultdict(lambda: {"opus": 0, "wav": 0})
    for d, key, total in rows:
        if key in ("opus", "wav"):
            by[d][key] += int(total or 0)
    return [{"day": (first + timedelta(days=i)).isoformat(), **by[first + timedelta(days=i)]} for i in range(7)]


def alert_out(a: OpsAlert) -> dict:
    return {"id": a.id, "key": a.key, "level": a.level, "peak_level": a.peak_level, "started_at": a.started_at, "ended_at": a.ended_at,
            "value": a.value, "peak": a.peak, "mail": a.mail or {}}


def current_alerts(db: Session) -> list[dict]:
    rows = db.scalars(select(OpsAlert).where(OpsAlert.ended_at.is_(None))).all()
    rank = {k: i for i, k in enumerate(ALERT_ORDER)}
    return [alert_out(a) for a in sorted(rows, key=lambda a: (a.level != "alarm", rank.get(a.key, 99), a.id))]


def banner(db: Session, settings: Settings) -> dict:
    return {"alerts": current_alerts(db), "refresh_s": settings.ops_refresh_s, "record_miss_min": settings.ops_record_miss_min}


def page(db: Session, settings: Settings, rng: str) -> dict:
    end = _minute_now(db)
    now = db_now(db)
    w = window(db, settings, end)
    workers = dashboard.worker_status(db, settings)
    cap = inflight_cap(settings, workers)
    per = w["inflight"]["per"]
    for x in workers["workers"]:
        v = per.get(x["id"])
        x["inflight"] = None if v is None else {"n": v["n"], "cap": v["cap"]}
    found = evaluate(settings, w, workers, cap, missing_records(db, settings, end))
    has_data = db.scalar(select(OpsMinute.minute).where(OpsMinute.metric != O.PROC).limit(1)) is not None
    today_audio = audio_days(db, settings)
    hist = db.scalars(select(OpsAlert).where((OpsAlert.started_at >= now - timedelta(days=7)) | OpsAlert.ended_at.is_(None)).order_by(OpsAlert.started_at.desc()).limit(200)).all()
    return {
        "now": now, "end": end, "has_data": has_data,
        "window": {k: w[k] for k in ("queue", "kinds", "api", "push", "slow")},
        "inflight": {"n": w["inflight"]["n"], "max": w["inflight"]["max"], "cap": cap},
        "workers": workers,
        "levels": {k: v[0] for k, v in found.items()},
        "alerts": current_alerts(db),
        "history": [alert_out(a) for a in hist],
        "recipients": len(_recipients(db)),
        "series": series(db, settings, rng, end) if rng == "1h" else series_rollup(db, settings, rng),
        "audio_days": today_audio,
        "rules": {
            "window_s": settings.ops_window_s, "min_samples": settings.ops_min_samples,
            "queue95": list(settings.ops_queue95_s), "queue99": list(settings.ops_queue99_s), "api95": list(settings.ops_api95_s), "push95": list(settings.ops_push95_s),
            "inflight_warn_pct": settings.ops_inflight_warn_pct, "record_miss_min": settings.ops_record_miss_min, "mail_gap_s": settings.ops_mail_gap_s,
            "every_s": settings.worker_heartbeat_s, "dead_s": settings.worker_dead_s, "per_worker": settings.worker_max_inflight,
            "usd_per_gb": settings.ops_egress_usd_per_gb, "refresh_s": settings.ops_refresh_s, "timezone": settings.stats_timezone, "slow_top_n": settings.ops_slow_top_n,
        },
    }
