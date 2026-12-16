"""说明书：docs/reference/api.md 第二节（改这里时同步更新）。"""

from __future__ import annotations

import hmac
import logging
import re
from dataclasses import dataclass
from datetime import timedelta
from urllib.parse import urlencode

import httpx
import jwt
from sqlalchemy import delete, func, select, text, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from vco import security
from vco.app import captcha, mailer
from vco.app import login_attempts as attempts
from vco.app.common import audit, rate_limit, rate_retry, utcnow
from vco.config import Settings
from vco.domain.catalog import UI_LANGUAGES
from vco.domain.legal import LEGAL_VERSION
from vco.errors import AppError
from vco.ids import new_id
from vco.models import (
    AuthIdentity,
    AuthSession,
    ExtensionAuthCode,
    LoginFailure,
    OAuthState,
    PasswordReset,
    RefreshToken,
    User,
)

log = logging.getLogger("vco.auth")

EXT_CODE_TTL = timedelta(seconds=60)
OAUTH_TTL = timedelta(minutes=10)
GOOGLE_BIND_COOKIE = "vco_google_state"  # 防止别人把自己发起的回调链接发给你登录（R-P2-13）
PASSWORD_CHARS = re.compile(r"^[\x21-\x7e]+$")


def normalize_email(raw: str) -> str:
    return display_email(raw).lower()


def display_email(raw: str) -> str:
    from email_validator import EmailNotValidError, validate_email

    try:
        return validate_email(raw.strip(), check_deliverability=False).normalized
    except EmailNotValidError as e:
        raise AppError("request.invalid", "邮箱格式不正确", {"field": "email"}) from e


def ui_lang(lang: str | None) -> str:
    return lang if lang in UI_LANGUAGES else "en"


def check_new_password(settings: Settings, password: str) -> None:
    if not (settings.password_min_len <= len(password) <= settings.password_max_len) or not PASSWORD_CHARS.match(password):
        raise AppError("request.invalid", "密码不符合要求", {"field": "password"})


def _limited(db: Session, key: str, window_s: int, limit: int, code: str) -> None:
    try:
        rate_limit(db, key, window_s, limit)
    except AppError as e:
        raise AppError(code, details=e.details) from e


# ---------------- 注册与密码登录 ----------------


@dataclass
class Registered:
    user: User
    email: str
    lang: str


def register(db: Session, settings: Settings, raw_email: str, password: str, captcha_id: str, captcha_answer: str, terms_version: str, lang: str | None, client_ip: str) -> Registered:
    if len(raw_email.strip()) > settings.email_max_len:
        raise AppError("request.invalid", "邮箱太长", {"field": "email"})
    shown = display_email(raw_email)
    key = shown.lower()
    check_new_password(settings, password)
    if terms_version != LEGAL_VERSION:
        raise AppError("terms.version_outdated", details={"current_version": LEGAL_VERSION})
    _limited(db, f"register_ip:{client_ip}", 3600, settings.register_per_ip_hour, "auth.register_limited")
    captcha.check(db, settings, captcha_id, captcha_answer)
    taken = db.scalars(select(AuthIdentity.id).where(AuthIdentity.provider == "email", AuthIdentity.provider_subject == key)).first()
    if taken or db.scalars(select(User.id).where(func.lower(User.email) == key)).first():
        db.commit()  # 校验码已作废
        raise AppError("auth.email_taken")
    lang = ui_lang(lang)
    now = utcnow()
    user = User(id=new_id("usr"), email=shown, preferences={"ui_language": lang}, password_hash=security.hash_password(password), terms_version=terms_version, terms_accepted_at=now)
    try:
        with db.begin_nested():  # 两个请求同时注册同一邮箱：唯一约束挡住后一个
            db.add(user)
            db.flush()
            db.add(AuthIdentity(id=new_id("idn"), user_id=user.id, provider="email", provider_subject=key, email=shown))
            db.flush()
    except IntegrityError as e:
        db.commit()
        raise AppError("auth.email_taken") from e
    audit(db, user.id, "account.create", user.id)
    audit(db, user.id, "account.terms_accept", terms_version)
    # 通知信由调用者提交后再发（ISS-111）
    return Registered(user, shown, lang)


