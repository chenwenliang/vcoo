"""说明书：docs/reference/api-admin-ops.md 7.4；用户网站读的清单见 api.md 5.5（改这里时同步更新）。"""

from __future__ import annotations

from sqlalchemy import func, select, text, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from vco.app.admin import AdminPrincipal, audit, is_super, refuse
from vco.app.common import utcnow
from vco.domain import models_catalog as R
from vco.errors import AppError
from vco.ids import new_id
from vco.models import ModelOption

_LOCK = 0x5643_F184  # 数据库锁编号，不能和别的锁（建默认管理员、登录等）重复


def _lock(db: Session) -> None:
    db.execute(text("select pg_advisory_xact_lock(:k)"), {"k": _LOCK})


def _label(o: ModelOption) -> str:
    return f"{o.protocol} / {o.model}"


def _order():
    return (ModelOption.purpose, ModelOption.protocol, ModelOption.position, ModelOption.id)


def option_view(o: ModelOption) -> dict:
    return {
        "id": o.id,
        "purpose": o.purpose,
        "protocol": o.protocol,
        "model": o.model,
        "endpoint": o.endpoint,
        "tag": o.tag,
        "hint_zh": o.hint_zh,
        "hint_en": o.hint_en,
        "hint_ja": o.hint_ja,
        "position": o.position,
        "is_default": o.is_default,
        "enabled": o.enabled,
        "locked": o.protocol == R.SELF_HOSTED,
        "version": o.version,
        "updated_at": o.updated_at,
    }


def catalog() -> dict:
    return {"protocols": {p: list(v) for p, v in R.PROTOCOLS.items()}, "endpoints": dict(R.OFFICIAL_ENDPOINTS)}


def list_options(db: Session) -> list[dict]:
    return [option_view(o) for o in db.scalars(select(ModelOption).order_by(*_order()))]


def public_options(db: Session) -> list[dict]:
    rows = db.scalars(select(ModelOption).where(ModelOption.enabled.is_(True)).order_by(*_order()))
    return [
        {"purpose": o.purpose, "protocol": o.protocol, "model": o.model, "endpoint": o.endpoint, "tag": o.tag, "hint": {"zh": o.hint_zh, "en": o.hint_en, "ja": o.hint_ja}, "is_default": o.is_default}
        for o in rows
    ]


def _clean(purpose: str, protocol: str, model: str, endpoint: str | None, tag: str | None, hints: dict[str, str | None]) -> dict:
    R.check_protocol(purpose, protocol)
    if tag is not None and tag not in R.TAGS:
        raise AppError("request.invalid", details={"field": "tag"})
    out = {"protocol": protocol, "model": R.clean_model(model), "endpoint": R.clean_endpoint(endpoint), "tag": tag}
    for lang in R.HINT_LANGS:
        out[f"hint_{lang}"] = R.clean_hint(f"hint_{lang}", hints.get(lang))
    return out


def _same_endpoint(new: str | None, before: str | None) -> bool:
    if new == before:
        return True
    try:
        return before is not None and R.clean_endpoint(before) == new
    except AppError:
        return False


def _endpoint_gate(db: Session, p: AdminPrincipal, option_id: str | None, v: dict, before: str | None) -> None:
    """安全：用户选这个模型时地址自动填入，他的密钥会发往那里（PLAN-015-v1-C2 Q7）。"""
    if not _same_endpoint(v["endpoint"], before) and not is_super(db, p.admin.id):
        refuse(db, p.admin, "model_save", "model", option_id, f"{v['protocol']} / {v['model']}", "denied_super", "admin.super_only")


def _taken(db: Session, purpose: str, protocol: str, model: str, except_id: str | None) -> bool:
    q = select(ModelOption.id).where(ModelOption.purpose == purpose, ModelOption.protocol == protocol, func.lower(ModelOption.model) == model.lower())
    if except_id:
        q = q.where(ModelOption.id != except_id)
    return db.scalar(q.limit(1)) is not None


def _next_position(db: Session, purpose: str, protocol: str) -> int:
    top = db.scalar(select(func.max(ModelOption.position)).where(ModelOption.purpose == purpose, ModelOption.protocol == protocol))
    return 0 if top is None else top + 1


def _clear_default(db: Session, purpose: str, protocol: str, except_id: str) -> None:
    db.execute(update(ModelOption).where(ModelOption.purpose == purpose, ModelOption.protocol == protocol, ModelOption.is_default.is_(True), ModelOption.id != except_id).values(is_default=False))


def _flush(db: Session) -> None:
    try:
        with db.begin_nested():
            db.flush()
    except IntegrityError as e:  # 有锁时不会发生；万一（如直接改了数据库）也不报 500
        raise AppError("admin.model_taken") from e


