"""说明书：docs/reference/api-admin-ops.md 7.7（改这里时同步更新）。安全：密码从不返回原文、不写进操作记录。"""

from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy import text
from sqlalchemy.orm import Session

from vco import security
from vco.app import mailer
from vco.app.admin import AdminPrincipal, audit
from vco.app.common import rate_limit, utcnow
from vco.config import Settings
from vco.domain import mail as rules
from vco.errors import AppError
from vco.models import MailSettings

_LOCK = 0x5643_F186  # 数据库锁编号，不能和别的锁重复

TEST_TEXT = {
    "zh": ("VCO 测试信", "这是一封来自 VCO 管理后台的测试信。收到这封信，说明发信设置可以用。\n\n发送时间：{at}\n发送人：{account}\n\nVCO"),
    "en": ("VCO test email", "This is a test email from the VCO admin console. If you received it, the email settings work.\n\nSent at: {at}\nSent by: {account}\n\nVCO"),
}


@dataclass
class MailForm:
    mode: str
    host: str
    port: int
    security: str
    username: str
    password: str | None
    from_addr: str
    register_notice: bool
    alert_to: list[str] | None = None


def _invalid(field: str) -> AppError:
    return AppError("request.invalid", details={"field": field})


def _identity(host: str, port: int, sec: str, user: str) -> tuple:
    return (host.lower(), port, sec, user)


def _status(cfg: mailer.MailConfig) -> str:
    if cfg.mode == "dev_outbox":
        return "dev_outbox"
    if cfg.mode == "off":
        return "off"
    if cfg.password_unreadable:
        return "password_unreadable"
    return "ok" if cfg.available else "incomplete"


def view(db: Session, settings: Settings) -> dict:
    row = db.get(MailSettings, 1)
    cfg = mailer.effective(db, settings)
    admin_set = cfg.source == "admin"
    return {
        "source": cfg.source,
        "status": _status(cfg),
        "mode": cfg.mode if cfg.mode in rules.MODES else None,
        "host": cfg.host,
        "port": cfg.port,
        "security": cfg.security,
        "username": cfg.username,
        "password_mask": row.password_mask if admin_set and row is not None and row.password_ct is not None else None,
        "from_addr": cfg.from_addr,
        "register_notice": cfg.register_notice,
        "alert_to": list(row.alert_to or []) if row is not None else [],
        "last_test": {"ok": row.last_test_ok, "at": row.last_test_at} if row is not None and row.last_test_at is not None else None,
        "version": row.version if row is not None else 0,
        "rules": {
            "modes": list(rules.MODES),
            "securities": list(rules.SECURITIES),
            "host_max": rules.HOST_MAX,
            "user_max": rules.USER_MAX,
            "password_max": rules.PASSWORD_MAX,
            "from_max": rules.FROM_MAX,
            "port_min": rules.PORT_MIN,
            "port_max": rules.PORT_MAX,
            "alert_to_max": settings.ops_alert_to_max,
        },
    }


def _alert_to(raw: list[str] | None, settings: Settings) -> list[str] | None:
    if raw is None:
        return None
    from email_validator import EmailNotValidError, validate_email

    out: list[str] = []
    for x in raw:
        addr = (x or "").strip().lower()
        if not addr:
            continue
        try:
            ok = len(addr) <= rules.FROM_MAX and rules.header_ok(addr) and validate_email(addr, check_deliverability=False).normalized.lower() == addr
        except EmailNotValidError:
            ok = False
        if not ok:
            raise AppError("request.invalid", details={"field": "alert_to", "value": addr[: rules.FROM_MAX]})
        if addr not in out:
            out.append(addr)
    if len(out) > settings.ops_alert_to_max:
        raise AppError("request.invalid", details={"field": "alert_to", "reason": "too_many", "max": settings.ops_alert_to_max})
    return out


def _check(f: MailForm) -> MailForm:
    smtp = f.mode == "smtp"
    if f.mode not in rules.MODES:
        raise _invalid("mode")
    host = (f.host or "").strip()
    if (smtp or host) and not rules.host_ok(host):
        raise _invalid("host")
    if not rules.port_ok(f.port):
        raise _invalid("port")
    if f.security not in rules.SECURITIES:
        raise _invalid("security")
    user = (f.username or "").strip()
    if len(user) > rules.USER_MAX or not rules.ascii_ok(user):
        raise _invalid("username")
    if f.password is not None and (len(f.password) > rules.PASSWORD_MAX or not rules.ascii_ok(f.password, allow_space=True)):
        raise _invalid("password")
    sender = (f.from_addr or "").strip()
    if len(sender) > rules.FROM_MAX or ((smtp or sender) and not rules.from_email(sender)):
        raise _invalid("from_addr")
    return MailForm(f.mode, host, f.port, f.security, user, f.password or None, sender, bool(f.register_notice), f.alert_to)


def _check_host(settings: Settings, f: MailForm) -> None:
    """域名现在查不到时不拦：可能是暂时的，发信时还会再查（PLAN-015-v1-C2 Q8）。"""
    if not f.host:
        return
    try:
        mailer.checked_ips(settings, mailer.MailConfig("form", f.mode, f.host, f.port, f.security, f.username, None, f.from_addr, f.register_notice))
    except mailer.MailHostBlocked as e:
        raise AppError("admin.mail_host_blocked") from e
    except (OSError, UnicodeError):
        pass


