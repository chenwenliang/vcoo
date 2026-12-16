"""说明书：每项记录的规则写在用到它的接口里（docs/reference/api.md 的 `POST /auth/register`、`POST /jobs`、
`GET /subtitle-versions/{version_id}/cues`、4.10 看字幕时长、5.6 下载与安装）；首条字幕与第一次成功生成由处理程序写字幕时记，
规则见 record_first_cue 的说明；看板怎么用见 api-admin-ops.md 7.10（改这里时同步更新）。

安全：都不存网络地址，国家查出两位代码后只留代码。顺带记录出错只写日志，原来的功能照常完成（record_safely）。
"""

from __future__ import annotations

import logging
import re
import uuid
from collections.abc import Callable
from datetime import date, datetime, timedelta
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal
from zoneinfo import ZoneInfo

from sqlalchemy import delete, func, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from vco.app.common import rate_retry, rate_limit_count, utcnow
from vco import security
from vco.config import Settings
from vco.models import DailyLoad, DailyUsage, DailyWatch, ExtensionDownload, ExtensionInstall, Job, SubtitleVersion, User, WatchReport

log = logging.getLogger("vco.stats")

# 推广参数名单与长度上限：网站 apps/web/src/acquisition.ts 也有一份（只用于少带不合格的参数，以这里为准），改一处须同时改另一处
UTM_KEYS = ("utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term")
UTM_MAX = 100
_DOMAIN = re.compile(r"^(?=.{1,255}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$")
_VERSION = re.compile(r"^[0-9A-Za-z.\-+]{1,32}$")
_LANG = re.compile(r"^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8}){0,3}$")
LoadKind = Literal["own", "shared", "public"]


# ---------------- 国家 ----------------


BACKEND_DIR = Path(__file__).resolve().parents[2]


@lru_cache(maxsize=4)
def _reader(path: str):
    # 相对路径按后端目录换算（不依赖启动时所在的目录）
    p = Path(path) if Path(path).is_absolute() else BACKEND_DIR / path
    if not p.is_file():
        log.warning("国家地址库未安装（%s）：国家一律记“未知”。下载：scripts/update-geoip.sh，之后重启 API", p)
        return None
    try:
        import maxminddb

        return maxminddb.open_database(str(p))
    except Exception as e:
        log.error("国家地址库读不出（%s，%s）：国家一律记“未知”", p, type(e).__name__)
        return None


def country_of(settings: Settings, ip: str | None) -> str | None:
    if not ip:
        return None
    r = _reader(settings.geoip_db_path)
    if r is None:
        return None
    try:
        rec = r.get(ip)
    except ValueError:  # 不是合法地址（如 "unknown"）
        return None
    code = ((rec or {}).get("country") or {}).get("iso_code") if isinstance(rec, dict) else None
    return code.upper() if isinstance(code, str) and len(code) == 2 else None


def stats_day(settings: Settings, at: datetime | None = None) -> date:
    return (at or utcnow()).astimezone(ZoneInfo(settings.stats_timezone)).date()


def record_safely(db: Session, what: str, fn: Callable[[], None]) -> None:
    """顺带记录：放在保存点里做，出错只撤回这一步并写日志，不影响请求里其他已做的事。"""
    try:
        with db.begin_nested():
            fn()
    except Exception as e:
        # 只记错误类型、不记参数（数据库错误信息里可能带访问者地址等原文）
        log.error("统计记录失败：%s（%s）", what, type(e).__name__)


def ip_key(settings: Settings, ip: str) -> str:
    """按来源限次用的键：只存地址的散列（加服务端密钥），不存原文。"""
    return security.keyed_hash(settings, ip)[:32]


# ---------------- 来源与推广参数 ----------------


def clean_domain(raw: Any) -> str | None:
    if not isinstance(raw, str):
        return None
    d = raw.strip().lower().rstrip(".")
    if d.startswith("www."):
        d = d[4:]
    return d if _DOMAIN.match(d) else None


def clean_acquisition(raw: Any) -> dict | None:
    if not isinstance(raw, dict):
        return None
    out: dict[str, str] = {}
    ref = clean_domain(raw.get("ref"))
    if ref:
        out["ref"] = ref
    for k in UTM_KEYS:
        v = raw.get(k)
        if isinstance(v, str) and 0 < len(v.strip()) <= UTM_MAX:
            out[k] = v.strip()
    return out or None


# ---------------- 下载（M1） ----------------


def record_download(db: Session, settings: Settings, ip: str, version: str | None, ref: Any, utm: dict[str, Any]) -> bool:
    key = f"download_ip:{ip_key(settings, ip)}"
    if rate_retry(db, key, 3600, settings.download_count_per_ip_hour):
        return False
    rate_limit_count(db, key, 3600)
    acq = clean_acquisition({"ref": ref, **utm}) or {}
    db.add(ExtensionDownload(
        version=version if isinstance(version, str) and _VERSION.match(version) else None,
        country=country_of(settings, ip),
        ref_domain=acq.pop("ref", None),
        utm=acq,
    ))
    return True


# ---------------- 插件安装（M2、M5） ----------------