def create_option(db: Session, p: AdminPrincipal, purpose: str, protocol: str, model: str, endpoint: str | None, tag: str | None, hints: dict[str, str | None], is_default: bool, enabled: bool) -> dict:
    if purpose not in R.PURPOSES:
        raise AppError("request.invalid", details={"field": "purpose"})
    v = _clean(purpose, protocol, model, endpoint, tag, hints)
    _check_default(is_default, enabled, False)
    _endpoint_gate(db, p, None, v, None)
    _lock(db)
    if _taken(db, purpose, v["protocol"], v["model"], None):
        raise AppError("admin.model_taken")
    o = ModelOption(id=new_id("mop"), purpose=purpose, position=_next_position(db, purpose, v["protocol"]), is_default=is_default, enabled=enabled, **v)
    if is_default:
        _clear_default(db, purpose, v["protocol"], o.id)
    db.add(o)
    _flush(db)
    audit(db, p.admin, "model_save", "model", o.id, _label(o))
    db.refresh(o)
    return option_view(o)


def _check_default(is_default: bool, enabled: bool, already_default: bool) -> None:
    if is_default and not enabled and not already_default:
        raise AppError("request.invalid", details={"field": "is_default"})


def _locked_option(db: Session, option_id: str, version: int) -> ModelOption:
    _lock(db)
    o = db.get(ModelOption, option_id, with_for_update=True, populate_existing=True)
    if o is None:
        raise AppError("not_found")
    if o.version != version:
        raise AppError("admin.conflict")
    return o


def _touch(o: ModelOption) -> None:
    o.version += 1
    o.updated_at = utcnow()


def update_option(db: Session, p: AdminPrincipal, option_id: str, protocol: str, model: str, endpoint: str | None, tag: str | None, hints: dict[str, str | None], is_default: bool, enabled: bool, version: int) -> dict:
    o = _locked_option(db, option_id, version)
    if o.protocol == R.SELF_HOSTED:
        raise AppError("admin.model_locked")
    v = _clean(o.purpose, protocol, model, endpoint, tag, hints)
    _endpoint_gate(db, p, o.id, v, o.endpoint)
    _check_default(is_default, enabled, o.is_default and v["protocol"] == o.protocol)  # 换到别的服务类型 = 在那一组新设默认（复核低-A）
    was_enabled = o.enabled
    if _taken(db, o.purpose, v["protocol"], v["model"], o.id):
        raise AppError("admin.model_taken")
    # 先取消目标那组原来的默认、算好位置，再改这一行：改了的行会在下一条查询前先写进库，
    # 默认的那一行换到别的服务类型时就会和那组原来的默认撞上唯一索引（审查中-1）
    if is_default:
        _clear_default(db, o.purpose, v["protocol"], o.id)
    position = _next_position(db, o.purpose, v["protocol"]) if v["protocol"] != o.protocol else o.position
    for k, val in v.items():
        setattr(o, k, val)
    o.position, o.is_default, o.enabled = position, is_default, enabled
    _touch(o)
    _flush(db)
    audit(db, p.admin, "model_disable" if was_enabled and not enabled else "model_save", "model", o.id, _label(o))
    return option_view(o)


def set_enabled(db: Session, p: AdminPrincipal, option_id: str, enabled: bool, version: int) -> dict:
    o = _locked_option(db, option_id, version)
    if o.protocol == R.SELF_HOSTED:
        raise AppError("admin.model_locked")
    o.enabled = enabled
    _touch(o)
    db.flush()
    audit(db, p.admin, "model_save" if enabled else "model_disable", "model", o.id, _label(o))
    return option_view(o)


def move_option(db: Session, p: AdminPrincipal, option_id: str, direction: int, version: int, neighbor_id: str, neighbor_version: int) -> list[dict]:
    o = _locked_option(db, option_id, version)
    group = list(db.scalars(select(ModelOption).where(ModelOption.purpose == o.purpose, ModelOption.protocol == o.protocol).order_by(ModelOption.position, ModelOption.id).with_for_update()))
    i = next(k for k, x in enumerate(group) if x.id == o.id)
    j = i + direction
    if direction not in (-1, 1) or not 0 <= j < len(group):
        raise AppError("request.invalid", details={"field": "direction"})
    nb = group[j]
    if nb.id != neighbor_id or nb.version != neighbor_version:
        raise AppError("admin.conflict")
    group[i], group[j] = group[j], group[i]
    for k, x in enumerate(group):  # 顺带整理位置号：以前有并列的也能交换
        x.position = k
    _touch(o)
    _touch(nb)
    db.flush()
    audit(db, p.admin, "model_move", "model", o.id, _label(o))
    return [option_view(x) for x in group]
