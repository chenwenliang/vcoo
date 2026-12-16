"""说明书：docs/reference/api.md、errors.md（改这里时同步更新）。"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import threading
import time
import uuid
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from typing import Any, Literal

import anyio
from fastapi import APIRouter, BackgroundTasks, Depends, FastAPI, Header, Query, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, RedirectResponse, StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from vco.adapters import asr
from vco.adapters import http_call
from vco.adapters.http_call import MAX_ATTEMPTS
from vco.adapters.models import TEST_TIMEOUT_S, default_http, probe_seconds
from vco.domain import ops
from vco.domain.endpoints import ALLOWED_PORTS
from vco.domain.audio_rules import SAMPLE_RATE
from vco.api.deps import CSRF_COOKIE, SESSION_COOKIE, check_origin, client_ip, optional_principal, principal, settings_dep, signed_in, web_principal
from vco.api import schemas as S
from vco.api.sse import Notifier, event_stream
from vco.api import admin as admin_api
from vco.api import ops_record, timing
from vco.app import account, admin, admin_models, audio, auth, captcha, dashboard, deletion, jobs, library, mailer, prices, profiles, releases, saved, sharing, source_track, stats, videos
from vco.app.auth import GoogleClient, Principal
from vco.app.common import audit, rate_limit, utcnow
from vco.config import Settings, fake_model_provider, get_settings
from vco.db import check_capacity, gate_of, get_db, retry_deadlock_once, session_scope
from vco.domain.jobs import TERMINAL
from vco.domain.catalog import COMMON_LANGUAGES, CUSTOM_DOMAIN_MAX, DOMAINS, RTL_LANGUAGES
from vco.domain.legal import LEGAL_EFFECTIVE_DATE, LEGAL_VERSION
from vco.errors import AppError
from vco.models import DevOutbox, Job, ServiceMode, SubtitleVersion

log = logging.getLogger("vco.api")


# ---------------- 应用与错误处理 ----------------


@asynccontextmanager
async def lifespan(app: FastAPI):
    http_call.check_guard()  # PLAN-015-v1-B2
    settings = get_settings()
    check_capacity(settings)  # ISS-184，PLAN-025-v4-S2 D1
    anyio.to_thread.current_default_thread_limiter().total_tokens = settings.api_threads
    with session_scope() as db:
        prices.table(db)  # 参考价格表（F18.5 起在数据库）读不出来或内容不对时启动就报错（F10.9），不会到详情页才发现
        admin.ensure_bootstrap(db, get_settings())  # 管理后台（F18.1）：没有管理员时建默认 admin
    app.state.notifier = Notifier(get_settings())
    app.state.notifier.start()
    sampler = asyncio.create_task(timing.sample_loop(settings.api_timing_log, gate_of(app))) if settings.api_timing_log else None  # 只供压测（S2 修订 2）
    flusher = ops_record.Flusher(ops_record.proc_name(), "api")
    recorder = asyncio.create_task(ops_record.flush_loop(gate_of(app), flusher))  # S4 D1
    yield
    if sampler is not None:
        sampler.cancel()
        with suppress(asyncio.CancelledError):
            await sampler  # 等它真正停下再关（复核低-4）
    recorder.cancel()
    with suppress(asyncio.CancelledError):
        await recorder
    await ops_record.flush_once(gate_of(app), flusher, bye=True)  # 剩下的写进去，并标明正常退出
    await app.state.notifier.stop()


MAX_BODY_BYTES = 8 * 1024 * 1024
RELEASE_UPLOAD_PATH = "/api/v1/admin/release/upload"


def body_limit(settings: Settings, path: str) -> int:
    """请求体最多多少字节：上传插件安装包（F18.7）按 release_upload_max_mb 另算，再多留一点（超了由接口按“安装包太大”说明）。"""
    return (settings.release_upload_max_mb * 1024 * 1024 + 1) if path == RELEASE_UPLOAD_PATH else MAX_BODY_BYTES


class BodyLimit:
    """请求体边收边数（ISS-141）：不报大小（分块发送）的请求超过上限也拒绝（413，与报了大小时相同），并且不再往下读。
    越过上限的那一块照常交给接口（上传安装包的接口先按自己的“安装包太大”说明），接口再要下一块时才拒绝：
    后面的程序只收到“对方已断开”，它之后要发的回答丢掉。异常经过中间件会被包成异常组，所以这里直接回答，不抛异常。
    接口已经开始发回答之后才超限（目前没有边发回答边读请求体的接口）：不再发 413，只是不往下读、丢掉后面的回答。"""

    def __init__(self, app, settings: Settings):
        self.app, self.settings = app, settings

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        limit, seen, refused, started = body_limit(self.settings, scope["path"]), 0, False, False

        async def counted():
            nonlocal seen, refused
            if refused:
                return {"type": "http.disconnect"}
            if seen > limit:
                refused = True
                if not started:
                    rid = (scope.get("state") or {}).get("request_id", "-")
                    resp = JSONResponse(error_body("request.too_large", "请求体过大", False, rid), status_code=413, headers={"x-request-id": rid, "cache-control": "no-store"})
                    await resp(scope, receive, send)
                return {"type": "http.disconnect"}
            msg = await receive()
            if msg["type"] == "http.request":
                seen += len(msg.get("body", b""))
                if seen > limit:
                    msg = {**msg, "more_body": True}  # 让接口再要一次，到时拒绝
            return msg

        async def guarded_send(msg):
            nonlocal started
            if refused:
                return
            started = started or msg["type"] == "http.response.start"
            await send(msg)

        await self.app(scope, counted, guarded_send)


def error_body(code: str, message: str, retryable: bool, request_id: str, details: dict | None = None) -> dict:
    return {"code": code, "message": message, "retryable": retryable, "request_id": request_id, "details": details or {}}


def create_app() -> FastAPI:
    settings = get_settings()
    app = FastAPI(title="VCO API", version="1.0.0", lifespan=lifespan, openapi_url="/api/v1/openapi.json", docs_url=None, redoc_url=None)
    app.state.google_client_factory = lambda s: GoogleClient(s)
    app.state.model_http_factory = default_http
    app.state.endpoint_resolver = None
    app.state.profile_test_seats = threading.BoundedSemaphore(settings.profile_test_concurrent)  # ISS-214
    app.state.simulated = fake_model_provider(settings)
    if app.state.simulated:
        from vco.adapters.fake_provider import fake_http, fake_resolver

        log.warning("使用模拟模型服务（仅开发/测试）")
        app.state.model_http_factory = fake_http
        app.state.endpoint_resolver = fake_resolver

    # 网站与 API 同源（开发期由 Vite 代理）；跨源只放行已登记的插件，使用 Bearer，不带 Cookie
    if settings.extension_origins:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=settings.extension_origins,
            allow_methods=["GET", "POST", "PATCH", "DELETE"],
            allow_headers=["authorization", "content-type", "idempotency-key", "last-event-id"],
            allow_credentials=False,
            max_age=600,
        )

    @app.middleware("http")
    async def request_id_mw(request: Request, call_next):
        request.state.request_id = request.headers.get("x-request-id") or uuid.uuid4().hex[:16]
        # 请求体上限（人工字幕上传最大，约 1.5M 字）；超过直接拒绝，不读入内存
        size = request.headers.get("content-length")
        # 报了大小的先按大小拒绝；不报大小（分块发送）的由 BodyLimit 边收边数
        limit = body_limit(settings, request.url.path)
        if size is not None and (not size.isdigit() or int(size) > limit):
            return JSONResponse(error_body("request.too_large", "请求体过大", False, request.state.request_id), status_code=413)
        resp = await call_next(request)
        resp.headers["x-request-id"] = request.state.request_id
        resp.headers.setdefault("cache-control", "no-store")
        return resp

    app.add_middleware(BodyLimit, settings=settings)
    if settings.ops_timing_enabled:  # 运行状态：接口回答用时（S4 D2）；关掉时不装（ISS-193）
        app.add_middleware(ops_record.OpsTiming)
    if settings.api_timing_log:  # 只供压测（ISS-181 S2 修订 2）：最后加的在最外层，用时包含其他中间件
        app.add_middleware(timing.RequestTiming, out_dir=settings.api_timing_log)

    @app.exception_handler(AppError)
    async def app_error(request: Request, e: AppError):
        headers = {}
        if e.details.get("retry_after_s"):
            headers["retry-after"] = str(e.details["retry_after_s"])
        return JSONResponse(error_body(e.code, e.message, e.retryable, request.state.request_id, e.details), status_code=e.status, headers=headers)

    @app.exception_handler(RequestValidationError)
    async def validation_error(request: Request, e: RequestValidationError):
        fields = [".".join(str(p) for p in err["loc"][1:]) for err in e.errors()]
        return JSONResponse(error_body("request.invalid", "请求格式不正确", False, request.state.request_id, {"fields": fields}), status_code=422)

    @app.exception_handler(Exception)
    async def unexpected(request: Request, e: Exception):
        log.exception("unhandled error request_id=%s", getattr(request.state, "request_id", "-"))
        return JSONResponse(error_body("internal", "内部错误", True, getattr(request.state, "request_id", "-")), status_code=500)

    app.include_router(router, prefix="/api/v1")
    app.include_router(admin_api.router, prefix="/api/v1")
    if settings.env != "production":
        app.include_router(dev_router, prefix="/api/v1")
    return app


router = APIRouter(responses={"default": {"model": S.ErrorBody, "description": "统一错误"}})
dev_router = APIRouter(responses={"default": {"model": S.ErrorBody, "description": "统一错误"}})


def _set_web_cookies(resp: Response, settings: Settings, ws: auth.WebSession) -> None:
    secure = settings.secure_cookies
    resp.set_cookie(SESSION_COOKIE, ws.token, max_age=settings.web_session_ttl_s, httponly=True, secure=secure, samesite="lax", path="/api")
    resp.set_cookie(CSRF_COOKIE, ws.csrf, max_age=settings.web_session_ttl_s, httponly=False, secure=secure, samesite="lax", path="/")


def _clear_web_cookies(resp: Response) -> None:
    resp.delete_cookie(SESSION_COOKIE, path="/api")
    resp.delete_cookie(CSRF_COOKIE, path="/")


_GOOGLE_BIND_PATH = "/api/v1/auth/google"  # 只在 Google 回调时带上


def _bind_google(resp: Response, settings: Settings, start: auth.GoogleStart) -> None:
    resp.set_cookie(
        auth.GOOGLE_BIND_COOKIE, start.state, max_age=int(auth.OAUTH_TTL.total_seconds()), httponly=True, secure=settings.secure_cookies, samesite="lax", path=_GOOGLE_BIND_PATH
    )


@router.get("/health", response_model=S.Health)
def health(request: Request, db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    """simulated：API 或处理程序任一使用模拟模型服务（ISS-029），网站与插件面板据此显示“模拟模式”提示条。
    worker：处理程序此刻 ok 正常 / bad 有处理程序没报到 / none 一个都没有（S4 D5，与看板 M30 同一判断）；返回码仍是 200（Q5）"""
    db.execute(select(1))
    worker = db.get(ServiceMode, "worker")
    return {"status": "ok", "simulated": bool(request.app.state.simulated or (worker is not None and worker.simulated)),
            "worker": dashboard.worker_status(db, settings)["state"]}


# ---------------- 登录 ----------------


@router.get("/auth/rules", response_model=S.AuthRules)
def auth_rules(db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    """注册与登录的输入规则（F04.9）：只在后端定义，网站读这里做即时提示，后端提交时再校验一遍。"""
    return {
        "email_max_len": settings.email_max_len,
        "password_min_len": settings.password_min_len,
        "password_max_len": settings.password_max_len,
        "password_pattern": auth.PASSWORD_CHARS.pattern,
        "mail_available": mailer.effective(db, settings).available,
        "reset_link_minutes": settings.password_reset_ttl_s // 60,
        "reset_resend_wait_s": settings.reset_email_interval_s,
    }


@router.get("/auth/captcha", response_model=S.CaptchaOut)
def get_captcha(request: Request, db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    """图形校验码（F04.9）：注册、登录、找回密码每次都要（PLAN-009-v1 Q6）。"""
    return captcha.create(db, settings, client_ip(request))


class CaptchaIn(BaseModel):
    captcha_id: str = Field(min_length=1, max_length=40)
    captcha_answer: str = Field(min_length=1, max_length=8)


class RegisterIn(CaptchaIn):
    email: str = Field(min_length=1, max_length=320)
    password: str = Field(min_length=1, max_length=128)
    terms_version: str = Field(min_length=1, max_length=16)
    ui_language: str | None = None
    signup_via: Any = None
    acquisition: Any = None


class LoginIn(CaptchaIn):
    email: str = Field(min_length=1, max_length=320)
    password: str = Field(min_length=1, max_length=128)


@router.post("/auth/register", response_model=S.RegisterOut)
def register(body: RegisterIn, request: Request, response: Response, db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    check_origin(request, settings)
    r = auth.register(db, settings, body.email, body.password, body.captcha_id, body.captcha_answer, body.terms_version, body.ui_language, client_ip(request))
    stats.record_safely(db, "注册", lambda: stats.record_signup(db, settings, r.user, client_ip(request), body.signup_via, body.acquisition))
    ws = auth.create_web_session(db, settings, r.user.id)
    _set_web_cookies(response, settings, ws)
    me = account.me_view(db, r.user.id)
    # 先提交再发通知信，发信时不占数据库事务（ISS-111）
    cfg = mailer.effective(db, settings, with_password=True)
    db.commit()
    return {"user": me, "notice_sent": mailer.send_register_notice(db, settings, cfg, r.email, r.lang)}


@router.post("/auth/login", response_model=S.UserEnvelope)
def password_login(body: LoginIn, request: Request, response: Response, db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    check_origin(request, settings)
    user = auth.password_login(db, settings, body.email, body.password, body.captcha_id, body.captcha_answer, client_ip(request))
    ws = auth.create_web_session(db, settings, user.id)
    _set_web_cookies(response, settings, ws)
    db.flush()
    return {"user": account.me_view(db, user.id)}


class ResetRequestIn(CaptchaIn):
    email: str = Field(min_length=1, max_length=320)
    ui_language: str | None = None


class ResetTokenIn(BaseModel):
    # 令牌用 POST 提交，不放在接口地址里（不进服务器访问日志）
    token: str = Field(min_length=1, max_length=128)


class ResetConfirmIn(ResetTokenIn):
    password: str = Field(min_length=1, max_length=128)


def _send_reset_mail_sync(settings: Settings, mail: auth.ResetMail) -> None:
    with session_scope() as db:
        auth.send_reset_mail(db, settings, mail)


async def _send_reset_mail(app: FastAPI, settings: Settings, mail: auth.ResetMail) -> None:
    """这里也用数据库，同样先拿名额（ISS-184）。"""
    async with gate_of(app).hold():
        await anyio.to_thread.run_sync(_send_reset_mail_sync, settings, mail)


@router.post("/auth/password-reset", response_model=S.ResetSent)
def password_reset_request(body: ResetRequestIn, request: Request, tasks: BackgroundTasks, db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    """找回密码（F04.10）：不论邮箱是否注册、是否超过次数都回答已发送；邮件在回复之后再发，回复快慢与邮箱是否存在无关。"""
    check_origin(request, settings)
    mail = auth.request_password_reset(db, settings, body.email, body.captcha_id, body.captcha_answer, body.ui_language, client_ip(request))
    if mail:
        tasks.add_task(_send_reset_mail, request.app, settings, mail)
    return {"sent": True}


@router.post("/auth/password-reset/check", response_model=S.ResetCheckOut)
def password_reset_check(body: ResetTokenIn, request: Request, db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    check_origin(request, settings)
    return {"email": auth.check_password_reset(db, settings, body.token)}


@router.post("/auth/password-reset/confirm", response_model=S.Ok)
def password_reset_confirm(body: ResetConfirmIn, request: Request, response: Response, db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    """设置新密码：成功后这个账户所有网站和插件登录都已退出，本浏览器的登录 Cookie 也一并清掉。"""
    check_origin(request, settings)
    # 与删除账户等同时进行时可能被数据库判定互等：撤回这一步自动再做一次
    retry_deadlock_once(db, lambda s: auth.confirm_password_reset(s, settings, body.token, body.password))
    _clear_web_cookies(response)
    return {"ok": True}


@router.get("/auth/google/start")
def google_start(request: Request, return_to: str = "/", lang: str | None = None, db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    try:
        start = auth.google_start(db, settings, request.app.state.google_client_factory(settings), "login", return_to, lang)
    except AppError as e:
        return RedirectResponse(f"/login?error={e.code}", status_code=302)
    resp = RedirectResponse(start.url, status_code=302)
    _bind_google(resp, settings, start)
    return resp


@router.get("/auth/google/callback")
def google_callback(request: Request, code: str = "", state: str = "", error: str | None = None, db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    if error:
        return RedirectResponse("/login?error=auth.google_cancelled", status_code=302)
    from vco import security
    from vco.models import OAuthState

    st = db.get(OAuthState, security.token_hash(state or ""))
    fail_base = st.return_to if st is not None and st.mode == "link" else "/login"
    try:
        res = auth.google_callback(db, settings, request.app.state.google_client_factory(settings), code, state, request.cookies.get(auth.GOOGLE_BIND_COOKIE))
    except AppError as e:
        db.commit()
        sep = "&" if "?" in fail_base else "?"
        return RedirectResponse(f"{fail_base}{sep}error={e.code}", status_code=302)
    target = res.return_to if res.mode == "login" else f"{res.return_to}{'&' if '?' in res.return_to else '?'}linked=1"
    resp = RedirectResponse(target, status_code=302)
    resp.delete_cookie(auth.GOOGLE_BIND_COOKIE, path=_GOOGLE_BIND_PATH)
    if res.mode == "login":
        ws = auth.create_web_session(db, settings, res.user_id)
        _set_web_cookies(resp, settings, ws)
    return resp


class ExtCodeIn(BaseModel):
    code_challenge: str = Field(min_length=43, max_length=128)


@router.post("/auth/extension/code", response_model=S.ExtensionCode)
def extension_code(body: ExtCodeIn, p: Principal = Depends(web_principal), db: Session = Depends(get_db, scope="function")):
    return {"code": auth.issue_extension_code(db, p.user_id, body.code_challenge, p.session_id), "expires_in_s": int(auth.EXT_CODE_TTL.total_seconds())}


class ExtExchangeIn(BaseModel):
    code: str = Field(min_length=20, max_length=200)
    code_verifier: str = Field(min_length=43, max_length=128)


def _tokens(t: auth.ExtensionTokens) -> dict:
    return {"access_token": t.access_token, "access_expires_at": t.access_expires_at, "refresh_token": t.refresh_token, "user_id": t.user_id}


@router.post("/auth/extension/exchange", response_model=S.ExtensionTokens)
def extension_exchange(body: ExtExchangeIn, db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    return _tokens(auth.exchange_extension_code(db, settings, body.code, body.code_verifier))


class RefreshIn(BaseModel):
    refresh_token: str = Field(min_length=20, max_length=200)


@router.post("/auth/refresh", response_model=S.ExtensionTokens)
def refresh(body: RefreshIn, db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    return _tokens(auth.refresh_extension(db, settings, body.refresh_token))


@router.post("/auth/extension/revoke", response_model=S.Ok)
def extension_revoke(body: RefreshIn, db: Session = Depends(get_db, scope="function")):
    auth.revoke_extension(db, body.refresh_token)
    return {"ok": True}


@router.post("/auth/logout", response_model=S.Ok)
def logout(request: Request, response: Response, db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    """退出：会话还有效时作废它和成对的登录（F04.11）；已失效（作废、过期、Cookie 不对）也照样清掉本浏览器的登录 Cookie、回答成功
    （PLAN-015-v1-C2：以前回答“登录已过期”，Cookie 清不掉）。会话有效时仍要核对来源与 CSRF。"""
    try:
        p = optional_principal(request, db, settings)
    except AppError as e:
        if e.code != "auth.session_expired":
            raise
        p = None
    if p is not None:
        auth.end_session_pair(db, p.session_id, "logout")
        audit(db, p.user_id, "auth.logout", p.session_id)
    _clear_web_cookies(response)
    return {"ok": True}


# ---------------- 账户 ----------------


@router.get("/me", response_model=S.Me)
def me(p: Principal = Depends(signed_in), db: Session = Depends(get_db, scope="function")):
    return account.me_view(db, p.user_id)


class MePasswordIn(BaseModel):
    password: str = Field(min_length=1, max_length=128)


@router.post("/me/password", response_model=S.Me)
def me_password(body: MePasswordIn, p: Principal = Depends(signed_in), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    """管理员重置密码后先改密码（F18.2 U2）：只在账户“必须改密码”时可用；改完这一份登录恢复正常。"""
    if p.kind != "web":
        raise AppError("auth.required", "仅网站会话可用")
    auth.change_required_password(db, settings, p, body.password)
    db.flush()
    return account.me_view(db, p.user_id)


class DeleteMeIn(BaseModel):
    confirm: Literal[True]


@router.delete("/me")
def delete_me(body: DeleteMeIn, response: Response, p: Principal = Depends(web_principal), db: Session = Depends(get_db, scope="function")):
    account.delete_account(db, p.user_id)
    _clear_web_cookies(response)
    return {"deleted": True}


@router.get("/me/preferences", response_model=account.Preferences, response_model_exclude_none=True)
def get_prefs(p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function")):
    return account.me_view(db, p.user_id)["preferences"]


@router.patch("/me/preferences", response_model=account.Preferences, response_model_exclude_none=True)
def patch_prefs(body: account.Preferences, p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function")):
    return account.update_preferences(db, p.user_id, body)


class TermsIn(BaseModel):
    version: str = Field(min_length=1, max_length=16)


@router.post("/me/terms", response_model=S.Me)
def accept_terms(body: TermsIn, p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function")):
    return account.accept_terms(db, p.user_id, body.version)


@router.get("/legal", response_model=S.LegalOut)
def legal():
    """当前注册协议与隐私说明的版本、生效日期（F04.8；不用登录）。"""
    return {"version": LEGAL_VERSION, "effective_date": LEGAL_EFFECTIVE_DATE}


class LinkIn(BaseModel):
    return_to: str = "/settings/account"
    ui_language: str | None = None


@router.post("/me/identities/google", response_model=S.RedirectUrl)
def link_google(body: LinkIn, request: Request, response: Response, p: Principal = Depends(web_principal), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    start = auth.google_start(db, settings, request.app.state.google_client_factory(settings), "link", body.return_to, body.ui_language, p.user_id)
    _bind_google(response, settings, start)
    return {"redirect_url": start.url}


@router.delete("/me/identities/{identity_id}", response_model=S.Me)
def unlink(identity_id: str, p: Principal = Depends(web_principal), db: Session = Depends(get_db, scope="function")):
    auth.unlink_identity(db, p.user_id, identity_id)
    return account.me_view(db, p.user_id)


@router.get("/me/last-watched", response_model=S.LastWatchedOut)
def last_watched(p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function")):
    return {"last_watched": account.last_watched(db, p.user_id)}


@router.get("/library", response_model=S.LibraryOut)
def list_library(
    tab: library.Tab = "all",
    q: str = Query("", max_length=100),
    platform: Literal["youtube", "x"] | None = None,
    target_language: str | None = Query(None, max_length=35),
    completeness: Literal["complete", "partial"] | None = None,
    cursor: str | None = Query(None, max_length=80),
    limit: int = Query(6, ge=1, le=50),
    p: Principal = Depends(principal),
    db: Session = Depends(get_db, scope="function"),
):
    req = library.LibraryQuery(tab=tab, q=q, platform=platform, target_language=target_language, completeness=completeness, cursor=cursor, limit=limit)
    sharing.regroup_for(db, p.user_id)
    return library.list_library(db, p.user_id, req)


@router.get("/library/{item_id}", response_model=S.LibraryDetail)
def library_detail(item_id: str, p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function")):
    sharing.regroup_for(db, p.user_id)
    return library.library_detail(db, p.user_id, item_id)


@router.delete("/library/videos/{video_id}", response_model=S.LibraryDeleteOut)
def library_delete_video(video_id: str, p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function")):
    """资料库卡片删除（F10.5）：这个视频你的全部字幕；有内容的匿名转为平台公共字幕"""
    return retry_deadlock_once(db, lambda d: deletion.delete_video(d, p.user_id, video_id))  # M4.8 F8


@router.delete("/library/{item_id}", response_model=S.LibraryDeleteOut)
def library_delete(item_id: str, p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function")):
    """详情删除（F10.5）：当前这一份；来自共享的只移除"""
    return retry_deadlock_once(db, lambda d: deletion.delete_item(d, p.user_id, item_id))  # M4.8 F8


@router.get("/library/{item_id}/timeline", response_model=S.TimelineOut)
def library_timeline(
    item_id: str,
    offset: int = Query(0, ge=0),
    limit: int = Query(library.TIMELINE_PAGE, ge=1, le=library.TIMELINE_MAX),
    cue_id: str | None = Query(None, max_length=40),
    p: Principal = Depends(principal),
    db: Session = Depends(get_db, scope="function"),
):
    sharing.regroup_for(db, p.user_id)
    return library.library_timeline(db, p.user_id, item_id, offset, limit, cue_id)


@router.get("/library/{item_id}/export", response_model=S.ExportOut)
def library_export(
    item_id: str,
    format: Literal["srt", "txt"] = "srt",
    lang: Literal["zh", "en", "ja"] = "zh",
    p: Principal = Depends(principal),
    db: Session = Depends(get_db, scope="function"),
):
    sharing.regroup_for(db, p.user_id)
    return library.export_item(db, p.user_id, item_id, format, lang)


@router.put("/library/{item_id}/sentences/{sentence_id}", response_model=S.SentenceEditOut)
def library_sentence_save(item_id: str, sentence_id: str, body: library.SentenceIn, p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function")):
    """修改 / 补写一句的译文（F10.8）：只改自己生成的字幕的译文"""
    return library.save_sentence(db, p.user_id, item_id, sentence_id, body)


@router.delete("/library/{item_id}/sentences/{sentence_id}/edit", response_model=S.SentenceEditOut)
def library_sentence_restore(item_id: str, sentence_id: str, p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function")):
    """恢复原译文（F10.8）"""
    return library.restore_sentence(db, p.user_id, item_id, sentence_id)


@router.put("/library/{item_id}/sharing", response_model=S.SharingOut)
def library_sharing(item_id: str, body: sharing.SharingIn, p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function")):
    """开启 / 撤销共享（F11.1）：只有自己生成的那份；开启要过门槛，撤销不看门槛"""
    return retry_deadlock_once(db, lambda d: sharing.set_sharing(d, p.user_id, item_id, body))  # M4.8 F8


@router.put("/library/{item_id}/source-language", response_model=S.LibraryEntry)
def library_source_language(item_id: str, body: library.SourceLanguageIn, p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function")):
    return library.set_source_language(db, p.user_id, item_id, body)


class WatchIn(BaseModel):
    video_id: str
    position_ms: int = Field(ge=0)
    library_item_id: str | None = None


@router.post("/watch-progress", status_code=204)
def watch_progress(body: WatchIn, p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function")):
    account.report_watch_progress(db, p.user_id, body.video_id, body.position_ms, body.library_item_id)
    return Response(status_code=204)


# ---------------- 模型配置 ----------------


@router.get("/model-profiles", response_model=S.ModelProfileList)
def list_profiles(p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function")):
    return {"items": profiles.list_profiles(db, p.user_id)}


@router.post("/model-profiles", response_model=S.ModelProfileOut, response_model_exclude_unset=True)
def save_profile(body: profiles.ProfileInput, request: Request, p: Principal = Depends(web_principal), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    return profiles.save_profile(db, settings, p.user_id, body, request.app.state.endpoint_resolver)


@router.delete("/model-profiles/{profile_id}/key", response_model=S.ModelProfileOut, response_model_exclude_unset=True)
def delete_key(profile_id: str, p: Principal = Depends(web_principal), db: Session = Depends(get_db, scope="function")):
    return profiles.delete_key(db, p.user_id, profile_id)


@router.delete("/model-profiles/{profile_id}", status_code=204)
def delete_profile(profile_id: str, p: Principal = Depends(web_principal), db: Session = Depends(get_db, scope="function")):
    profiles.delete_profile(db, p.user_id, profile_id)
    return Response(status_code=204)


@router.post("/model-profiles/{profile_id}/test", response_model=S.ModelProfileOut, response_model_exclude_unset=True)
def test_profile(profile_id: str, request: Request, p: Principal = Depends(web_principal), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    with request.app.state.model_http_factory() as http:
        return profiles.test_profile(db, settings, p.user_id, profile_id, http, request.app.state.endpoint_resolver, seats=request.app.state.profile_test_seats, lend_slot=request.state.db_slot.lent)


# ---------------- 目录与插件版本 ----------------


@router.get("/languages", response_model=S.LanguageList)
def languages():
    return {"items": [{"tag": t, "rtl": t.split("-")[0] in RTL_LANGUAGES} for t in COMMON_LANGUAGES], "allow_custom": True}


@router.get("/domains", response_model=S.DomainList)
def domains():
    return {"items": list(DOMAINS), "custom": {"max_length": CUSTOM_DOMAIN_MAX}}


@router.get("/asr/self-hosted-spec", response_model=S.SelfHostedAsrSpec)
def self_hosted_asr_spec(settings: Settings = Depends(settings_dep)):
    """说明页“自建语音识别服务的格式”里的数字（ISS-126，Plan Q1 不需要登录）：直接取识别调用实际用的值，页面不另写一份。"""
    return {
        "sample_rate": SAMPLE_RATE,
        "in_flight": settings.whisperx_concurrency,
        "time_slack_s": asr.TIME_SLACK_S,
        "no_speech_prob": asr.NO_SPEECH_PROB,
        "avg_logprob": asr.LOW_LOGPROB,
        "language_max": asr.LANGUAGE_MAX,
        "max_attempts": MAX_ATTEMPTS,
        "timeout_s": asr.ASR_TIMEOUT_S,
        "test_timeout_s": TEST_TIMEOUT_S,
        "ports": list(ALLOWED_PORTS),
        "probe_s": probe_seconds(),
    }


@router.get("/model-options", response_model=S.ModelChoiceList)
def model_options(response: Response, db: Session = Depends(get_db, scope="function")):
    """设置页可选的模型（F18.4）：不需要登录（Q2，与语言、领域清单一样）；不缓存，后台改了刷新就能看到。"""
    response.headers["Cache-Control"] = "no-store"
    return {"items": admin_models.public_options(db), **admin_models.catalog()}


@router.get("/extension/latest", response_model=S.ExtensionLatest)
def extension_latest(db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    """当前版本（F18.7 起读数据库里后台发布的那一版；回答字段与改动前读文件时相同）。"""
    return {**releases.latest(db, settings), "dev_build": dev_extension_build(settings)}


_BUILD_IN_NAME = re.compile(r"\(([0-9a-f]{8})\)\s*$")


def dev_extension_build(settings: Settings) -> str | None:
    """本机构建的开发版插件编号（F16.5）：插件清单“版本名称”末尾括号中的 8 位编号。

    正式环境不读；目录不存在、正在构建（清单暂缺）、清单读不出或没有编号时为空，不报错。"""
    if settings.env == "production" or not settings.extension_dev_dist:
        return None
    path = Path(__file__).resolve().parents[2] / settings.extension_dev_dist / "manifest.json"
    try:
        name = json.loads(path.read_text()).get("version_name")
    except (OSError, ValueError, AttributeError):
        return None
    m = _BUILD_IN_NAME.search(name) if isinstance(name, str) else None
    return m.group(1) if m else None


@router.get("/extension/download", status_code=302, response_class=RedirectResponse)
def extension_download(request: Request, ref: str | None = None, db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    """安装页“下载插件”（F18.1b，M1）：记一次下载再转到当前安装包。同一来源每小时超过上限的只转不记；记录出错也照常转。
    可带来源网站域名（ref）与推广参数（utm_*，见 stats.UTM_KEYS）。"""
    data = releases.current_intact(db, settings)
    url = data["download_url"]
    utm = {k: request.query_params.get(k) for k in stats.UTM_KEYS}
    stats.record_safely(db, "下载", lambda: stats.record_download(db, settings, client_ip(request), data["version"], ref, utm))
    return RedirectResponse(settings.web_origin + url, status_code=302)


@router.get("/extension/files/{name}", response_class=Response, responses={200: {"content": {"application/zip": {}}}})
def extension_file(name: str, db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    """已发布的安装包（F18.7）：不需要登录、不计数（计数在 /extension/download）；文件不见了或被改动时不给错包。"""
    data = releases.package(db, settings, name)
    return Response(data, media_type="application/zip", headers={"content-disposition": f'attachment; filename="{name}"'})


class InstallIn(BaseModel):
    install_id: str = Field(min_length=36, max_length=36)
    kind: Literal["install", "update"]
    version: str | None = Field(None, max_length=32)
    browser_language: str | None = Field(None, max_length=35)


@router.post("/extension/installs", response_model=S.Ok)
def extension_installs(body: InstallIn, request: Request, authorization: str | None = Header(None), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    """插件报“已安装 / 更新”（F18.1b，M2、M5）：随机安装编号，不含个人信息；同一编号只记第一次。
    带插件登录令牌时关联账户（只认第一个）；令牌无效当作没登录。只看令牌、不读网站 Cookie。"""
    if not stats.valid_install_id(body.install_id):
        raise AppError("request.invalid", "安装编号格式不对", {"field": "install_id"})
    rate_limit(db, f"install_ip:{stats.ip_key(settings, client_ip(request))}", 3600, settings.install_report_per_ip_hour)
    user_id = None
    if authorization and authorization.lower().startswith("bearer "):
        p = auth.principal_from_access_token(db, settings, authorization[7:].strip())
        user_id = p.user_id if p else None
    stats.record_install(db, settings, client_ip(request), body.install_id, body.kind, body.version, body.browser_language, user_id)
    return {"ok": True}


class WatchItem(BaseModel):
    version_id: str = Field(min_length=1, max_length=40)
    seconds: int = Field(ge=1, le=86400)


class WatchReportIn(BaseModel):
    report_id: str = Field(min_length=36, max_length=36)
    items: list[WatchItem] = Field(min_length=1)


@router.post("/usage/watch", response_model=S.WatchReportOut)
def usage_watch(body: WatchReportIn, p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    """看双语字幕的时长（F18.1b，M7、M11、M19）：插件本机累计后报来的一份汇总；同一编号只算一次，按收到时的日期累加。"""
    if not stats.valid_install_id(body.report_id):
        raise AppError("request.invalid", "汇总编号格式不对", {"field": "report_id"})
    if len(body.items) > settings.watch_report_max_items:
        raise AppError("request.invalid", "一份汇总的项数太多", {"field": "items"})
    n = stats.record_watch(db, settings, p.user_id, body.report_id, [(i.version_id, i.seconds) for i in body.items], lambda v: saved.readable_video(db, p.user_id, v))
    return {"recorded_s": n}


# ---------------- 视频与任务 ----------------


@router.post("/videos/resolve", response_model=S.ResolveOut)
def resolve_video(body: videos.VideoResolve, p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    return videos.resolve(db, settings, body)


@router.post("/jobs", response_model=S.JobCreateOut, responses={201: {"model": S.JobCreateOut}})
def create_job(body: jobs.JobCreate, request: Request, response: Response, idempotency_key: str = Header(alias="Idempotency-Key"), p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    result, created = jobs.create_job(db, p.user_id, idempotency_key, body)
    if created:
        stats.record_safely(db, "生成", lambda: stats.bump_daily(db, settings, p.user_id, client_ip(request), "generations"))
    response.status_code = 201 if created else 200
    return result


@router.get("/jobs", response_model=S.JobList)
def list_jobs(limit: int = Query(20, ge=1, le=50), cursor: str | None = None, p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function")):
    return jobs.list_jobs(db, p.user_id, limit, cursor)


@router.get("/jobs/{job_id}", response_model=S.JobOut)
def get_job(job_id: str, p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function")):
    return jobs.job_view(db, jobs.own_job(db, p.user_id, job_id))


@router.get("/jobs/{job_id}/snapshot", response_model=S.SnapshotOut)
def get_snapshot(job_id: str, p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function")):
    return jobs.snapshot(db, p.user_id, job_id)


class PlaybackIn(BaseModel):
    position_ms: int = Field(ge=0)
    rate: float = Field(ge=0.25, le=4.0)
    epoch: int = Field(ge=0)
    # 只存进录音任务供排查（ISS-053，用户 2026-10-12 选“记录失败原因”）
    prefetch_failure: Literal["timeout", "page_interrupted", "seek_back", "no_track", "error"] | None = None
    # 只存进录音任务：ISS-181 S3 起等字幕由插件自己处理，后端不再用它
    waiting: bool = False


@router.post("/jobs/{job_id}/playback", response_model=S.PlaybackOut)
def playback(job_id: str, body: PlaybackIn, p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function")):
    return jobs.update_playback(db, p.user_id, job_id, body.position_ms, body.rate, body.epoch, body.prefetch_failure, body.waiting)


@router.post("/jobs/{job_id}/source-track", response_model=S.SourceTrackOut)
def source_track_upload(job_id: str, body: source_track.SourceTrackIn, p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function")):
    return source_track.upload(db, p.user_id, job_id, body)


@router.post("/jobs/{job_id}/audio-segments", response_model=S.AudioSegmentOut)
def audio_segment(job_id: str, body: audio.SegmentIn, p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function")):
    """录音路径（ISS-181 S3）：上传插件切好的一段（Opus / WAV，或只报静音）。同序号同内容只算一次。"""
    return audio.upload_segment(db, p.user_id, job_id, body)


@router.post("/jobs/{job_id}/audio-chunks", responses={409: {"description": "不再接收（旧方式）"}})
def audio_chunk(job_id: str, p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function")):
    """旧方式（每秒一包原始声音）不再接收（ISS-181 S3 D8）：一律回答 audio.not_accepting（reason = client_outdated），旧插件停止录音。"""
    return audio.reject_chunk(db, p.user_id, job_id)


@router.post("/jobs/{job_id}/capture-end", response_model=S.JobOut)
def capture_end(job_id: str, body: audio.CaptureEndIn, p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function")):
    """录音路径：采集结束（停止、关页、换视频、退出登录、播完）。已收到的声音照常处理完。"""
    return audio.capture_end(db, p.user_id, job_id, body)


@router.post("/jobs/{job_id}/cancel", response_model=S.JobOut)
def cancel(job_id: str, p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function")):
    return jobs.cancel_job(db, p.user_id, job_id)


@router.post("/jobs/{job_id}/resume", response_model=S.JobOut)
def resume(job_id: str, p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function")):
    return jobs.resume_job(db, p.user_id, job_id)


# ---------------- 已保存字幕（F09.1） ----------------


@router.post("/subtitle-matches", response_model=S.MatchOut)
def subtitle_matches(body: saved.MatchIn, p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function")):
    """按视频、源语言、目标语言、领域查找自己最合适的一份已保存字幕；不建任务、不调用模型。"""
    return saved.find_match(db, p.user_id, body)


@router.post("/subtitle-versions/{version_id}/reuse", response_model=S.ReuseOut)
def version_reuse(version_id: str, body: saved.ReuseIn, p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function")):
    """加载别人共享的字幕（F11.2）：确认还在共享后建授权与资料库“来自共享”一项；不建任务、不调用模型。"""
    return retry_deadlock_once(db, lambda d: saved.reuse(d, p.user_id, version_id, body))  # 与删除同时进行时互等：自动重试一次（M4.8 F8）


@router.get("/subtitle-versions/{version_id}/cues", response_model=S.VersionCuesOut)
def version_cues(version_id: str, request: Request, p: Principal = Depends(principal), db: Session = Depends(get_db, scope="function"), settings: Settings = Depends(settings_dep)):
    """读取一份已保存字幕（整片）。只能读自己的或有授权的（F11.2），越权与不存在同样返回 not_found。读到时记一次加载（F18.1b；每人每天每份字幕只算一次）。"""
    out = saved.read_version(db, p.user_id, version_id)
    kind = stats.load_kind(db.get(SubtitleVersion, version_id), p.user_id, deletion.PLATFORM_USER_ID)
    stats.record_safely(db, "加载字幕", lambda: stats.record_load(db, settings, p.user_id, client_ip(request), version_id, kind))
    return out


@router.get("/jobs/{job_id}/events")
def job_events(
    job_id: str,
    request: Request,
    after: int | None = Query(None, ge=0),
    last_event_id: str | None = Header(None, alias="Last-Event-ID"),
    p: Principal = Depends(principal),
    db: Session = Depends(get_db, scope="function"),
    settings: Settings = Depends(settings_dep),
):
    job = jobs.own_job(db, p.user_id, job_id)
    cursor = after if after is not None else (int(last_event_id) if last_event_id and last_event_id.isdigit() else 0)
    if jobs.cursor_expired(db, job, cursor):
        raise AppError("events.cursor_expired", details={"last_event_seq": job.last_event_seq})
    session_id, user_id, version_id = p.session_id, p.user_id, job.version_id
    first = [True]  # 每个连接一开始的补读是补发历史（含重连），补到追平（一次读不满一页）之前都不算推送延迟（S4 D2，独立审查低 2）

    def fetch(after_seq: int):
        with session_scope() as s:
            from vco.models import AuthSession

            sess = s.get(AuthSession, session_id)
            if sess is None or sess.revoked_at is not None or sess.expires_at <= utcnow():  # PLAN-015-v1-C2
                return False, [], True
            j = s.get(Job, job_id)
            if j is None or j.owner_id != user_id:
                # 推送期间任务随字幕一起被删除（F10.5，网站上删除正在生成的字幕）：任务已停止，按“已停止”结束推送；
                # 不能当作登录失效（插件会因此退出登录）
                return True, jobs.gone_events(job_id, version_id, after_seq), True
            rows = jobs.events_after(s, job_id, after_seq)
            if first[0]:
                first[0] = len(rows) >= jobs.EVENTS_PAGE  # 读满一页：后面还有历史，继续不算
            elif rows and settings.ops_timing_enabled:  # 关掉时不记（ISS-193）
                now = time.time()  # 事件时间由数据库记；应用与数据库同机（v3 Q5），分机器部署时要核对时钟（发布清单）
                for e in rows:
                    ops.REC.observe(ops.PUSH, "", now - e.created_at.timestamp())
            return True, [(e.event_seq, e.type, e.payload) for e in rows], j.status in TERMINAL

    headers = {"cache-control": "no-cache", "x-accel-buffering": "no", "connection": "keep-alive"}
    stream = event_stream(request.app.state.notifier, job_id, cursor, fetch, settings.sse_heartbeat_s, gate=gate_of(request.app))
    return StreamingResponse(stream, media_type="text/event-stream", headers=headers)


# ---------------- 仅开发 / 测试（正式环境不登记；api.md 5.8） ----------------


@dev_router.get("/dev/captcha-answer")
def dev_captcha_answer(captcha_id: str, db: Session = Depends(get_db, scope="function")):
    """仅开发 / 测试（正式环境没有这个接口）：自动测试读取校验码答案（PLAN-009-v1-F04.9 Q4）。"""
    return {"answer": captcha.dev_answer(db, captcha_id)}


@dev_router.get("/dev/outbox")
def dev_outbox(email: str, db: Session = Depends(get_db, scope="function")):
    rows = db.scalars(select(DevOutbox).where(DevOutbox.to_email == email.strip().lower()).order_by(DevOutbox.id.desc()).limit(1)).all()  # 只显示最近一次（用户验收要求）
    return {"notice": "仅开发环境：代替真实发信", "items": [{"subject": r.subject, "body": r.body, "created_at": r.created_at.isoformat()} for r in rows]}


app = create_app()
