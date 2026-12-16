"""说明书：docs/reference/api.md 6.10（改这里时同步更新）。费用与字幕详情的参考花费同一算法（vco/app/usage.py），不另写一份。"""

from __future__ import annotations

from datetime import date, datetime
from zoneinfo import ZoneInfo

from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from vco import security
from vco.app import jobs, prices
from vco.app.admin import AdminPrincipal, audit
from vco.app.auth import lock_account_sign_in, sign_out_everywhere
from vco.app.common import utcnow
from vco.app.deletion import PLATFORM_USER_ID
from vco.app import usage as cost
from vco.config import Settings
from vco.domain import admin as rules
from vco.domain import pricing
from vco.domain.jobs import ACTIVE
from vco.errors import AppError
from vco.models import AuthIdentity, AuthSession, DailyUsage, ExtensionInstall, Job, LoginFailure, ModelProfile, SubtitleVersion, UsageRecord, User

STATUSES = ("active", "mustChange", "disabled")


def _status(u: User) -> str:
    if u.disabled_at is not None:
        return "disabled"
    return "mustChange" if u.must_change_password else "active"


def month_start(settings: Settings, now: datetime) -> datetime:
    tz = ZoneInfo(settings.stats_timezone)
    local = now.astimezone(tz)
    return datetime(local.year, local.month, 1, tzinfo=tz)


def _month_usage(db: Session, user_ids: list[str], since: datetime) -> dict[str, dict]:
    out = {u: {"calls": 0, "usd": None, "has_unpriced": False, "maybe": cost.maybe_blank(), "free": 0} for u in user_ids}
    if not user_ids:
        return out
    t = prices.table(db)
    recs = db.scalars(
        select(UsageRecord).where(
            UsageRecord.owner_id.in_(user_ids), UsageRecord.created_at >= since, UsageRecord.operation.in_(pricing.PURPOSES), UsageRecord.outcome.in_(cost.OUTCOMES)
        )
    ).all()
    for r in recs:
        row = out[r.owner_id]
        k = cost.kind_of(r.outcome, r.protocol in t.self_hosted)
        if k == cost.FREE:
            row["free"] += 1
            continue
        if k == cost.MAYBE:
            usd = cost.estimate(t, r.operation, r.endpoint_host, r.model, r.created_at, r.tokens_in, r.tokens_out, r.audio_ms)
            cost.add_maybe(row["maybe"], usd, cost.used(r.operation, r.tokens_in, r.tokens_out, r.audio_ms))
            continue
        row["calls"] += 1
        usd = cost.charged_usd(t, r.operation, r.endpoint_host, r.model, r.protocol, r.created_at, r.tokens_in, r.tokens_out, r.audio_ms)
        if usd is None:
            row["has_unpriced"] = True
            continue
        row["usd"] = (row["usd"] or 0.0) + usd
    return out


def _last_used(db: Session, user_ids: list[str]) -> dict[str, date]:
    if not user_ids:
        return {}
    used = (DailyUsage.generations + DailyUsage.loads_own + DailyUsage.loads_shared + DailyUsage.loads_public) > 0
    rows = db.execute(select(DailyUsage.user_id, func.max(DailyUsage.day)).where(DailyUsage.user_id.in_(user_ids), used).group_by(DailyUsage.user_id)).all()
    return dict(rows)


def last_used_since(db: Session) -> date | None:
    return db.scalar(select(func.min(DailyUsage.day)))


def _subtitle_counts(db: Session, user_ids: list[str]) -> dict[str, tuple[int, int]]:
    if not user_ids:
        return {}
    rows = db.execute(
        select(SubtitleVersion.owner_id, func.count(), func.count().filter(SubtitleVersion.sharing_enabled)).where(SubtitleVersion.owner_id.in_(user_ids)).group_by(SubtitleVersion.owner_id)
    ).all()
    return {o: (n, s) for o, n, s in rows}


def _row(u: User, subs: tuple[int, int], last: date | None, usage: dict) -> dict:
    return {
        "id": u.id,
        "email": u.email or "",
        "status": _status(u),
        "created_at": u.created_at,
        "last_used_day": last,
        "subtitles": subs[0],
        "shared": subs[1],
        "month_calls": usage["calls"],
        "month_usd": usage["usd"],
        "month_has_unpriced": usage["has_unpriced"],
        "month_maybe": usage["maybe"],
        "month_free": usage["free"],
    }


