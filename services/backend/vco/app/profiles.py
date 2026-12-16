"""说明书：docs/reference/api.md 5.2–5.4（改这里时同步更新）。密钥只写不读：保存后只返回掩码。"""

from __future__ import annotations

import math
import threading
from collections.abc import Callable
from contextlib import AbstractContextManager, nullcontext
from datetime import timedelta
from typing import Literal

import httpx
from pydantic import BaseModel, Field
from sqlalchemy import delete, select, update
from sqlalchemy.orm import Session

from vco import security
from vco.adapters.http_call import deadline
from vco.adapters.models import SUPPORTED, run_capability_test
from vco.app.common import audit, rate_limit, utcnow
from vco.app.jobs import block_jobs_using_profile
from vco.config import Settings
from vco.db import SlotLost
from vco.domain.endpoints import Resolver, check_endpoint
from vco.domain.pricing import endpoint_host
from vco.errors import AppError
from vco.ids import new_id
from vco.models import ModelProfile, ProviderBudget, ProviderCredential, UsageRecord

TEST_MARK_SLACK_S = 30
# 测试连接这些失败不说明模型不行：保留以前验证通过的能力结论，只记这次失败（DEC-011 ④；余额不足按 PLAN-015-v1-A3 Q3）
KEEP_CAPABILITIES_ON = frozenset({"model.rate_limited", "model.timeout", "model.network_error", "model.provider_error", "model.quota_exceeded"})

Protocol = Literal["openai_compatible", "gemini", "anthropic", "whisperx"]
Purpose = Literal["translation", "asr"]


class ProfileInput(BaseModel):
    purpose: Purpose
    protocol: Protocol
    endpoint: str = Field(min_length=1, max_length=500)
    model: str = Field(min_length=1, max_length=200, pattern=r"^[A-Za-z0-9._:/@+-]+$")
    api_key: str | None = Field(default=None, max_length=1000)


def view(db: Session, p: ModelProfile) -> dict:
    cred = db.get(ProviderCredential, p.credential_id) if p.credential_id else None
    return {
        "id": p.id,
        "purpose": p.purpose,
        "protocol": p.protocol,
        "endpoint": p.endpoint,
        "model": p.model,
        "has_key": cred is not None,
        "key_mask": cred.mask if cred else None,
        "capabilities": p.capabilities or {},
        "usable": usable(db, p),
        "test_status": p.test_status,
        "test_error_code": p.test_error_code,
        "tested_at": p.tested_at.isoformat() if p.tested_at else None,
    }


def usable(db: Session, p: ModelProfile) -> bool:
    if not p.credential_id:
        return False
    cap = "translate" if p.purpose == "translation" else "asr_timestamps"
    return (p.capabilities or {}).get(cap) == SUPPORTED


def list_profiles(db: Session, user_id: str) -> list[dict]:
    rows = db.scalars(select(ModelProfile).where(ModelProfile.owner_id == user_id).order_by(ModelProfile.purpose)).all()
    return [view(db, p) for p in rows]


def _own(db: Session, user_id: str, profile_id: str, lock: bool | dict = False) -> ModelProfile:
    p = db.get(ModelProfile, profile_id, with_for_update=lock)
    if p is None or p.owner_id != user_id:
        raise AppError("not_found")
    return p


