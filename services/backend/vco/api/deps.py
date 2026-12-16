"""说明书：docs/reference/api.md 1.3（改这里时同步更新）。"""

from __future__ import annotations

import hmac

from fastapi import Depends, Request
from sqlalchemy.orm import Session

from vco import security
from vco.app.auth import Principal, principal_from_access_token, principal_from_web_token
from vco.config import Settings, get_settings
from vco.db import get_db
from vco.errors import AppError

SESSION_COOKIE = "vco_session"
CSRF_COOKIE = "vco_csrf"
CSRF_HEADER = "x-vco-csrf"
UNSAFE = {"POST", "PUT", "PATCH", "DELETE"}


def settings_dep() -> Settings:
    return get_settings()


def check_origin(request: Request, settings: Settings) -> None:
    origin = request.headers.get("origin")
    if origin and origin not in {settings.web_origin, *settings.extension_origins}:
        raise AppError("request.csrf_failed")


def optional_principal(request: Request, db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)) -> Principal | None:
    auth = request.headers.get("authorization", "")
    if auth.lower().startswith("bearer "):
        p = principal_from_access_token(db, settings, auth[7:].strip())
        if p is None:
            raise AppError("auth.session_expired")
        return p
    token = request.cookies.get(SESSION_COOKIE)
    if not token:
        return None
    p = principal_from_web_token(db, settings, token)
    if p is None:
        raise AppError("auth.session_expired")
    if request.method in UNSAFE:
        check_origin(request, settings)
        sent = request.headers.get(CSRF_HEADER, "")
        if not sent or not p.csrf_hash or not hmac.compare_digest(security.token_hash(sent), p.csrf_hash):
            raise AppError("request.csrf_failed")
    return p


def signed_in(p: Principal | None = Depends(optional_principal)) -> Principal:
    """含“只能改密码”的登录：只给看自己、改密码用。"""
    if p is None:
        raise AppError("auth.required")
    return p


def principal(p: Principal = Depends(signed_in)) -> Principal:
    if p.password_change_only:
        raise AppError("auth.password_change_required")
    return p


def web_principal(p: Principal = Depends(principal)) -> Principal:
    if p.kind != "web":
        raise AppError("auth.required", "仅网站会话可用")
    return p


def client_ip(request: Request) -> str:
    return request.client.host if request.client else "unknown"
