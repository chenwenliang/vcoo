"""说明书：docs/reference/api.md 第六节、api-admin-ops.md 第七节（改这里时同步更新）。

除 PUBLIC / SIGNED_IN 两组外，每个接口都用 menu("…") 声明属于哪个菜单（tests/test_admin_perm.py 检查有没有漏）。
"""

from __future__ import annotations

import hmac
from datetime import date, datetime
from typing import Annotated, Any, Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, Query, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from vco import security
from vco.api import schemas as S
from vco.api.deps import CSRF_HEADER, UNSAFE, client_ip, settings_dep
from vco.app import admin, admin_content, admin_models, admin_usage, admin_users, captcha, dashboard, mail_settings, ops, prices, releases
from vco.app.admin import AdminPrincipal
from vco.config import Settings
from vco.db import get_db
from vco.domain import admin as rules
from vco.domain import models_catalog
from vco.domain import pricing
from vco.errors import AppError

ADMIN_SESSION_COOKIE = "vco_admin_session"
ADMIN_CSRF_COOKIE = "vco_admin_csrf"
COOKIE_PATH = "/api/v1/admin"
BACKGROUND_HEADER = "x-vco-background"

PUBLIC = {"/api/v1/admin/rules", "/api/v1/admin/captcha", "/api/v1/admin/auth/login", "/api/v1/admin/auth/logout"}
SIGNED_IN = {"/api/v1/admin/me", "/api/v1/admin/me/password", "/api/v1/admin/me/ping", "/api/v1/admin/audit/denied"}


def _origin_of(request: Request) -> str | None:
    origin = request.headers.get("origin")
    if origin:
        return origin
    ref = request.headers.get("referer")
    if ref:
        u = urlsplit(ref)
        return f"{u.scheme}://{u.netloc}" if u.scheme and u.netloc else None
    return None


def check_admin_origin(request: Request, settings: Settings = Depends(settings_dep)) -> None:
    if _origin_of(request) != settings.admin_origin:
        raise AppError("request.csrf_failed")


router = APIRouter(prefix="/admin", dependencies=[Depends(check_admin_origin)], responses={"default": {"model": S.ErrorBody, "description": "统一错误"}})


def admin_principal(request: Request, db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)) -> AdminPrincipal:
    token = request.cookies.get(ADMIN_SESSION_COOKIE)
    if not token:
        raise AppError("admin.session_expired")
    p = admin.principal_from_token(db, settings, token, background=request.method == "GET" and request.headers.get(BACKGROUND_HEADER) == "1")
    if request.method in UNSAFE:
        sent = request.headers.get(CSRF_HEADER, "")
        if not sent or not hmac.compare_digest(security.token_hash(sent), p.csrf_hash):
            raise AppError("request.csrf_failed")
    return p


def active_admin(p: AdminPrincipal = Depends(admin_principal)) -> AdminPrincipal:
    if p.admin.must_change_password:
        raise AppError("admin.password_change_required")
    return p


def menu(name: str):
    assert name in rules.MENUS

    def dep(p: AdminPrincipal = Depends(active_admin), db: Session = Depends(get_db, scope="function")) -> AdminPrincipal:
        if name not in p.menus:
            admin.refuse_menu(db, p.admin, name)
        return p

    dep.admin_menu = name  # 给检查“每个接口都声明了菜单”的测试看
    return dep


def _set_cookies(resp: Response, settings: Settings, token: str, csrf: str) -> None:
    secure = settings.admin_origin.startswith("https://")
    resp.set_cookie(ADMIN_SESSION_COOKIE, token, httponly=True, secure=secure, samesite="strict", path=COOKIE_PATH)
    resp.set_cookie(ADMIN_CSRF_COOKIE, csrf, httponly=False, secure=secure, samesite="strict", path="/")


def _clear_cookies(resp: Response) -> None:
    resp.delete_cookie(ADMIN_SESSION_COOKIE, path=COOKIE_PATH)
    resp.delete_cookie(ADMIN_CSRF_COOKIE, path="/")


# ---------------- 契约 ----------------


class AdminRules(BaseModel):
    menus: list[str]
    password_min_len: int
    password_max_len: int
    password_pattern: str
    password_forbidden: str
    account_pattern: str
    login_max_failures: int
    login_lock_minutes: int
    idle_s: int
    idle_warn_s: int
    audit_retention_days: int


class RoleRef(BaseModel):
    id: str
    name: str
    is_super: bool


class AdminMe(BaseModel):
    id: str
    account: str
    display_name: str
    roles: list[RoleRef]
    menus: list[str]
    must_change_password: bool


class AdminMeEnvelope(BaseModel):
    admin: AdminMe


class AdminOut(BaseModel):
    id: str
    account: str
    display_name: str
    roles: list[RoleRef]
    disabled: bool
    must_change_password: bool
    last_login_at: datetime | None
    created_at: datetime
    version: int


class AdminList(BaseModel):
    items: list[AdminOut]


class AdminWithPassword(BaseModel):
    admin: AdminOut
    password: str


class RoleOut(BaseModel):
    id: str
    name: str
    is_super: bool
    menus: list[str]
    admins: list[str]
    version: int
    created_at: datetime


class RoleList(BaseModel):
    items: list[RoleOut]


class AuditItem(BaseModel):
    id: int
    created_at: datetime
    admin_id: str | None
    account: str
    action: str
    target_type: str | None
    target_id: str | None
    target_label: str | None
    result: str


class AuditAdmin(BaseModel):
    id: str
    account: str


class AuditPage(BaseModel):
    items: list[AuditItem]
    total: int
    page: int
    page_size: int
    admins: list[AuditAdmin]
    actions: list[str]