def save_profile(db: Session, settings: Settings, user_id: str, inp: ProfileInput, resolver: Resolver | None = None) -> dict:
    if inp.protocol == "whisperx" and inp.purpose != "asr":
        raise AppError("request.invalid", "WhisperX（自建）只用于语音识别")
    endpoint = check_endpoint(inp.endpoint, public_instance=settings.public_instance, allowlist=settings.model_endpoint_allowlist, resolver=resolver)
    key = (inp.api_key or "").strip() or None
    if key is not None and (len(key) < 8 or any(c.isspace() for c in key)):
        raise AppError("request.invalid", "密钥格式不正确", {"field": "api_key"})
    # 翻译服务与语音识别的模型名称不能相同（2026-10-08 用户验收要求，ISS-014）
    other = db.scalars(select(ModelProfile).where(ModelProfile.owner_id == user_id, ModelProfile.purpose != inp.purpose)).first()
    if other is not None and other.model.strip().lower() == inp.model.strip().lower():
        raise AppError("profile.model_duplicate", details={"field": "model"})
    p = db.scalars(select(ModelProfile).where(ModelProfile.owner_id == user_id, ModelProfile.purpose == inp.purpose).with_for_update()).first()
    old_cred = db.get(ProviderCredential, p.credential_id) if p and p.credential_id else None
    # 凭据绑定地址与协议：地址或协议变了必须重新输入密钥
    if key is None and (old_cred is None or old_cred.endpoint != endpoint or old_cred.protocol != inp.protocol):
        raise AppError("profile.key_required")
    if p is None:
        p = ModelProfile(id=new_id("mp"), owner_id=user_id, purpose=inp.purpose, protocol=inp.protocol, endpoint=endpoint, model=inp.model)
        db.add(p)
        db.flush()
    changed = (p.protocol, p.endpoint, p.model) != (inp.protocol, endpoint, inp.model) or key is not None or not p.capabilities
    p.protocol, p.endpoint, p.model = inp.protocol, endpoint, inp.model
    if changed:
        db.execute(delete(ProviderBudget).where(ProviderBudget.profile_id == p.id))  # 限额按新服务重建（S2a 引擎）
    if key is not None:
        cred_id = new_id("cred")
        ct, nonce, ver = security.encrypt_secret(settings, user_id, cred_id, endpoint, key)
        db.add(ProviderCredential(id=cred_id, owner_id=user_id, protocol=inp.protocol, endpoint=endpoint, encrypted_secret=ct, nonce=nonce, key_version=ver, mask=security.mask_secret(key)))
        db.flush()
        p.credential_id = cred_id
        if old_cred is not None:
            db.delete(old_cred)
    if changed:
        p.capabilities, p.test_status, p.test_error_code, p.tested_at = {}, "untested", None, None
    p.updated_at = utcnow()
    audit(db, user_id, "profile.save", p.id)
    return view(db, p)


def delete_key(db: Session, user_id: str, profile_id: str) -> dict:
    p = _own(db, user_id, profile_id, lock=True)
    if p.credential_id:
        cred = db.get(ProviderCredential, p.credential_id)
        p.credential_id = None
        if cred is not None:
            db.delete(cred)
        p.capabilities, p.test_status, p.test_error_code = {}, "untested", None
        block_jobs_using_profile(db, user_id, p.id, "configuration.key_missing")
        audit(db, user_id, "profile.delete_key", p.id)
    return view(db, p)


def delete_profile(db: Session, user_id: str, profile_id: str) -> None:
    p = _own(db, user_id, profile_id, lock=True)
    block_jobs_using_profile(db, user_id, p.id, "configuration.profile_missing")
    cred = db.get(ProviderCredential, p.credential_id) if p.credential_id else None
    db.delete(p)
    if cred is not None:
        db.delete(cred)
    audit(db, user_id, "profile.delete", profile_id)


def _testing_wait(settings: Settings, p: ModelProfile) -> int:
    if p.test_started_at is None:
        return 0
    left = (p.test_started_at + timedelta(seconds=settings.profile_test_total_s + TEST_MARK_SLACK_S) - utcnow()).total_seconds()
    return max(0, math.ceil(left))


def _clear_mark(db: Session, owner_id: str, profile_id: str, started, usage: list[dict] = ()) -> None:
    """出错后：撤回这次没提交的内容，清掉自己这次的“正在测试”标记（配置已删或标记已不是这次的就不动），
    补记传入的费用（只有结束阶段出错时传入；配置已删时配置编号留空），单独提交。调用阶段的意外不补记，见 ISS-215。"""
    db.rollback()
    db.execute(update(ModelProfile).where(ModelProfile.id == profile_id, ModelProfile.test_started_at == started).values(test_started_at=None))
    live = db.get(ModelProfile, profile_id) is not None
    for u in usage:
        db.add(UsageRecord(owner_id=owner_id, profile_id=profile_id if live else None, **u))
    db.commit()