def valid_install_id(v: Any) -> bool:
    if not isinstance(v, str) or len(v) != 36:
        return False
    try:
        return str(uuid.UUID(v)) == v.lower()
    except ValueError:
        return False


def record_install(db: Session, settings: Settings, ip: str, install_id: str, kind: str, version: str | None, browser_language: str | None, user_id: str | None) -> None:
    iid = install_id.lower()
    db.execute(
        insert(ExtensionInstall)
        .values(
            install_id=iid,
            kind=kind,
            version=version if version and _VERSION.match(version) else None,
            browser_language=browser_language if browser_language and _LANG.match(browser_language) else None,
            country=country_of(settings, ip),
        )
        .on_conflict_do_nothing(index_elements=[ExtensionInstall.install_id])
    )
    if user_id:
        db.execute(
            update(ExtensionInstall)
            .where(ExtensionInstall.install_id == iid, ExtensionInstall.user_id.is_(None))
            .values(user_id=user_id, linked_at=utcnow())
        )


# ---------------- 每天使用（M10、M18） ----------------


def bump_daily(db: Session, settings: Settings, user_id: str, ip: str | None, field: Literal["generations", "loads_own", "loads_shared", "loads_public"]) -> None:
    stmt = insert(DailyUsage).values(user_id=user_id, day=stats_day(settings), country=country_of(settings, ip), **{field: 1})
    stmt = stmt.on_conflict_do_update(
        index_elements=[DailyUsage.user_id, DailyUsage.day],
        set_={field: getattr(DailyUsage, field) + 1, "country": func.coalesce(DailyUsage.country, stmt.excluded.country)},
    )
    db.execute(stmt)


def record_load(db: Session, settings: Settings, user_id: str, ip: str | None, version_id: str, kind: LoadKind) -> None:
    first = db.execute(
        insert(DailyLoad).values(user_id=user_id, day=stats_day(settings), version_id=version_id, kind=kind)
        .on_conflict_do_nothing(index_elements=[DailyLoad.user_id, DailyLoad.day, DailyLoad.version_id])
        .returning(DailyLoad.id)
    ).first()
    if first is not None:
        bump_daily(db, settings, user_id, ip, f"loads_{kind}")


def load_kind(v: SubtitleVersion, user_id: str, platform_user_id: str) -> LoadKind:
    if v.owner_id == user_id:
        return "own"
    return "public" if v.owner_id == platform_user_id else "shared"


# ---------------- 注册（M3、M21） ----------------


def record_signup(db: Session, settings: Settings, user: User, ip: str | None, via: Any, acquisition: Any) -> None:
    user.signup_country = country_of(settings, ip)
    user.signup_via = via if via in ("web", "extension") else None
    user.acquisition = clean_acquisition(acquisition)


# ---------------- 首条字幕与第一次成功生成（M25、M6、M9） ----------------


def record_first_cue(db: Session, job: Job) -> None:
    """这个任务第一句译文写入：记等待毫秒数；这个用户第一次的话记“第一次成功生成时间”（以后不变）。"""
    if job.first_cue_ms is not None:
        return
    now = utcnow()
    job.first_cue_ms = max(0, int((now - job.created_at).total_seconds() * 1000))
    db.execute(update(User).where(User.id == job.owner_id, User.first_generation_at.is_(None)).values(first_generation_at=now))


# ---------------- 看字幕时长（M7、M11、M19） ----------------


def record_watch(db: Session, settings: Settings, user_id: str, report_id: str, items: list[tuple[str, int]], can_read: Callable[[str], str | None]) -> int:
    """can_read(版本) 返回视频编号；不是自己的也没有授权时为空，这一项不记。"""
    rid = report_id.lower()
    # 同一用户的汇总一个一个处理（锁住用户这一行），当天合计才算得准
    db.execute(select(User.id).where(User.id == user_id).with_for_update())
    if db.get(WatchReport, rid) is not None:
        return 0
    now = utcnow()
    day = stats_day(settings, now)
    today = db.scalar(select(func.coalesce(func.sum(DailyWatch.seconds), 0)).where(DailyWatch.user_id == user_id, DailyWatch.day == day)) or 0
    allowed = max(0, min(settings.watch_report_max_s, 86400 - today))
    per_video: dict[str, int] = {}
    total = 0
    for version_id, seconds in items:
        if total >= allowed:
            break
        video_id = can_read(version_id)
        if video_id is None or seconds <= 0:
            continue
        s = min(seconds, allowed - total)
        per_video[video_id] = per_video.get(video_id, 0) + s
        total += s
    for video_id, s in per_video.items():
        stmt = insert(DailyWatch).values(user_id=user_id, day=day, video_id=video_id, seconds=s)
        db.execute(stmt.on_conflict_do_update(index_elements=[DailyWatch.user_id, DailyWatch.day, DailyWatch.video_id], set_={"seconds": DailyWatch.seconds + s}))
    db.add(WatchReport(id=rid, user_id=user_id, seconds=total, received_at=now))
    return total


def purge(db: Session, settings: Settings) -> None:
    """只留这么久：插件本机最多留同样天数，再晚补报的也已被插件丢弃。"""
    db.execute(delete(WatchReport).where(WatchReport.received_at < utcnow() - timedelta(days=settings.watch_report_retention_days)))