def password_login(db: Session, settings: Settings, raw_email: str, password: str, captcha_id: str, captcha_answer: str, client_ip: str) -> User:
    if len(raw_email.strip()) > settings.email_max_len or not password or len(password) > 128:
        raise AppError("request.invalid", "邮箱或密码格式不正确")
    key = normalize_email(raw_email)
    ip_key = f"login_fail_ip:{client_ip}"
    retry = rate_retry(db, ip_key, 3600, settings.login_fail_per_ip_hour)
    if retry:
        raise AppError("auth.rate_limited", details={"retry_after_s": retry})
    captcha.check(db, settings, captcha_id, captcha_answer)
    ident = db.scalars(select(AuthIdentity).where(AuthIdentity.provider == "email", AuthIdentity.provider_subject == key)).first()
    if ident:
        # 与后台停用 / 重置排队。用按账户的锁、在锁输错记录之前取，不锁账户行：不挡同时进行的找回密码设新密码
        lock_account_sign_in(db, ident.user_id)
    user = db.get(User, ident.user_id, populate_existing=True) if ident else None
    attempt = attempts.begin(db, LoginFailure.email, key, client_ip[:64], settings.login_max_failures, settings.login_lock_s, "auth.login_locked")
    if not security.verify_password(password, user.password_hash if user else None):
        audit(db, user.id if user else None, "auth.login_password", None, "denied")
        attempt.failed(ip_key, "auth.bad_credentials")
    attempt.succeeded()
    if user.disabled_at is not None:  # 密码正确才说明已停用（F18.2 U1）
        audit(db, user.id, "auth.login_password", None, "disabled")
        db.commit()
        raise AppError("auth.account_disabled")
    audit(db, user.id, "auth.login_password", None)
    return user


# ---------------- 找回密码 ----------------


@dataclass
class ResetMail:
    reset_id: str
    to: str
    lang: str
    link: str


def _reset_hash(settings: Settings, token: str) -> str:
    return security.keyed_hash(settings, f"reset|{token}")


def request_password_reset(db: Session, settings: Settings, raw_email: str, captcha_id: str, captcha_answer: str, lang: str | None, client_ip: str) -> ResetMail | None:
    """只许报与邮箱是否存在无关的错；其余情况返回 None（调用者照样回答“已发送”），不透露邮箱是否注册。"""
    if not mailer.effective(db, settings).available:
        raise AppError("auth.reset_unavailable")
    if len(raw_email.strip()) > settings.email_max_len:
        raise AppError("request.invalid", "邮箱太长", {"field": "email"})
    key = normalize_email(raw_email)
    captcha.check(db, settings, captcha_id, captcha_answer)
    try:
        rate_limit(db, f"reset_ip:{client_ip}", 3600, settings.reset_per_ip_hour)
    except AppError:
        audit(db, None, "auth.password_reset_request", None, "limited")
        return None
    ident = db.scalars(select(AuthIdentity).where(AuthIdentity.provider == "email", AuthIdentity.provider_subject == key)).first()
    if ident is None:
        return None
    # 只锁到 FOR NO KEY UPDATE：同一账户同时申请时排队数次数，又不挡同时进行的登录新建会话
    user = db.get(User, ident.user_id, with_for_update={"key_share": True})
    if user is None:
        return None
    if user.disabled_at is not None:  # 不报错、不发信（F18.2 Q3）
        audit(db, user.id, "auth.password_reset_request", None, "disabled")
        return None
    now = utcnow()
    recent = db.scalars(select(PasswordReset.created_at).where(PasswordReset.user_id == user.id, PasswordReset.created_at > now - timedelta(hours=1))).all()
    if len(recent) >= settings.reset_email_per_hour or any(t > now - timedelta(seconds=settings.reset_email_interval_s) for t in recent):
        audit(db, user.id, "auth.password_reset_request", None, "limited")
        return None
    db.execute(update(PasswordReset).where(PasswordReset.user_id == user.id, PasswordReset.used_at.is_(None), PasswordReset.revoked_at.is_(None)).values(revoked_at=now))
    token = security.new_token(32)
    row = PasswordReset(id=new_id("pwr"), user_id=user.id, token_hash=_reset_hash(settings, token), expires_at=now + timedelta(seconds=settings.password_reset_ttl_s), created_at=now)
    db.add(row)
    audit(db, user.id, "auth.password_reset_request", row.id)
    db.commit()
    to = user.email or ident.email or key
    return ResetMail(row.id, to, ui_lang((user.preferences or {}).get("ui_language") or lang), f"{settings.web_origin}/reset-password?token={token}")