class AdminLoginIn(BaseModel):
    account: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=1, max_length=128)
    captcha_id: str = Field(min_length=1, max_length=40)
    captcha_answer: str = Field(min_length=1, max_length=8)


class PasswordIn(BaseModel):
    current_password: str = Field(min_length=1, max_length=128)
    new_password: str = Field(min_length=1, max_length=128)


class DeniedIn(BaseModel):
    menu: str


class AdminCreateIn(BaseModel):
    account: str = Field(min_length=1, max_length=64)
    display_name: str = Field(default="", max_length=64)
    role_ids: list[str] = Field(max_length=50)


class AdminRolesIn(BaseModel):
    role_ids: list[str] = Field(max_length=50)
    version: int


class VersionIn(BaseModel):
    version: int


class RoleIn(BaseModel):
    name: str = Field(min_length=1, max_length=64)
    menus: list[str] = Field(max_length=len(rules.MENUS) * 2)


class RoleUpdateIn(RoleIn):
    version: int


def _me(db: Session, p: AdminPrincipal) -> dict:
    roles = admin._roles_by_admin(db).get(p.admin.id, [])
    view = admin.admin_view(p.admin, roles)
    return {"admin": {**view, "menus": list(admin.menus_of(db, p.admin.id))}}


# ---------------- 公开 ----------------


@router.get("/rules", response_model=AdminRules)
def admin_rules(settings: Settings = Depends(settings_dep)):
    """后台网站的规则（一处定义）：菜单、密码与账号规则、自动退出时间。"""
    return {
        "menus": list(rules.MENUS),
        "password_min_len": settings.admin_password_min_len,
        "password_max_len": settings.admin_password_max_len,
        "password_pattern": rules.PASSWORD_CHARS.pattern,
        "password_forbidden": rules.FORBIDDEN_PASSWORD,
        "account_pattern": rules.ACCOUNT_RE.pattern,
        "login_max_failures": settings.admin_login_max_failures,
        "login_lock_minutes": settings.admin_login_lock_s // 60,
        "idle_s": settings.admin_idle_s,
        "idle_warn_s": settings.admin_idle_warn_s,
        "audit_retention_days": settings.admin_audit_retention_days,
    }