def test_profile(
    db: Session,
    settings: Settings,
    user_id: str,
    profile_id: str,
    http: httpx.Client,
    resolver: Resolver | None = None,
    seats: threading.Semaphore | None = None,
    lend_slot: Callable[[], AbstractContextManager[None]] | None = None,
) -> dict:
    """分三段（PLAN-015-v1-A2，ISS-135）：调模型服务时不占数据库连接、不锁配置。
    配置行用 FOR NO KEY UPDATE，不挡处理程序写引用它的费用 / 工作项 / 限额。
    接口传入 seats、lend_slot（ISS-214）：等回答时先占一个同时测试的位置、再把数据库名额还回去。"""
    # ① 开始
    p = _own(db, user_id, profile_id, lock={"key_share": True})
    if not p.credential_id:
        raise AppError("profile.key_required")
    wait = _testing_wait(settings, p)
    if wait:
        raise AppError("auth.rate_limited", details={"retry_after_s": wait})  # 同一份配置同时只测一次（Q2）
    rate_limit(db, f"profile_test:{user_id}", 3600, settings.profile_test_per_user_hour)  # 每人每小时（Q1）
    cred = db.get(ProviderCredential, p.credential_id)
    assert cred is not None
    snap = (p.protocol, p.endpoint, p.model, p.credential_id)
    protocol, endpoint, model, purpose = p.protocol, p.endpoint, p.model, p.purpose
    secret = (cred.id, cred.endpoint, cred.encrypted_secret, cred.nonce, cred.key_version)
    started = utcnow()
    p.test_started_at = started
    db.commit()
    # ② 调用（不占数据库）
    try:
        if seats is not None and not seats.acquire(blocking=False):
            raise AppError("service.unavailable", "同时测试连接的太多")
        try:
            with (lend_slot or nullcontext)():
                # 执行前再次检查地址（DNS 可能已变化）
                check_endpoint(endpoint, public_instance=settings.public_instance, allowlist=settings.model_endpoint_allowlist, resolver=resolver)
                key = security.decrypt_secret(settings, user_id, *secret)
                with deadline(settings.profile_test_total_s):
                    result = run_capability_test(http, protocol, purpose, endpoint, model, key)
                del key
        finally:
            if seats is not None:
                seats.release()
    except SlotLost:
        raise  # 名额没拿回来，不能再用数据库：结果、费用不写，标记到期自动失效（PLAN-032-v1 Q2 = B）
    except BaseException:
        _clear_mark(db, user_id, profile_id, started)
        raise
    # ③ 结束：到提交为止都在出错保护里（独立审查 M1）
    usage = [dict(protocol=protocol, model=model, endpoint_host=endpoint_host(endpoint), operation=a.operation, tokens_in=a.tokens_in, tokens_out=a.tokens_out, audio_ms=a.audio_ms, outcome=a.outcome, error_code=a.error, request_id=a.request_id) for a in result.attempts]
    try:
        p = db.get(ModelProfile, profile_id, with_for_update={"key_share": True}, populate_existing=True)
        live = p is not None and p.owner_id == user_id
        for u in usage:
            db.add(UsageRecord(owner_id=user_id, profile_id=profile_id if live else None, **u))
        if not live:
            audit(db, user_id, "profile.test", profile_id, "gone")
            db.commit()
            raise AppError("not_found")
        if p.test_started_at == started:
            p.test_started_at = None
        if (p.protocol, p.endpoint, p.model, p.credential_id) != snap:
            # 测试期间配置改了 / 密钥删了：这次结果属于旧配置，不采用（Q3）
            audit(db, user_id, "profile.test", p.id, "changed")
            db.commit()
            raise AppError("profile.changed_during_test")
        p.tested_at = utcnow()
        if result.error_code:
            p.test_status, p.test_error_code = "failed", result.error_code
            if result.error_code not in KEEP_CAPABILITIES_ON:
                p.capabilities = {}
        else:
            p.capabilities, p.test_status, p.test_error_code = result.capabilities, "passed", None
        audit(db, user_id, "profile.test", p.id, "ok" if not result.error_code else "error")
        out = view(db, p)
        db.commit()
    except AppError:
        raise
    except BaseException:
        _clear_mark(db, user_id, profile_id, started, usage)
        raise
    if result.retry_after_s:
        out["retry_after_s"] = result.retry_after_s
    return out