def send_reset_mail(db: Session, settings: Settings, mail: ResetMail) -> bool:
    subject, body = mailer.RESET_TEXT.get(mail.lang, mailer.RESET_TEXT["en"])
    cfg = mailer.effective(db, settings, with_password=True)
    db.commit()  # 等发信服务器时不占数据库连接
    try:
        mailer.send(db, settings, mail.to, subject, body.format(email=mail.to, link=mail.link, minutes=settings.password_reset_ttl_s // 60), cfg)
    except AppError:
        log.warning("找回密码邮件发送失败（链接已作废）reset_id=%s", mail.reset_id, exc_info=True)
        db.execute(update(PasswordReset).where(PasswordReset.id == mail.reset_id, PasswordReset.used_at.is_(None)).values(revoked_at=utcnow()))
        return False
    return True


def _valid_reset(db: Session, settings: Settings, token: str, lock: bool = False) -> PasswordReset:
    if not token or len(token) > 128:
        raise AppError("auth.reset_invalid")
    q = select(PasswordReset).where(PasswordReset.token_hash == _reset_hash(settings, token))
    row = db.scalars(q.with_for_update().execution_options(populate_existing=True) if lock else q).first()  # 加锁时重新读取，拿到别人刚写的“已用过”
    if row is None or row.used_at is not None or row.revoked_at is not None or row.expires_at <= utcnow():
        raise AppError("auth.reset_invalid")
    owner = db.get(User, row.user_id)
    if owner is None or owner.disabled_at is not None:
        raise AppError("auth.reset_invalid")
    return row


def check_password_reset(db: Session, settings: Settings, token: str) -> str:
    row = _valid_reset(db, settings, token)
    return db.get(User, row.user_id).email or ""


def confirm_password_reset(db: Session, settings: Settings, token: str, password: str) -> None:
    """加锁顺序：账户只锁到 FOR NO KEY UPDATE，不挡同时进行的登录 / 插件换码新建会话；先处理输错记录和一次性码
    （会等那些登录 / 换码做完），最后才撤销所有登录，连它们刚建的会话一起撤销。"""
    user_id = _valid_reset(db, settings, token).user_id
    db.get(User, user_id, with_for_update={"key_share": True})  # 先锁账户再锁链接（与申请时的顺序一致）；同一链接同时提交只成功一次
    row = _valid_reset(db, settings, token, lock=True)
    check_new_password(settings, password)
    user = db.get(User, row.user_id)
    now = utcnow()
    keys = db.scalars(select(AuthIdentity.provider_subject).where(AuthIdentity.user_id == user.id, AuthIdentity.provider == "email")).all()
    if keys:
        db.execute(delete(LoginFailure).where(LoginFailure.email.in_(keys)))
    # 免得改密码后又多出一个插件登录
    db.execute(update(ExtensionAuthCode).where(ExtensionAuthCode.user_id == user.id, ExtensionAuthCode.consumed_at.is_(None)).values(consumed_at=now))
    user.password_hash = security.hash_password(password)
    user.must_change_password = False
    row.used_at = now
    db.execute(update(PasswordReset).where(PasswordReset.user_id == user.id, PasswordReset.id != row.id, PasswordReset.used_at.is_(None), PasswordReset.revoked_at.is_(None)).values(revoked_at=now))
    revoke_all_sessions(db, user.id, "password_reset")
    audit(db, user.id, "auth.password_reset", row.id)


# ---------------- 网站会话 ----------------


@dataclass
class WebSession:
    token: str
    csrf: str
    session_id: str


def create_web_session(db: Session, settings: Settings, user_id: str) -> WebSession:
    token, csrf = security.new_token(), security.new_token(24)
    user = db.get(User, user_id)
    s = AuthSession(
        id=new_id("ses"),
        user_id=user_id,
        kind="web",
        token_hash=security.token_hash(token),
        csrf_hash=security.token_hash(csrf),
        expires_at=utcnow() + timedelta(seconds=settings.web_session_ttl_s),
        password_change_only=bool(user and user.must_change_password),
    )
    db.add(s)
    return WebSession(token, csrf, s.id)


@dataclass
class Principal:
    user_id: str
    session_id: str
    kind: str  # web | extension
    csrf_hash: str | None = None
    password_change_only: bool = False


def principal_from_web_token(db: Session, settings: Settings, token: str) -> Principal | None:
    s = db.scalars(select(AuthSession).where(AuthSession.token_hash == security.token_hash(token), AuthSession.kind == "web")).first()
    now = utcnow()
    if s is None or s.revoked_at is not None or s.expires_at <= now:
        return None
    # 滑动有效期：最多每小时写一次
    if (now - s.last_used_at) > timedelta(hours=1):
        s.last_used_at = now
        s.expires_at = now + timedelta(seconds=settings.web_session_ttl_s)
    return Principal(s.user_id, s.id, "web", s.csrf_hash, s.password_change_only)


def principal_from_access_token(db: Session, settings: Settings, token: str) -> Principal | None:
    claims = security.read_access_token(settings, token)
    if not claims:
        return None
    s = db.get(AuthSession, claims["sid"])
    if s is None or s.kind != "extension" or s.revoked_at is not None or s.expires_at <= utcnow() or s.user_id != claims["sub"]:
        return None
    return Principal(s.user_id, s.id, "extension")


def revoke_session(db: Session, session_id: str, reason: str) -> None:
    db.execute(
        update(AuthSession).where(AuthSession.id == session_id, AuthSession.revoked_at.is_(None)).values(revoked_at=utcnow(), revoked_reason=reason)
    )


def end_session_pair(db: Session, session_id: str, reason: str) -> None:
    """只用于用户主动退出（F04.11）：过期、刷新令牌被重复使用等技术性失效只作废自己，不走这里。"""
    s = db.get(AuthSession, session_id)
    if s is None:
        return
    revoke_session(db, s.id, reason)
    web_id = s.id if s.kind == "web" else s.parent_session_id
    if web_id is None:
        return
    db.execute(
        update(AuthSession)
        .where(
            AuthSession.user_id == s.user_id,
            AuthSession.revoked_at.is_(None),
            ((AuthSession.id == web_id) & (AuthSession.kind == "web")) | ((AuthSession.parent_session_id == web_id) & (AuthSession.kind == "extension")),
        )
        .values(revoked_at=utcnow(), revoked_reason=reason)
    )


def revoke_all_sessions(db: Session, user_id: str, reason: str) -> None:
    db.execute(
        update(AuthSession).where(AuthSession.user_id == user_id, AuthSession.revoked_at.is_(None)).values(revoked_at=utcnow(), revoked_reason=reason)
    )


_SIGN_IN_LOCK = 0x5643_F182  # 与建默认管理员的锁不在同一组


def lock_account_sign_in(db: Session, user_id: str) -> None:
    db.execute(text("select pg_advisory_xact_lock(:k, hashtext(:u))"), {"k": _SIGN_IN_LOCK, "u": user_id})


def sign_out_everywhere(db: Session, user_id: str, reason: str) -> None:
    """调用前先取 lock_account_sign_in（与密码登录排队），再锁住账户行（FOR NO KEY UPDATE，与找回密码排队）。"""
    now = utcnow()
    db.execute(update(ExtensionAuthCode).where(ExtensionAuthCode.user_id == user_id, ExtensionAuthCode.consumed_at.is_(None)).values(consumed_at=now))
    db.execute(update(PasswordReset).where(PasswordReset.user_id == user_id, PasswordReset.used_at.is_(None), PasswordReset.revoked_at.is_(None)).values(revoked_at=now))
    revoke_all_sessions(db, user_id, reason)


def change_required_password(db: Session, settings: Settings, p: Principal, password: str) -> None:
    user = db.get(User, p.user_id, with_for_update={"key_share": True}, populate_existing=True)
    if user is None:
        raise AppError("auth.required")
    # 等锁期间管理员可能又重置了一次：拿到锁后再看这份登录还在不在，不能用旧登录改掉新密码
    me = db.get(AuthSession, p.session_id, populate_existing=True)
    if me is None or me.revoked_at is not None:
        raise AppError("auth.session_expired")
    if not user.must_change_password:
        raise AppError("request.invalid", "不需要修改密码", {"field": "password", "reason": "not_required"})
    check_new_password(settings, password)
    if security.verify_password(password, user.password_hash):
        raise AppError("request.invalid", "新密码不能与管理员给的相同", {"field": "password", "reason": "same"})
    user.password_hash = security.hash_password(password)
    user.must_change_password = False
    db.execute(update(AuthSession).where(AuthSession.id == p.session_id).values(password_change_only=False))
    db.execute(
        update(AuthSession)
        .where(AuthSession.user_id == user.id, AuthSession.id != p.session_id, AuthSession.revoked_at.is_(None))
        .values(revoked_at=utcnow(), revoked_reason="password_changed")
    )
    audit(db, user.id, "auth.password_change", None)


# ---------------- 插件登录桥接（一次性码 + PKCE） ----------------


def issue_extension_code(db: Session, user_id: str, code_challenge: str, web_session_id: str) -> str:
    if not (43 <= len(code_challenge) <= 128):
        raise AppError("request.invalid", "code_challenge 格式不正确")
    code = security.new_token()
    db.add(
        ExtensionAuthCode(
            id=new_id("xac"),
            code_hash=security.token_hash(code),
            user_id=user_id,
            code_challenge=code_challenge,
            web_session_id=web_session_id,
            expires_at=utcnow() + EXT_CODE_TTL,
        )
    )
    return code


@dataclass
class ExtensionTokens:
    access_token: str
    access_expires_at: int
    refresh_token: str
    user_id: str


def _issue_refresh(db: Session, session_id: str) -> str:
    tok = security.new_token()
    db.add(RefreshToken(id=new_id("rft"), session_id=session_id, token_hash=security.token_hash(tok)))
    return tok


def exchange_extension_code(db: Session, settings: Settings, code: str, verifier: str) -> ExtensionTokens:
    row = db.scalars(select(ExtensionAuthCode).where(ExtensionAuthCode.code_hash == security.token_hash(code)).with_for_update()).first()
    now = utcnow()
    if row is None or row.consumed_at is not None or row.expires_at <= now:
        raise AppError("auth.exchange_invalid")
    if security.pkce_challenge(verifier) != row.code_challenge:
        row.consumed_at = now  # 校验失败也作废，防止反复猜测
        db.commit()
        raise AppError("auth.exchange_invalid")
    row.consumed_at = now
    owner = db.get(User, row.user_id)
    if owner is None or owner.disabled_at is not None or owner.must_change_password:
        db.commit()
        raise AppError("auth.exchange_invalid")
    # FOR SHARE：同时进行的退出等这里提交后，连同这次换出的插件登录一起作废
    web = db.get(AuthSession, row.web_session_id, with_for_update={"read": True}, populate_existing=True) if row.web_session_id else None
    if web is None or web.kind != "web" or web.revoked_at is not None or web.expires_at <= now:
        db.commit()
        raise AppError("auth.exchange_invalid")
    s = AuthSession(
        id=new_id("ses"), user_id=row.user_id, kind="extension", parent_session_id=row.web_session_id, expires_at=now + timedelta(seconds=settings.refresh_token_ttl_s)
    )
    db.add(s)
    db.flush()
    refresh = _issue_refresh(db, s.id)
    access, exp = security.issue_access_token(settings, row.user_id, s.id)
    audit(db, row.user_id, "auth.extension_login", s.id)
    return ExtensionTokens(access, exp, refresh, row.user_id)


def refresh_extension(db: Session, settings: Settings, refresh_token: str) -> ExtensionTokens:
    rt = db.scalars(select(RefreshToken).where(RefreshToken.token_hash == security.token_hash(refresh_token)).with_for_update()).first()
    if rt is None:
        raise AppError("auth.refresh_invalid")
    s = db.get(AuthSession, rt.session_id, with_for_update=True)
    now = utcnow()
    if s is None or s.revoked_at is not None or s.expires_at <= now:
        raise AppError("auth.refresh_invalid")
    owner = db.get(User, s.user_id)
    if owner is None or owner.disabled_at is not None:  # 停用时登录已全部作废，这里再挡一次
        raise AppError("auth.refresh_invalid")
    if rt.used_at is not None:
        # 用过的刷新令牌再次出现，可能被窃取：作废这份插件会话
        revoke_session(db, s.id, "refresh_reuse")
        audit(db, s.user_id, "auth.refresh_reuse", s.id, "denied")
        db.commit()
        raise AppError("auth.refresh_invalid")
    rt.used_at = now
    s.last_used_at = now
    s.expires_at = now + timedelta(seconds=settings.refresh_token_ttl_s)
    new_refresh = _issue_refresh(db, s.id)
    access, exp = security.issue_access_token(settings, s.user_id, s.id)
    return ExtensionTokens(access, exp, new_refresh, s.user_id)


def revoke_extension(db: Session, refresh_token: str) -> None:
    """已用过的旧令牌也认：退出时可能正好在换新。"""
    rt = db.scalars(select(RefreshToken).where(RefreshToken.token_hash == security.token_hash(refresh_token))).first()
    s = db.get(AuthSession, rt.session_id) if rt else None
    if s is None or s.kind != "extension":
        return
    end_session_pair(db, s.id, "logout")
    audit(db, s.user_id, "auth.logout", s.id)


# ---------------- Google ----------------


class GoogleClient:
    """测试注入模拟的 http 客户端与 JWKS。"""

    def __init__(self, settings: Settings, http: httpx.Client | None = None, jwk_client: jwt.PyJWKClient | None = None):
        self.s = settings
        self.http = http or httpx.Client(timeout=10)
        self.jwk = jwk_client or jwt.PyJWKClient(settings.google_jwks_url)

    def redirect_uri(self) -> str:
        return f"{self.s.web_origin}/api/v1/auth/google/callback"

    def auth_url(self, state: str, nonce: str, challenge: str) -> str:
        q = {
            "client_id": self.s.google_client_id,
            "redirect_uri": self.redirect_uri(),
            "response_type": "code",
            "scope": "openid email",
            "state": state,
            "nonce": nonce,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
            "prompt": "select_account",
        }
        return f"{self.s.google_auth_url}?{urlencode(q)}"

    def exchange(self, code: str, verifier: str, nonce: str) -> dict:
        try:
            r = self.http.post(
                self.s.google_token_url,
                data={
                    "code": code,
                    "client_id": self.s.google_client_id,
                    "client_secret": self.s.google_client_secret,
                    "redirect_uri": self.redirect_uri(),
                    "grant_type": "authorization_code",
                    "code_verifier": verifier,
                },
            )
        except httpx.HTTPError as e:
            raise AppError("auth.google_failed", "token 请求失败") from e
        if r.status_code != 200 or "id_token" not in r.json():
            raise AppError("auth.google_failed", f"token 响应 {r.status_code}")
        id_token = r.json()["id_token"]
        try:
            key = self.jwk.get_signing_key_from_jwt(id_token)
            claims = jwt.decode(
                id_token, key.key, algorithms=["RS256"], audience=self.s.google_client_id, options={"require": ["iss", "sub", "aud", "exp", "nonce"]}
            )
        except jwt.PyJWTError as e:
            raise AppError("auth.google_failed", "id_token 校验失败") from e
        if claims.get("iss") not in self.s.google_issuers or claims.get("nonce") != nonce:
            raise AppError("auth.google_failed", "iss/nonce 不匹配")
        if not claims.get("email") or claims.get("email_verified") is not True:
            raise AppError("auth.google_failed", "邮箱未验证")
        return claims


def safe_return_to(path: str | None) -> str:
    """只允许站内相对路径，防止开放跳转。"""
    if not path or not path.startswith("/") or path.startswith("//") or "\\" in path:
        return "/"
    return path[:500]


@dataclass
class GoogleStart:
    url: str
    state: str


def google_start(db: Session, settings: Settings, client: GoogleClient, mode: str, return_to: str | None, lang: str | None, user_id: str | None = None) -> GoogleStart:
    if not settings.google_configured:
        raise AppError("auth.google_not_configured")
    state, nonce, verifier = security.new_token(), security.new_token(16), security.new_token(48)
    db.add(
        OAuthState(
            id=security.token_hash(state),
            nonce=nonce,
            code_verifier=verifier,
            mode=mode,
            user_id=user_id,
            return_to=safe_return_to(return_to),
            ui_language=ui_lang(lang),
            expires_at=utcnow() + OAUTH_TTL,
        )
    )
    return GoogleStart(client.auth_url(state, nonce, security.pkce_challenge(verifier)), state)


@dataclass
class GoogleResult:
    user_id: str
    mode: str
    return_to: str


def google_callback(db: Session, settings: Settings, client: GoogleClient, code: str, state: str, bound: str | None) -> GoogleResult:
    """bound：本浏览器绑定 Cookie 里的 state（R-P2-13）。对不上时 state 不作废：发起的那个浏览器照常能完成。"""
    if not settings.google_configured:
        raise AppError("auth.google_not_configured")
    if not state or not bound or not hmac.compare_digest(bound.encode(), state.encode()):
        raise AppError("auth.google_failed", "不是这个浏览器发起的登录")
    st = db.get(OAuthState, security.token_hash(state or ""), with_for_update=True)
    now = utcnow()
    if st is None or st.consumed_at is not None or st.expires_at <= now:
        raise AppError("auth.google_failed", "state 无效")
    st.consumed_at = now
    db.commit()  # state 一次性，先作废再请求 Google
    claims = client.exchange(code, st.code_verifier, st.nonce)
    sub, email = claims["sub"], claims["email"].lower()
    ident = db.scalars(select(AuthIdentity).where(AuthIdentity.provider == "google", AuthIdentity.provider_subject == sub)).first()

    if st.mode == "link":
        if st.user_id is None:
            raise AppError("auth.google_failed")
        if ident and ident.user_id != st.user_id:
            raise AppError("auth.identity_in_use")
        if not ident:
            has_google = db.scalars(select(AuthIdentity).where(AuthIdentity.user_id == st.user_id, AuthIdentity.provider == "google")).first()
            if has_google:
                raise AppError("auth.identity_in_use")
            db.add(AuthIdentity(id=new_id("idn"), user_id=st.user_id, provider="google", provider_subject=sub, email=email))
            audit(db, st.user_id, "account.link_google", None)
        return GoogleResult(st.user_id, "link", st.return_to)

    if ident:
        user_id = ident.user_id
        lock_account_sign_in(db, user_id)  # 与后台停用 / 重置排队
        owner = db.get(User, user_id, populate_existing=True)
        if owner is not None and owner.disabled_at is not None:
            audit(db, user_id, "auth.login_google", None, "disabled")
            db.commit()
            raise AppError("auth.account_disabled")
    else:
        if db.scalars(select(User).where(func.lower(User.email) == email)).first():
            raise AppError("auth.account_uses_other_method", details={"method": "email"})
        user = User(id=new_id("usr"), email=email, preferences={"ui_language": st.ui_language})
        db.add(user)
        db.flush()  # 先写用户，再写引用它的身份
        db.add(AuthIdentity(id=new_id("idn"), user_id=user.id, provider="google", provider_subject=sub, email=email))
        audit(db, user.id, "account.create", user.id)
        user_id = user.id
    audit(db, user_id, "auth.login_google", None)
    return GoogleResult(user_id, "login", st.return_to)


def unlink_identity(db: Session, user_id: str, identity_id: str) -> None:
    ident = db.get(AuthIdentity, identity_id, with_for_update=True)
    if ident is None or ident.user_id != user_id:
        raise AppError("not_found")
    # 锁住该用户全部身份，避免并发解除到 0 个
    count = db.scalar(
        select(func.count()).select_from(
            select(AuthIdentity.id).where(AuthIdentity.user_id == user_id).with_for_update().subquery()
        )
    )
    if (count or 0) <= 1:
        raise AppError("auth.last_identity")
    db.delete(ident)
    audit(db, user_id, "account.unlink_identity", identity_id)