@router.get("/captcha", response_model=S.CaptchaOut)
def admin_captcha(request: Request, db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    return captcha.create(db, settings, client_ip(request))


@router.post("/auth/login", response_model=AdminMeEnvelope)
def admin_login(body: AdminLoginIn, request: Request, response: Response, db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    r = admin.login(db, settings, body.account, body.password, body.captcha_id, body.captcha_answer, client_ip(request))
    _set_cookies(response, settings, r.token, r.csrf)
    db.flush()
    p = AdminPrincipal(r.admin, "", "", frozenset())
    return _me(db, p)


@router.post("/auth/logout", response_model=S.Ok)
def admin_logout(request: Request, response: Response, db: Session = Depends(get_db, scope="function")):
    """退出：会话已失效也照样清 Cookie、回答成功（可重复调用）。"""
    token = request.cookies.get(ADMIN_SESSION_COOKIE)
    if token:
        admin.logout(db, token)
    _clear_cookies(response)
    return {"ok": True}


# ---------------- 登录后（不按菜单） ----------------


@router.get("/me", response_model=AdminMeEnvelope)
def admin_me(p: AdminPrincipal = Depends(admin_principal), db: Session = Depends(get_db, scope="function")):
    return _me(db, p)


@router.post("/me/password", response_model=AdminMeEnvelope)
def admin_change_password(body: PasswordIn, p: AdminPrincipal = Depends(admin_principal), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    admin.change_own_password(db, settings, p, body.current_password, body.new_password)
    db.flush()
    return _me(db, p)


@router.post("/me/ping", response_model=S.Ok)
def admin_ping(p: AdminPrincipal = Depends(active_admin)):
    """“继续使用”：刷新最后操作时间（admin_principal 已做）。"""
    return {"ok": True}


@router.post("/audit/denied", response_model=S.Ok)
def admin_denied(body: DeniedIn, p: AdminPrincipal = Depends(active_admin), db: Session = Depends(get_db, scope="function")):
    """后台网站打开了没有权限的菜单页：只记“访问没有权限的菜单”这一种；其实有权限或菜单不存在就不记。"""
    if body.menu in rules.MENUS and body.menu not in p.menus:
        admin.audit(db, p.admin, "access_denied", "menu", body.menu, body.menu, result="denied")
    return {"ok": True}


# ---------------- 权限管理（菜单 perm） ----------------


@router.get("/admins", response_model=AdminList)
def admins_list(p: AdminPrincipal = Depends(menu("perm")), db: Session = Depends(get_db, scope="function")):
    return {"items": admin.list_admins(db)}


@router.post("/admins", response_model=AdminWithPassword)
def admins_create(body: AdminCreateIn, p: AdminPrincipal = Depends(menu("perm")), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    view, password = admin.create_admin(db, settings, p, body.account, body.display_name, body.role_ids)
    return {"admin": view, "password": password}


@router.put("/admins/{admin_id}/roles", response_model=AdminOut)
def admins_roles(admin_id: str, body: AdminRolesIn, p: AdminPrincipal = Depends(menu("perm")), db: Session = Depends(get_db, scope="function")):
    return admin.set_admin_roles(db, p, admin_id, body.role_ids, body.version)


@router.post("/admins/{admin_id}/reset-password", response_model=AdminWithPassword)
def admins_reset(admin_id: str, body: VersionIn, p: AdminPrincipal = Depends(menu("perm")), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    view, password = admin.reset_admin_password(db, settings, p, admin_id, body.version)
    return {"admin": view, "password": password}


@router.post("/admins/{admin_id}/disable", response_model=AdminOut)
def admins_disable(admin_id: str, body: VersionIn, p: AdminPrincipal = Depends(menu("perm")), db: Session = Depends(get_db, scope="function")):
    return admin.set_admin_disabled(db, p, admin_id, True, body.version)


@router.post("/admins/{admin_id}/enable", response_model=AdminOut)
def admins_enable(admin_id: str, body: VersionIn, p: AdminPrincipal = Depends(menu("perm")), db: Session = Depends(get_db, scope="function")):
    return admin.set_admin_disabled(db, p, admin_id, False, body.version)


@router.get("/roles", response_model=RoleList)
def roles_list(p: AdminPrincipal = Depends(menu("perm")), db: Session = Depends(get_db, scope="function")):
    return {"items": admin.list_roles(db)}


@router.post("/roles", response_model=RoleOut)
def roles_create(body: RoleIn, p: AdminPrincipal = Depends(menu("perm")), db: Session = Depends(get_db, scope="function")):
    return admin.create_role(db, p, body.name, body.menus)


@router.put("/roles/{role_id}", response_model=RoleOut)
def roles_update(role_id: str, body: RoleUpdateIn, p: AdminPrincipal = Depends(menu("perm")), db: Session = Depends(get_db, scope="function")):
    return admin.update_role(db, p, role_id, body.name, body.menus, body.version)


@router.delete("/roles/{role_id}", response_model=S.Ok)
def roles_delete(role_id: str, version: int = Query(...), p: AdminPrincipal = Depends(menu("perm")), db: Session = Depends(get_db, scope="function")):
    admin.delete_role(db, p, role_id, version)
    return {"ok": True}


# ---------------- 操作记录（菜单 audit） ----------------


@router.get("/audit", response_model=AuditPage)
def audit_list(
    admin_id: str | None = Query(None, max_length=40),
    action: str | None = Query(None, max_length=48),
    since: datetime | None = Query(None, alias="from"),
    until: datetime | None = Query(None, alias="to"),
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=admin.AUDIT_PAGE_MAX),
    p: AdminPrincipal = Depends(menu("audit")),
    db: Session = Depends(get_db, scope="function"),
):
    """时间范围由后台网站按管理员所在时区换算后传入（from 含、to 不含）。"""
    return admin.list_audit(db, admin_id, action, since, until, page, page_size)


# ---------------- 用户管理（菜单 users，F18.2） ----------------


class EndUserRow(BaseModel):
    """month_calls、month_usd 只算已确认收费（A3b 起；以前含结果不确定的调用）；可能收费、确认未收费另给"""

    id: str
    email: str
    status: Literal["active", "mustChange", "disabled"]
    created_at: datetime
    last_used_day: date | None
    subtitles: int
    shared: int
    month_calls: int
    month_usd: float | None
    month_has_unpriced: bool
    month_maybe: S.CostMaybe
    month_free: int


class EndUserPage(BaseModel):
    items: list[EndUserRow]
    total: int
    page: int
    page_size: int
    usd_to_cny: float
    last_used_since: date | None
    stats_timezone: str


class EndUserModel(BaseModel):
    purpose: str
    protocol: str
    model: str


class EndUserDetail(EndUserRow):
    first_generation_at: datetime | None
    models: list[EndUserModel]
    web_sessions: int
    extension_sessions: int
    terms_version: str | None
    country: str | None
    ui_language: str | None
    browser_language: str | None
    acquisition: dict[str, str] | None
    signup_via: str | None


class EndUserEnvelope(BaseModel):
    user: EndUserDetail
    usd_to_cny: float
    last_used_since: date | None
    stats_timezone: str


class EndUserWithPassword(EndUserEnvelope):
    password: str


def _common(db: Session, settings: Settings) -> dict:
    return {"usd_to_cny": prices.table(db).rates.get("CNY", 0.0), "last_used_since": admin_users.last_used_since(db), "stats_timezone": settings.stats_timezone}


def _one(db: Session, settings: Settings, user: dict, **extra) -> dict:
    return {"user": user, **_common(db, settings), **extra}


@router.get("/users", response_model=EndUserPage)
def users_list(
    q: str | None = Query(None, max_length=320),
    status: Literal["active", "mustChange", "disabled"] | None = Query(None),
    page: int = Query(1, ge=1),
    page_size: int = Query(15, ge=1, le=admin.AUDIT_PAGE_MAX),
    p: AdminPrincipal = Depends(menu("users")),
    db: Session = Depends(get_db, scope="function"),
    settings: Settings = Depends(settings_dep),
):
    return {**admin_users.list_users(db, settings, q, status, page, page_size), **_common(db, settings)}


@router.get("/users/{user_id}", response_model=EndUserEnvelope)
def users_detail(user_id: str, p: AdminPrincipal = Depends(menu("users")), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    return _one(db, settings, admin_users.user_detail(db, settings, user_id))


@router.post("/users/{user_id}/disable", response_model=EndUserEnvelope)
def users_disable(user_id: str, p: AdminPrincipal = Depends(menu("users")), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    return _one(db, settings, admin_users.disable_user(db, settings, p, user_id))


@router.post("/users/{user_id}/enable", response_model=EndUserEnvelope)
def users_enable(user_id: str, p: AdminPrincipal = Depends(menu("users")), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    return _one(db, settings, admin_users.enable_user(db, settings, p, user_id))


@router.post("/users/{user_id}/reset-password", response_model=EndUserWithPassword)
def users_reset(user_id: str, p: AdminPrincipal = Depends(menu("users")), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    view, password = admin_users.reset_user_password(db, settings, p, user_id)
    return _one(db, settings, view, password=password)


# ---------------- 内容管理（菜单 content，F18.3） ----------------


class ContentVideo(BaseModel):
    id: str
    platform: str
    canonical_url: str
    title: str
    cover_url: str | None
    duration_ms: int | None


class ContentVideoRow(BaseModel):
    video: ContentVideo
    versions: int
    version_ids: list[str]
    complete: bool
    updated_at: datetime
    public_at: datetime | None


class ContentVideoPage(BaseModel):
    items: list[ContentVideoRow]
    total: int
    page: int
    page_size: int
    owner_email: str | None
    delete_max: int


class ContentPublicStats(BaseModel):
    total: int
    videos: int
    week: int
    month: int
    loads: int
    loads_since: date | None
    stats_timezone: str


class ContentVersion(BaseModel):
    id: str
    video_id: str
    source_language: str
    detected_source_language: str | None
    target_language: str
    owner_id: str | None
    owner_email: str | None
    kind: Literal["private", "shared", "public"]
    status: str
    percent: int | None
    loads: int
    updated_at: datetime
    public_at: datetime | None
    created_at: datetime


class ContentVideoDetail(BaseModel):
    video: ContentVideo
    versions: list[ContentVersion]
    total: int
    page: int
    page_size: int
    loads_since: date | None


class ContentVersionDetail(BaseModel):
    video: ContentVideo
    version: ContentVersion
    lines: int
    loads_since: date | None


class ContentLine(BaseModel):
    start_ms: int
    end_ms: int
    source_text: str
    target_text: str


class ContentLines(BaseModel):
    lines: list[ContentLine]
    offset: int
    total: int


class ContentDeleteIn(BaseModel):
    ids: list[Annotated[str, Field(max_length=40)]] = Field(min_length=1, max_length=1000)  # 份数上限另按 admin_content_delete_max


class ContentDeleteOut(BaseModel):
    deleted: int
    missing: int


@router.get("/content/videos", response_model=ContentVideoPage)
def content_videos(
    tab: Literal["all", "public"] = Query("all"),
    q: str | None = Query(None, max_length=100),
    kind: Literal["private", "shared", "public"] | None = Query(None),
    done: Literal["complete", "partial"] | None = Query(None),
    owner: str | None = Query(None, max_length=40),
    page: int = Query(1, ge=1),
    page_size: int = Query(15, ge=1, le=admin.AUDIT_PAGE_MAX),
    p: AdminPrincipal = Depends(menu("content")),
    db: Session = Depends(get_db, scope="function"),
    settings: Settings = Depends(settings_dep),
):
    return {**admin_content.list_videos(db, tab, q, kind, done, owner, page, page_size), "delete_max": settings.admin_content_delete_max}


@router.get("/content/public-stats", response_model=ContentPublicStats)
def content_public_stats(p: AdminPrincipal = Depends(menu("content")), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    return {**admin_content.public_stats(db, settings), "loads_since": admin_content.loads_since(db), "stats_timezone": settings.stats_timezone}


@router.get("/content/videos/{video_id}", response_model=ContentVideoDetail)
def content_video(
    video_id: str,
    page: int = Query(1, ge=1),
    page_size: int = Query(15, ge=1, le=admin.AUDIT_PAGE_MAX),
    p: AdminPrincipal = Depends(menu("content")),
    db: Session = Depends(get_db, scope="function"),
):
    return {**admin_content.video_detail(db, video_id, page, page_size), "loads_since": admin_content.loads_since(db)}


@router.get("/content/versions/{version_id}", response_model=ContentVersionDetail)
def content_version(version_id: str, p: AdminPrincipal = Depends(menu("content")), db: Session = Depends(get_db, scope="function")):
    return {**admin_content.version_detail(db, p, version_id), "loads_since": admin_content.loads_since(db)}


@router.get("/content/versions/{version_id}/lines", response_model=ContentLines)
def content_lines(version_id: str, offset: int = Query(0, ge=0), p: AdminPrincipal = Depends(menu("content")), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    return admin_content.version_lines(db, settings, version_id, offset)


@router.post("/content/delete", response_model=ContentDeleteOut)
def content_delete(body: ContentDeleteIn, p: AdminPrincipal = Depends(menu("content")), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    return admin_content.delete_versions(db, settings, p, body.ids)


# ---------------- 模型管理（菜单 models，F18.4） ----------------


class ModelOptionOut(BaseModel):
    id: str
    purpose: Literal["translation", "asr"]
    protocol: str
    model: str
    endpoint: str | None
    tag: Literal["recommended", "usable"] | None
    hint_zh: str | None
    hint_en: str | None
    hint_ja: str | None
    position: int
    is_default: bool
    enabled: bool
    locked: bool
    version: int
    updated_at: datetime


class ModelOptionPage(BaseModel):
    items: list[ModelOptionOut]
    protocols: dict[str, list[str]]
    endpoints: dict[str, str]
    addable: dict[str, list[str]]
    model_pattern: str
    model_max_len: int
    hint_max_len: int
    user_settings_url: str


class ModelOptionMoved(BaseModel):
    items: list[ModelOptionOut]


class ModelOptionIn(BaseModel):
    purpose: Literal["translation", "asr"]
    protocol: str = Field(max_length=32)
    model: str = Field(max_length=200)  # 格式与长度在 models_catalog 检查，回答带 details.field
    endpoint: str | None = Field(default=None, max_length=1024)
    tag: Literal["recommended", "usable"] | None = None
    hint_zh: str | None = Field(default=None, max_length=2000)
    hint_en: str | None = Field(default=None, max_length=2000)
    hint_ja: str | None = Field(default=None, max_length=2000)
    is_default: bool = False
    enabled: bool = True


class ModelOptionUpdateIn(ModelOptionIn):
    version: int


class ModelEnabledIn(BaseModel):
    enabled: bool
    version: int


class ModelMoveIn(BaseModel):
    direction: Literal[-1, 1]
    version: int
    neighbor_id: str = Field(max_length=40)
    neighbor_version: int


def _hints(body: ModelOptionIn) -> dict[str, str | None]:
    return {"zh": body.hint_zh, "en": body.hint_en, "ja": body.hint_ja}


@router.get("/models", response_model=ModelOptionPage)
def models_list(p: AdminPrincipal = Depends(menu("models")), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    return {
        "items": admin_models.list_options(db),
        **admin_models.catalog(),
        "addable": {p: models_catalog.addable_protocols(p) for p in models_catalog.PURPOSES},
        "model_pattern": models_catalog.MODEL_RE.pattern,
        "model_max_len": models_catalog.MODEL_MAX,
        "hint_max_len": models_catalog.HINT_MAX,
        "user_settings_url": f"{settings.web_origin}/settings/translation",
    }


@router.post("/models", response_model=ModelOptionOut)
def models_create(body: ModelOptionIn, p: AdminPrincipal = Depends(menu("models")), db: Session = Depends(get_db, scope="function")):
    return admin_models.create_option(db, p, body.purpose, body.protocol, body.model, body.endpoint, body.tag, _hints(body), body.is_default, body.enabled)


@router.put("/models/{option_id}", response_model=ModelOptionOut)
def models_update(option_id: str, body: ModelOptionUpdateIn, p: AdminPrincipal = Depends(menu("models")), db: Session = Depends(get_db, scope="function")):
    return admin_models.update_option(db, p, option_id, body.protocol, body.model, body.endpoint, body.tag, _hints(body), body.is_default, body.enabled, body.version)


@router.post("/models/{option_id}/enabled", response_model=ModelOptionOut)
def models_enabled(option_id: str, body: ModelEnabledIn, p: AdminPrincipal = Depends(menu("models")), db: Session = Depends(get_db, scope="function")):
    return admin_models.set_enabled(db, p, option_id, body.enabled, body.version)


@router.post("/models/{option_id}/move", response_model=ModelOptionMoved)
def models_move(option_id: str, body: ModelMoveIn, p: AdminPrincipal = Depends(menu("models")), db: Session = Depends(get_db, scope="function")):
    return {"items": admin_models.move_option(db, p, option_id, body.direction, body.version, body.neighbor_id, body.neighbor_version)}


# ---------------- 用量与费用（菜单 usage，F18.5） ----------------


class AdminUsageTotal(BaseModel):
    """calls、用量、usd 只算已确认收费（A3b 起；以前含结果不确定的调用）；可能收费、确认未收费另给"""

    calls: int
    tokens_in: int
    tokens_out: int
    audio_ms: int
    usd: float | None
    has_unpriced: bool
    maybe: S.CostMaybe
    free: int


class AdminUsageRow(AdminUsageTotal):
    key: str
    label: str
    purpose: Literal["translate", "asr"] | None
    model: str | None
    provider: str | None
    host: str | None
    self_hosted: bool


class AdminUsageReport(BaseModel):
    days: int
    by: Literal["day", "user", "model"]
    first_day: date
    last_day: date
    stats_timezone: str
    usd_to_cny: float
    rates_date: str
    total: AdminUsageTotal
    rows: list[AdminUsageRow]
    page: int
    pages: int
    row_count: int


class PriceVals(BaseModel):
    usd_in: float | None
    usd_out: float | None
    usd_minute: float | None


class PriceCurrent(PriceVals):
    min_seconds: float
    start: date | None
    source: Literal["official", "manual"]
    updated_at: datetime


class PriceNext(PriceVals):
    start: date


class PriceItem(BaseModel):
    id: str
    purpose: Literal["translate", "asr"]
    model: str
    current: PriceCurrent
    next: PriceNext | None


class PriceProviderOut(BaseModel):
    id: str
    name: str
    source_url: str
    fetchable: bool
    prices: list[PriceItem]


class PriceRates(BaseModel):
    usd_to: dict[str, float]
    date: date
    source: str | None


class PriceTable(BaseModel):
    version: int
    rates: PriceRates
    providers: list[PriceProviderOut]


class PriceTableMeta(PriceTable):
    model_pattern: str
    model_max_len: int
    price_max: float
    min_seconds_max: float


class PriceValsIn(BaseModel):
    usd_in: float | None = None
    usd_out: float | None = None
    usd_minute: float | None = None
    min_seconds: float | None = None


class PriceEditIn(PriceValsIn):
    version: int
    next: PriceValsIn | None = None


class PriceAddIn(PriceValsIn):
    version: int
    provider_id: str = Field(max_length=40)
    purpose: Literal["translate", "asr"]
    model: str = Field(max_length=200)  # 格式与长度按模型管理同一规则检查，回答带 details.field


class RatesIn(BaseModel):
    version: int
    cny: float
    jpy: float
    date: date


class PriceFetchRow(BaseModel):
    price_id: str
    provider: str
    purpose: Literal["translate", "asr"]
    model: str
    now: PriceVals
    official: PriceVals
    next_now: PriceNext | None
    next_official: PriceNext | None
    odd: bool


class PriceNotFound(BaseModel):
    provider: str
    model: str


class PriceFetchOut(BaseModel):
    version: int
    token: str
    rows: list[PriceFetchRow]
    failed: list[str]
    not_found: list[PriceNotFound]
    unchanged: int
    all_failed: bool


class PriceApplyIn(BaseModel):
    version: int
    token: str = Field(max_length=200_000)
    price_ids: list[str] = Field(max_length=500)


def _price_table(db: Session) -> dict:
    return {**prices.admin_view(db), "model_pattern": models_catalog.MODEL_RE.pattern, "model_max_len": models_catalog.MODEL_MAX, "price_max": pricing.PRICE_MAX, "min_seconds_max": pricing.MIN_SECONDS_MAX}


def _vals(body: PriceValsIn) -> dict:
    return {"usd_in": body.usd_in, "usd_out": body.usd_out, "usd_minute": body.usd_minute, "min_seconds": body.min_seconds}


@router.get("/usage/report", response_model=AdminUsageReport)
def usage_report(
    days: int = Query(30),
    by: Literal["day", "user", "model"] = Query("day"),
    page: int = Query(1, ge=1),
    p: AdminPrincipal = Depends(menu("usage")),
    db: Session = Depends(get_db, scope="function"),
    settings: Settings = Depends(settings_dep),
):
    if days not in admin_usage.RANGES:
        raise AppError("request.invalid", details={"field": "days"})
    return admin_usage.report(db, settings, days, by, page)


@router.get("/prices", response_model=PriceTableMeta)
def prices_list(p: AdminPrincipal = Depends(menu("usage")), db: Session = Depends(get_db, scope="function")):
    return _price_table(db)


@router.put("/prices/rates", response_model=PriceTable)
def prices_rates(body: RatesIn, p: AdminPrincipal = Depends(menu("usage")), db: Session = Depends(get_db, scope="function")):
    return prices.save_rates(db, p, body.version, {"CNY": body.cny, "JPY": body.jpy}, body.date)


@router.post("/prices/fetch", response_model=PriceFetchOut)
def prices_fetch(p: AdminPrincipal = Depends(menu("usage")), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    return prices.fetch(db, settings)


@router.post("/prices/apply", response_model=PriceTable)
def prices_apply(body: PriceApplyIn, p: AdminPrincipal = Depends(menu("usage")), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    return prices.apply(db, p, settings, body.version, body.token, body.price_ids)


@router.post("/prices", response_model=PriceTable)
def prices_add(body: PriceAddIn, p: AdminPrincipal = Depends(menu("usage")), db: Session = Depends(get_db, scope="function")):
    return prices.add_price(db, p, body.version, body.provider_id, body.purpose, body.model, _vals(body))


@router.put("/prices/{price_id}", response_model=PriceTable)
def prices_edit(price_id: str, body: PriceEditIn, p: AdminPrincipal = Depends(menu("usage")), db: Session = Depends(get_db, scope="function")):
    return prices.edit_price(db, p, price_id, body.version, _vals(body), _vals(body.next) if body.next else None)


@router.delete("/prices/{price_id}", response_model=PriceTable)
def prices_delete(price_id: str, version: int = Query(...), p: AdminPrincipal = Depends(menu("usage")), db: Session = Depends(get_db, scope="function")):
    return prices.delete_price(db, p, price_id, version)


# ---------------- 配置管理 · 发信（菜单 config，F18.6） ----------------


class MailRules(BaseModel):
    modes: list[str]
    securities: list[str]
    host_max: int
    user_max: int
    password_max: int
    from_max: int
    port_min: int
    port_max: int
    alert_to_max: int


class MailLastTest(BaseModel):
    ok: bool | None
    at: datetime


class MailSettingsOut(BaseModel):
    source: Literal["admin", "env"]
    status: Literal["ok", "off", "incomplete", "dev_outbox", "password_unreadable"]
    mode: Literal["smtp", "off"] | None
    host: str
    port: int
    security: Literal["starttls", "ssl", "none"]
    username: str
    password_mask: str | None  # 安全：从不返回密码原文
    from_addr: str
    register_notice: bool
    alert_to: list[str]
    last_test: MailLastTest | None
    version: int
    rules: MailRules


class MailFormIn(BaseModel):
    mode: Literal["smtp", "off"]
    host: str = Field(default="", max_length=1024)
    port: int = 587
    security: Literal["starttls", "ssl", "none"] = "starttls"
    username: str = Field(default="", max_length=1024)
    password: str | None = Field(default=None, max_length=1024)
    from_addr: str = Field(default="", max_length=1024)
    register_notice: bool = True
    alert_to: list[Annotated[str, Field(max_length=1024)]] | None = Field(default=None, max_length=100)

    def form(self) -> mail_settings.MailForm:
        return mail_settings.MailForm(self.mode, self.host, self.port, self.security, self.username, self.password, self.from_addr, self.register_notice, self.alert_to)


class MailSaveIn(MailFormIn):
    version: int


class MailTestIn(MailFormIn):
    to: str = Field(max_length=320)
    lang: Literal["zh", "en"] = "zh"


class MailTestOut(BaseModel):
    ok: bool
    reason: str | None
    code: int | None
    last_test: MailLastTest


@router.get("/config/mail", response_model=MailSettingsOut)
def mail_get(p: AdminPrincipal = Depends(menu("config")), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    return mail_settings.view(db, settings)


@router.put("/config/mail", response_model=MailSettingsOut)
def mail_save(body: MailSaveIn, p: AdminPrincipal = Depends(menu("config")), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    return mail_settings.save(db, p, settings, body.version, body.form())


@router.delete("/config/mail", response_model=MailSettingsOut)
def mail_reset(version: int = Query(...), p: AdminPrincipal = Depends(menu("config")), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    """改回用服务器配置文件（Q3）。"""
    return mail_settings.reset(db, p, settings, version)


@router.post("/config/mail/test", response_model=MailTestOut)
def mail_test(body: MailTestIn, p: AdminPrincipal = Depends(menu("config")), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    """发一封测试信（用页面上填的设置，没保存的也算；不保存设置）。"""
    return mail_settings.test_send(db, p, settings, body.form(), body.to, body.lang)


# ---------------- 运行状态（菜单 ops，ISS-181 S4） ----------------


class OpsStat(BaseModel):
    n: int
    p50: float | None
    p95: float | None
    p99: float | None


class OpsSlow(OpsStat):
    ep: str


class OpsWindow(BaseModel):
    queue: OpsStat
    kinds: dict[str, OpsStat]
    api: OpsStat
    push: OpsStat
    slow: list[OpsSlow]


class OpsInflight(BaseModel):
    n: float
    max: float
    cap: int


class OpsWorkerInflight(BaseModel):
    n: float
    cap: int


class OpsWorker(BaseModel):
    id: str
    host: str
    ago_s: float
    state: Literal["ok", "bad", "replaced"]
    inflight: OpsWorkerInflight | None


class OpsWorkers(BaseModel):
    state: Literal["ok", "bad", "none"]
    ago_s: float | None
    every_s: float
    dead_s: float
    workers: list[OpsWorker]


class OpsAlertOut(BaseModel):
    id: int
    key: str
    level: Literal["warn", "alarm"]
    peak_level: Literal["warn", "alarm"]
    started_at: datetime
    ended_at: datetime | None
    value: dict[str, Any]
    peak: dict[str, Any]
    mail: dict[str, Any]


class OpsSeries(BaseModel):
    labels: list[str]
    q95: list[float | None]
    q99: list[float | None]
    api: list[float | None]
    push: list[float | None]
    inflight: list[float | None]
    cap: list[int | None]
    audio: list[int]


class OpsAudioDay(BaseModel):
    day: str
    opus: int
    wav: int


class OpsRules(BaseModel):
    window_s: int
    min_samples: int
    queue95: list[float]
    queue99: list[float]
    api95: list[float]
    push95: list[float]
    inflight_warn_pct: int
    record_miss_min: int
    mail_gap_s: int
    every_s: float
    dead_s: float
    per_worker: int
    usd_per_gb: float
    refresh_s: int
    timezone: str
    slow_top_n: int


class OpsOut(BaseModel):
    now: datetime
    end: datetime
    has_data: bool
    window: OpsWindow
    inflight: OpsInflight
    workers: OpsWorkers
    levels: dict[str, Literal["warn", "alarm"]]
    alerts: list[OpsAlertOut]
    history: list[OpsAlertOut]
    recipients: int
    series: OpsSeries
    audio_days: list[OpsAudioDay]
    rules: OpsRules


class OpsBannerOut(BaseModel):
    alerts: list[OpsAlertOut]
    refresh_s: int
    record_miss_min: int


@router.get("/ops", response_model=OpsOut)
def ops_get(range_: Literal["1h", "24h", "7d"] = Query("1h", alias="range"), p: AdminPrincipal = Depends(menu("ops")),
            db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    """运行状态页（D6）：此刻（最近 ops_window_s）、趋势、各表、告警。只读，不记审计（与看板一致）"""
    return ops.page(db, settings, range_)


@router.get("/ops/alerts", response_model=OpsBannerOut)
def ops_alerts(p: AdminPrincipal = Depends(menu("ops")), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    """所有后台页面顶部的提示条（D4）：只有未恢复的告警；没有“运行状态”权限的管理员不调用（403）"""
    return ops.banner(db, settings)


# ---------------- 发布管理（菜单 release，F18.7） ----------------


class ReleaseRules(BaseModel):
    max_mb: int
    notes_max: int
    pending_hours: int


class ReleaseOut(BaseModel):
    version: str
    date: str
    size_bytes: int
    sha256: str
    downloads: int
    notes: dict[str, str]
    current: bool
    published_by: str | None


class ReleasePage(BaseModel):
    current: ReleaseOut | None
    current_file_ok: bool
    history: list[ReleaseOut]
    version: int
    rules: ReleaseRules


class ReleaseUploadOut(BaseModel):
    upload_id: str
    version: str
    size_bytes: int
    sha256: str
    current_version: str | None


class ReleaseNotesIn(BaseModel):
    zh: str = Field(default="", max_length=2000)
    en: str = Field(default="", max_length=2000)
    ja: str = Field(default="", max_length=2000)


class ReleasePublishIn(BaseModel):
    notes: ReleaseNotesIn
    version: int


@router.get("/release", response_model=ReleasePage)
def release_get(p: AdminPrincipal = Depends(menu("release")), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    return releases.view(db, settings)


@router.post("/release/upload", response_model=ReleaseUploadOut, openapi_extra={"requestBody": {"required": True, "content": {"application/zip": {"schema": {"type": "string", "format": "binary"}}}}})
async def release_upload(request: Request, p: AdminPrincipal = Depends(menu("release")), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    """上传安装包并检查（请求体就是 zip 内容）。最多读到上限多 1 字节，超了按“安装包太大”说明，不往下读。"""
    limit = settings.release_upload_max_mb * 1024 * 1024
    buf = bytearray()
    async for chunk in request.stream():
        buf.extend(chunk)
        if len(buf) > limit:
            raise AppError("admin.release_invalid", details={"reason": "too_large"})
    return await run_in_threadpool(releases.upload, db, p, settings, bytes(buf))


@router.post("/release/uploads/{upload_id}/publish", response_model=ReleasePage)
def release_publish(upload_id: str, body: ReleasePublishIn, p: AdminPrincipal = Depends(menu("release")), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    return releases.publish(db, p, settings, upload_id, body.notes.model_dump(), body.version)


@router.delete("/release/uploads/{upload_id}", response_model=S.Ok)
def release_cancel(upload_id: str, p: AdminPrincipal = Depends(menu("release")), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    releases.cancel(db, p, settings, upload_id)
    return {"ok": True}


@router.post("/release/versions/{target}/rollback", response_model=ReleasePage)
def release_rollback(target: str, body: VersionIn, p: AdminPrincipal = Depends(menu("release")), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    return releases.rollback(db, p, settings, target, body.version)


# ---------------- 数据看板（菜单 dashboard，F18.8） ----------------


class DashCell(BaseModel):
    st: Literal["none", "zero", "na", "wait", "small", "ok"]
    v: float | None
    delta: dict[str, Any] | None
    notes: list[dict[str, Any]]
    has_delta: bool = False
    r: dict[str, Any] | None = None


class DashMeta(BaseModel):
    rec_start: date
    rec_days: int
    yesterday: date
    small_n: int
    top_n: int
    ranges: list[int]
    presets: list[int]
    max_span: int
    timezone: str
    build_at: str
    usd_to_cny: float
    defs: dict[str, dict[str, Any]]


class WorkerStatus(BaseModel):
    state: Literal["ok", "bad", "none"]
    ago_s: float | None
    every_s: float
    dead_s: float


class DashboardOut(BaseModel):
    kind: Literal["dashboard"]
    days: int
    cur: list[date]
    prev: list[date]
    dates: list[date]
    prev_dates: list[date]
    cover_cur: str
    cover_prev: str
    tiles: dict[str, DashCell]
    series: dict[str, list[list[int | None]]]
    funnel: list[list[Any]] | None
    cohorts: list[dict[str, Any]]
    dist: dict[str, Any]
    meta: DashMeta
    options: dict[str, list[str]]
    worker: WorkerStatus


class MetricDetailOut(BaseModel):
    model_config = {"populate_by_name": True}
    kind: Literal["detail"]
    id: str
    type: Literal["count", "rate", "dist", "time", "retention"]
    from_: date = Field(alias="from")
    to: date
    gran: Literal["day", "week", "month"]
    summary: DashCell
    prev: list[date]
    cover_cur: str
    cover_prev: str
    m10: dict[str, Any] | None = None
    trend: list[dict[str, Any]] | None = None
    trend_prev: list[dict[str, Any]] | None = None
    compose: list[dict[str, Any]] | None = None
    compose_tab: str | None = None
    groups: list[dict[str, Any]] | None = None
    groups_tab: str | None = None
    reasons: list[dict[str, Any]] | None = None
    rank: list[dict[str, Any]] | None = None
    rank_tab: str | None = None
    rank_wait: dict[str, Any] | None = None
    matrix: dict[str, float] | None = None
    bins: dict[str, Any] | None = None
    models: list[dict[str, Any]] | None = None
    cohort: list[dict[str, Any]] | None = None
    aha_weekly: list[dict[str, Any]] | None = None
    loads: list[dict[str, Any]] | None = None
    spark_gran: str | None = None
    meta: DashMeta
    options: dict[str, list[str]]


FilterQ = Annotated[str | None, Query(max_length=255)]


@router.get("/dashboard", response_model=DashboardOut)
def dashboard_get(
    days: int = Query(30),
    country: FilterQ = None,
    pair: FilterQ = None,
    platform: FilterQ = None,
    p: AdminPrincipal = Depends(menu("dashboard")),
    db: Session = Depends(get_db, scope="function"),
    settings: Settings = Depends(settings_dep),
):
    """看板首页：最近 7 / 30 / 90 天到昨天（第三之三节）。不筛选时用每天定时算好的（第十二节）；带一个筛选的常用值每天定时也多算好（C6 Q10），
    其余带筛选的现算并保存当天。处理程序状态每次现读。"""
    if days not in settings.dashboard_ranges:
        raise AppError("request.invalid", details={"field": "days"})
    f = {"country": country, "pair": pair, "platform": platform}
    for k, v in f.items():
        if v and not dashboard.value_ok(k, v):
            raise AppError("request.invalid", details={"field": k})
    plain = not any(f.values())
    out = dashboard.cached(db, settings, dashboard.home_key(days, f), lambda data: dashboard.dashboard(data, days, f), scheduled=plain)
    return {**out, "worker": dashboard.worker_status(db, settings)}


@router.get("/dashboard/metric/{metric_id}", response_model=MetricDetailOut, response_model_exclude_none=True)
def dashboard_metric(
    metric_id: str,
    from_: date | None = Query(None, alias="from"),
    to: date | None = Query(None),
    gran: Literal["day", "week", "month"] | None = Query(None),
    country: FilterQ = None,
    pair: FilterQ = None,
    platform: FilterQ = None,
    source: FilterQ = None,
    model: FilterQ = None,
    channel: FilterQ = None,
    entry: FilterQ = None,
    dim: FilterQ = None,
    val: FilterQ = None,
    tab: FilterQ = None,
    p: AdminPrincipal = Depends(menu("dashboard")),
    db: Session = Depends(get_db, scope="function"),
    settings: Settings = Depends(settings_dep),
):
    """指标详情页（第十节、第十一节）：到昨天为止，最长 dashboard_max_span_days 天。
    默认画面（最近 30 天、不筛选、默认粒度与页签）用每天定时算好的（第十二节）；最近 7 / 90 / 180 天（不筛选）每天定时也多算好（C6 Q10）；
    其余现算并保存当天。"""
    params = dashboard.check_detail(settings, metric_id, from_, to, gran, {"country": country, "pair": pair, "platform": platform, "source": source, "model": model, "channel": channel, "entry": entry}, dim, val, tab)
    key, plain = dashboard.detail_key(settings, metric_id, params)
    return dashboard.cached(db, settings, key, lambda data: dashboard.detail(data, metric_id, params), scheduled=plain)