def list_users(db: Session, settings: Settings, q: str | None, status: str | None, page: int, page_size: int) -> dict:
    query = select(User).where(User.id != PLATFORM_USER_ID)
    if q and q.strip():
        query = query.where(func.lower(User.email).contains(q.strip().lower(), autoescape=True))
    if status == "disabled":
        query = query.where(User.disabled_at.is_not(None))
    elif status == "mustChange":
        query = query.where(User.disabled_at.is_(None), User.must_change_password)
    elif status == "active":
        query = query.where(User.disabled_at.is_(None), ~User.must_change_password)
    total = db.scalar(select(func.count()).select_from(query.subquery()))
    users = db.scalars(query.order_by(User.created_at.desc(), User.id).offset((page - 1) * page_size).limit(page_size)).all()
    ids = [u.id for u in users]
    subs, last, usage = _subtitle_counts(db, ids), _last_used(db, ids), _month_usage(db, ids, month_start(settings, utcnow()))
    return {"items": [_row(u, subs.get(u.id, (0, 0)), last.get(u.id), usage[u.id]) for u in users], "total": total, "page": page, "page_size": page_size}


def _get_user(db: Session, user_id: str) -> User:
    u = db.get(User, user_id)
    if u is None or u.id == PLATFORM_USER_ID:
        raise AppError("not_found")
    return u


def user_detail(db: Session, settings: Settings, user_id: str) -> dict:
    u = _get_user(db, user_id)
    ids = [u.id]
    view = _row(u, _subtitle_counts(db, ids).get(u.id, (0, 0)), _last_used(db, ids).get(u.id), _month_usage(db, ids, month_start(settings, utcnow()))[u.id])
    now = utcnow()
    live = db.execute(
        select(AuthSession.kind, func.count()).where(AuthSession.user_id == u.id, AuthSession.revoked_at.is_(None), AuthSession.expires_at > now).group_by(AuthSession.kind)
    ).all()
    sessions = dict(live)
    profiles = db.scalars(select(ModelProfile).where(ModelProfile.owner_id == u.id).order_by(ModelProfile.purpose.desc())).all()  # 翻译在前
    browser = db.scalars(
        select(ExtensionInstall.browser_language).where(ExtensionInstall.user_id == u.id, ExtensionInstall.browser_language.is_not(None)).order_by(ExtensionInstall.linked_at.desc().nulls_last())
    ).first()
    return {
        **view,
        "first_generation_at": u.first_generation_at,
        "models": [{"purpose": p.purpose, "protocol": p.protocol, "model": p.model} for p in profiles],
        "web_sessions": sessions.get("web", 0),
        "extension_sessions": sessions.get("extension", 0),
        "terms_version": u.terms_version,
        "country": u.signup_country,
        "ui_language": (u.preferences or {}).get("ui_language"),
        "browser_language": browser,
        "acquisition": u.acquisition,
        "signup_via": u.signup_via,
    }


def _locked_user(db: Session, user_id: str) -> User:
    # 先取按账户的登录锁（同时进行的密码登录在这里排队），再只锁“改账户内容”这一级（与找回密码相同，不挡处理程序写用量等）
    lock_account_sign_in(db, user_id)
    u = db.get(User, user_id, with_for_update={"key_share": True}, populate_existing=True)
    if u is None or u.id == PLATFORM_USER_ID:
        raise AppError("not_found")
    return u


def disable_user(db: Session, settings: Settings, p: AdminPrincipal, user_id: str) -> dict:
    u = _locked_user(db, user_id)
    if u.disabled_at is None:
        u.disabled_at = utcnow()
    sign_out_everywhere(db, u.id, "disabled")
    audit(db, p.admin, "user_disable", "user", u.id, u.email)
    # 先提交（放开账户行）再停任务：处理程序写第一句字幕时是先锁任务、再改账户行（stats.record_first_cue），
    # 这里若锁着账户再去锁任务，两边顺序相反可能互等（独立审查低-1）。提交后他已不能登录、不会再建新任务；
    # 万一停任务失败，管理员再点一次停用即可补停（停用按目标状态处理）。
    db.commit()
    for job_id in db.scalars(select(Job.id).where(Job.owner_id == user_id, Job.status.in_(ACTIVE))).all():
        jobs.cancel_job(db, user_id, job_id, reason="disabled")  # Q1：与用户自己停止相同，已收到的声音照常处理完
    return user_detail(db, settings, user_id)


def enable_user(db: Session, settings: Settings, p: AdminPrincipal, user_id: str) -> dict:
    u = _locked_user(db, user_id)
    u.disabled_at = None  # “必须改密码”不清除（Q2）
    audit(db, p.admin, "user_enable", "user", u.id, u.email)
    return user_detail(db, settings, u.id)


def reset_user_password(db: Session, settings: Settings, p: AdminPrincipal, user_id: str) -> tuple[dict, str]:
    u = _locked_user(db, user_id)
    password = rules.generate_password(settings.user_generated_password_len)
    u.password_hash = security.hash_password(password)
    u.must_change_password = True
    sign_out_everywhere(db, u.id, "admin_reset")
    keys = db.scalars(select(AuthIdentity.provider_subject).where(AuthIdentity.user_id == u.id, AuthIdentity.provider == "email")).all()
    if keys:
        db.execute(delete(LoginFailure).where(LoginFailure.email.in_(keys)))  # 解除连续输错锁定
    audit(db, p.admin, "user_reset_password", "user", u.id, u.email)
    return user_detail(db, settings, u.id), password