def _password_for(settings: Settings, row: MailSettings | None, f: MailForm, need: bool) -> tuple[str | None, bool]:
    """返回 (密码, 是否沿用已保存的)。"""
    if f.password:
        return f.password, False
    same = (
        row is not None
        and row.configured
        and row.password_ct is not None
        and _identity(row.host, row.port, row.security, row.username) == _identity(f.host, f.port, f.security, f.username)
    )
    if same:
        pw, bad = mailer.saved_password(settings, row, keep=True)
        if not bad:
            return pw, True
    if need:
        changed = row is not None and row.configured and row.password_ct is not None and not same
        raise AppError("admin.mail_password_required", details={"field": "password", "reason": "changed" if changed else "missing"})
    return None, False


def _lock(db: Session, version: int) -> MailSettings:
    db.execute(text("select pg_advisory_xact_lock(:k)"), {"k": _LOCK})
    row = db.get(MailSettings, 1, with_for_update=True, populate_existing=True)
    if (row.version if row is not None else 0) != version:
        raise AppError("admin.conflict")
    if row is None:  # 只在测试清空数据后出现：补建“未在后台设置”的那一行
        row = MailSettings(id=1, version=0)
        db.add(row)
        db.flush()
    return row


def save(db: Session, p: AdminPrincipal, settings: Settings, version: int, form: MailForm) -> dict:
    f = _check(form)
    alert_to = _alert_to(f.alert_to, settings)
    _check_host(settings, f)
    row = _lock(db, version)
    need = f.mode == "smtp" and bool(f.username)
    pw, kept = _password_for(settings, row, f, need)
    if f.mode == "smtp" and not f.username:
        pw = None
    if not kept:
        if pw:
            ct, nonce, ver = security.encrypt_secret(settings, mailer.PASSWORD_OWNER, mailer.PASSWORD_ID, mailer.PASSWORD_USE, pw)
            row.password_ct, row.password_nonce, row.password_key_version, row.password_mask = ct, nonce, ver, security.mask_secret(pw)
        else:
            row.password_ct = row.password_nonce = row.password_key_version = row.password_mask = None
    row.configured = True
    row.mode, row.host, row.port, row.security, row.username, row.from_addr, row.register_notice = f.mode, f.host, f.port, f.security, f.username, f.from_addr, f.register_notice
    if alert_to is not None:
        row.alert_to = alert_to
    row.version += 1
    row.updated_at, row.updated_by = utcnow(), p.admin.account
    pw_changed = bool(f.password)
    kind = "off" if f.mode == "off" else ("smtp_pw" if pw_changed else "smtp")
    audit(db, p.admin, "config_save", "mail", kind, f"{f.host}:{f.port}" if f.mode == "smtp" else None)
    db.flush()
    return view(db, settings)


def reset(db: Session, p: AdminPrincipal, settings: Settings, version: int) -> dict:
    row = _lock(db, version)
    row.configured = False
    row.mode, row.host, row.port, row.security, row.username, row.from_addr, row.register_notice = "off", "", 587, "starttls", "", "", True
    row.password_ct = row.password_nonce = row.password_key_version = row.password_mask = None
    row.version += 1
    row.updated_at, row.updated_by = utcnow(), p.admin.account
    audit(db, p.admin, "config_reset", "mail", "reset")
    db.flush()
    return view(db, settings)


def test_send(db: Session, p: AdminPrincipal, settings: Settings, form: MailForm, to: str, lang: str) -> dict:
    from email_validator import EmailNotValidError, validate_email

    try:
        to = validate_email((to or "").strip(), check_deliverability=False).normalized
    except EmailNotValidError as e:
        raise _invalid("to") from e
    f = _check(form)
    if f.mode != "smtp":
        raise _invalid("mode")
    _check_host(settings, f)
    row = db.get(MailSettings, 1)
    pw, _ = _password_for(settings, row, f, bool(f.username))
    try:
        rate_limit(db, f"mail_test:{p.admin.id}", 3600, settings.mail_test_per_admin_hour)
    except AppError as e:
        raise AppError("admin.mail_test_limited", details=e.details) from e
    cfg = mailer.MailConfig("form", "smtp", f.host, f.port, f.security, f.username, pw, f.from_addr, f.register_notice)
    now = utcnow()
    subject, body = TEST_TEXT.get(lang, TEST_TEXT["en"])
    db.commit()  # 发信可能要等十几秒，先结束事务，不占数据库连接；数据库名额仍占着（说明书 7.11 第 1 条）
    reason, code = None, None
    try:
        mailer.deliver(settings, cfg, to, subject, body.format(at=now.strftime("%Y-%m-%d %H:%M UTC"), account=p.admin.account))
    except mailer.MailFailure as e:
        reason, code = e.reason, e.code
    ok = reason is None
    db.execute(text("select pg_advisory_xact_lock(:k)"), {"k": _LOCK})
    row = db.get(MailSettings, 1, with_for_update=True, populate_existing=True)
    if row is None:  # 只在测试清空数据后出现
        row = MailSettings(id=1, version=0)
        db.add(row)
    row.last_test_ok, row.last_test_at = ok, now
    audit(db, p.admin, "config_test", "mail_test", None, to, result="ok" if ok else "failed")
    db.flush()
    return {"ok": ok, "reason": reason, "code": code, "last_test": {"ok": ok, "at": now}}
