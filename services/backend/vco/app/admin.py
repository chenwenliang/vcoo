"""说明书：docs/reference/api.md 6.2–6.9（改这里时同步更新）。"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import NoReturn

from sqlalchemy import delete, exists, func, select, text, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from vco import security
from vco.app import captcha
from vco.app import login_attempts as attempts
from vco.app.common import rate_retry, utcnow
from vco.config import Settings
from vco.domain import admin as rules
from vco.errors import AppError
from vco.ids import new_id
from vco.models import AdminAuditLog, AdminLoginFailure, AdminRole, AdminSession, AdminUser, AdminUserRole

DEFAULT_ACCOUNT = "admin"
SUPER_ROLE_NAME = "超级管理员"  # 界面上按 is_super 显示各语言的名称
_BOOTSTRAP_LOCK = 0x5643_4F18  # 建默认管理员时的数据库锁编号（同时启动多个 API 进程也只建一个）
AUDIT_PAGE_MAX = 100


# ---------------- 操作记录（D15：只追加） ----------------


def audit(db: Session, admin: AdminUser | None, action: str, target_type: str | None = None, target_id: str | None = None, target_label: str | None = None, result: str = "ok") -> None:
    db.add(
        AdminAuditLog(
            admin_id=admin.id if admin else None,
            account=(admin.account if admin else "")[:64],
            action=action,
            target_type=target_type,
            target_id=(target_id or None) and target_id[:64],  # 编号来自请求地址，可能很长（列宽 64）
            target_label=(target_label or None) and target_label[:200],
            result=result,
        )
    )


def refuse(db: Session, admin: AdminUser, action: str, target_type: str | None, target_id: str | None, label: str | None, result: str, code: str, details: dict | None = None) -> NoReturn:
    db.rollback()
    audit(db, admin, action, target_type, target_id, label, result=result)
    db.commit()
    raise AppError(code, details=details)


def refuse_menu(db: Session, admin: AdminUser, menu: str) -> NoReturn:
    refuse(db, admin, "access_denied", "menu", menu, menu, "denied", "admin.forbidden", {"menu": menu})


# ---------------- 默认管理员 ----------------


def ensure_bootstrap(db: Session, settings: Settings) -> None:
    db.execute(text("select pg_advisory_xact_lock(:k)"), {"k": _BOOTSTRAP_LOCK})
    role = db.scalars(select(AdminRole).where(AdminRole.is_super)).first()
    if role is None:
        role = AdminRole(id=new_id("rol"), name=SUPER_ROLE_NAME, menus=list(rules.MENUS), is_super=True)
        db.add(role)
        db.flush()
    if db.scalar(select(func.count()).select_from(AdminUser)) == 0:
        a = AdminUser(id=new_id("adm"), account=DEFAULT_ACCOUNT, password_hash=security.hash_password(settings.admin_initial_password), must_change_password=True)
        db.add(a)
        db.flush()
        db.add(AdminUserRole(admin_id=a.id, role_id=role.id))


# ---------------- 登录与会话 ----------------


@dataclass
class AdminLogin:
    admin: AdminUser
    token: str
    csrf: str


def login(db: Session, settings: Settings, raw_account: str, password: str, captcha_id: str, captcha_answer: str, client_ip: str) -> AdminLogin:
    account = rules.normalize_account(raw_account)[:64]
    if not account or not password or len(password) > 128:
        raise AppError("request.invalid", "账号或密码格式不正确")
    ip_key = f"admin_login_fail_ip:{client_ip}"
    retry = rate_retry(db, ip_key, 3600, settings.admin_login_fail_per_ip_hour)
    if retry:
        raise AppError("auth.rate_limited", details={"retry_after_s": retry})
    captcha.check(db, settings, captcha_id, captcha_answer)
    attempt = attempts.begin(db, AdminLoginFailure.account, account, client_ip[:64], settings.admin_login_max_failures, settings.admin_login_lock_s, "admin.login_locked")
    admin = db.scalars(select(AdminUser).where(AdminUser.account == account)).first()
    checked = admin.password_hash if admin else None
    ok = security.verify_password(password, checked)
    if ok:
        # ISS-152：核对密码不加锁（慢）；建会话前锁住管理员行再看一次密码有没有在核对之后被改过（重置、改密码）
        admin = db.get(AdminUser, admin.id, with_for_update={"key_share": True}, populate_existing=True)
        ok = admin is not None and admin.password_hash == checked
    if not ok:
        if admin is not None:  # 只记已有的账号（原型同样）：账号不存在时输入的可能是密码，不能写进操作记录（独立审查中-2）
            audit(db, admin, "login_failed", result="failed")
        attempt.failed(ip_key, "admin.bad_credentials")
    attempt.succeeded()
    if admin.disabled_at is not None:
        audit(db, admin, "login_failed", result="failed")
        db.commit()
        raise AppError("admin.disabled")
    now = utcnow()
    admin.last_login_at = now
    token, csrf = security.new_token(), security.new_token(24)
    db.add(AdminSession(id=new_id("ads"), admin_id=admin.id, token_hash=security.token_hash(token), csrf_hash=security.token_hash(csrf), last_used_at=now))
    audit(db, admin, "login")
    return AdminLogin(admin, token, csrf)


@dataclass
class AdminPrincipal:
    admin: AdminUser
    session_id: str
    csrf_hash: str
    menus: frozenset[str]


def principal_from_token(db: Session, settings: Settings, token: str, background: bool = False) -> AdminPrincipal:
    s = db.scalars(select(AdminSession).where(AdminSession.token_hash == security.token_hash(token))).first()
    now = utcnow()
    if s is None or s.revoked_at is not None:
        raise AppError("admin.session_expired")
    if now - s.last_used_at > timedelta(seconds=settings.admin_idle_s):
        s.revoked_at, s.revoked_reason = now, "idle"
        db.commit()
        raise AppError("admin.session_expired", details={"reason": "idle"})
    if now - s.created_at > timedelta(seconds=settings.admin_session_max_s):
        s.revoked_at, s.revoked_reason = now, "max_age"
        db.commit()
        raise AppError("admin.session_expired")
    admin = db.get(AdminUser, s.admin_id)
    if admin is None or admin.disabled_at is not None:
        raise AppError("admin.session_expired")
    if not background:
        _touch(db, s.id, now)
    return AdminPrincipal(admin, s.id, s.csrf_hash, frozenset(menus_of(db, admin.id)))


def _touch(db: Session, session_id: str, now: datetime) -> None:
    """在独立的短事务里提交，不把这一行锁到请求结束：否则两个管理员同时停用对方会互等（实测死锁）。"""
    with db.get_bind().connect() as conn:
        conn.execute(update(AdminSession).where(AdminSession.id == session_id).values(last_used_at=now))
        conn.commit()


def menus_of(db: Session, admin_id: str) -> list[str]:
    roles = db.scalars(select(AdminRole).join(AdminUserRole, AdminUserRole.role_id == AdminRole.id).where(AdminUserRole.admin_id == admin_id)).all()
    have = set(rules.MENUS) if any(r.is_super for r in roles) else {m for r in roles for m in r.menus}
    return [m for m in rules.MENUS if m in have]


def is_super(db: Session, admin_id: str) -> bool:
    return bool(db.scalar(select(exists().where(AdminUserRole.admin_id == admin_id, AdminUserRole.role_id == AdminRole.id, AdminRole.is_super))))


def logout(db: Session, token: str) -> None:
    s = db.scalars(select(AdminSession).where(AdminSession.token_hash == security.token_hash(token), AdminSession.revoked_at.is_(None))).first()
    if s is None:
        return
    s.revoked_at, s.revoked_reason = utcnow(), "logout"
    audit(db, db.get(AdminUser, s.admin_id), "logout")


def _revoke_sessions(db: Session, admin_id: str, reason: str, keep: str | None = None) -> None:
    q = update(AdminSession).where(AdminSession.admin_id == admin_id, AdminSession.revoked_at.is_(None))
    if keep is not None:
        q = q.where(AdminSession.id != keep)
    db.execute(q.values(revoked_at=utcnow(), revoked_reason=reason))


def _check_new_password(settings: Settings, password: str, current: str | None = None) -> None:
    problem = rules.password_problem(password, settings.admin_password_min_len, settings.admin_password_max_len, current)
    if problem:
        raise AppError("request.invalid", "新密码不符合要求", {"field": "new_password", "reason": problem})


def change_own_password(db: Session, settings: Settings, p: AdminPrincipal, current: str, new: str) -> None:
    """拿到锁后重新读管理员（ISS-151）：排队期间被重置了密码，要按重置后的密码核对，不能用旧密码改掉新密码。"""
    admin = db.get(AdminUser, p.admin.id, with_for_update={"key_share": True}, populate_existing=True)
    # 排队期间可能刚被停用或被重置（C2 审查低-5）
    me = db.get(AdminSession, p.session_id, populate_existing=True)
    if admin is None or admin.disabled_at is not None or me is None or me.revoked_at is not None:
        raise AppError("admin.session_expired")
    if not security.verify_password(current, admin.password_hash):
        raise AppError("request.invalid", "当前密码不正确", {"field": "current_password", "reason": "wrong"})
    _check_new_password(settings, new, current)
    admin.password_hash = security.hash_password(new)
    admin.must_change_password = False
    admin.version += 1
    _revoke_sessions(db, admin.id, "password_change", keep=p.session_id)
    audit(db, admin, "password_change", "admin", admin.id, admin.account)


# ---------------- 权限管理：管理员 ----------------


def _roles_by_admin(db: Session) -> dict[str, list[AdminRole]]:
    out: dict[str, list[AdminRole]] = {}
    for admin_id, role in db.execute(select(AdminUserRole.admin_id, AdminRole).join(AdminRole, AdminRole.id == AdminUserRole.role_id)).all():
        out.setdefault(admin_id, []).append(role)
    return out


def admin_view(a: AdminUser, roles: list[AdminRole]) -> dict:
    return {
        "id": a.id,
        "account": a.account,
        "display_name": a.display_name,
        "roles": [{"id": r.id, "name": r.name, "is_super": r.is_super} for r in sorted(roles, key=lambda r: (not r.is_super, r.created_at))],
        "disabled": a.disabled_at is not None,
        "must_change_password": a.must_change_password,
        "last_login_at": a.last_login_at,
        "created_at": a.created_at,
        "version": a.version,
    }


def list_admins(db: Session) -> list[dict]:
    roles = _roles_by_admin(db)
    return [admin_view(a, roles.get(a.id, [])) for a in db.scalars(select(AdminUser).order_by(AdminUser.created_at, AdminUser.account)).all()]


def _load_roles(db: Session, role_ids: list[str]) -> list[AdminRole]:
    ids = list(dict.fromkeys(role_ids))
    if not ids:
        raise AppError("request.invalid", "至少选一个角色", {"field": "role_ids"})
    # 锁住所选角色（FOR KEY SHARE）：同时有人删除这个角色时排队，删完后这里读不到，回答“角色不存在”而不是内部错误（独立审查低-1）
    roles = db.scalars(select(AdminRole).where(AdminRole.id.in_(ids)).with_for_update(read=True, key_share=True)).all()
    if len(roles) != len(ids):
        raise AppError("request.invalid", "角色不存在", {"field": "role_ids"})
    return list(roles)


def _locked_admin(db: Session, admin_id: str, version: int) -> AdminUser:
    # 只锁“改账户内容”这一级（FOR NO KEY UPDATE），不挡只读管理员行或新建引用它的行（如分配角色）；登录建会话前也锁这一行，会排在后面（ISS-152）
    a = db.get(AdminUser, admin_id, with_for_update={"key_share": True}, populate_existing=True)
    if a is None:
        raise AppError("not_found")
    if a.version != version:
        raise AppError("admin.conflict")
    return a


def _lock_super(db: Session) -> AdminRole:
    return db.scalars(select(AdminRole).where(AdminRole.is_super).with_for_update()).one()


def _ensure_super_left(db: Session, super_role: AdminRole) -> None:
    """保底：按 PLAN-015-v1-A1 的规则（只有能用的超级管理员能动超级管理员、不能对自己这样做）正常走不到这里。"""
    db.flush()
    n = db.scalar(
        select(func.count())
        .select_from(AdminUser)
        .join(AdminUserRole, AdminUserRole.admin_id == AdminUser.id)
        .where(AdminUserRole.role_id == super_role.id, AdminUser.disabled_at.is_(None))
    )
    if not n:
        raise AppError("admin.last_super")


# 被拒绝时操作记录的结果（PLAN-015-v1-A1 C6）：都以 denied 开头，按前缀能统计全部拒绝
_DENIED = {"admin.super_only": "denied_super", "admin.out_of_scope": "denied_scope", "admin.self_super": "denied_self"}


@dataclass
class _PermGate:
    db: Session
    p: AdminPrincipal
    action: str
    target_type: str
    target_id: str | None
    label: str | None
    super_role: AdminRole
    is_super: bool
    menus: frozenset[str]

    def require_super(self) -> None:
        if not self.is_super:
            self.deny("admin.super_only")

    def require_within(self, menus: Iterable[str]) -> None:
        if not self.is_super and not set(menus) <= self.menus:
            self.deny("admin.out_of_scope")

    def deny(self, code: str) -> NoReturn:
        label = self.label
        if label is None and self.target_id:
            model, col = (AdminUser, AdminUser.account) if self.target_type == "admin" else (AdminRole, AdminRole.name)
            label = self.db.scalar(select(col).where(model.id == self.target_id))
        refuse(self.db, self.p.admin, self.action, self.target_type, self.target_id, label, _DENIED[code], code)


def _perm_gate(db: Session, p: AdminPrincipal, action: str, target_type: str, target_id: str | None = None, label: str | None = None) -> _PermGate:
    """PLAN-015-v1-A1 第五节：先作废请求开头读进会话的对象，排队后才按数据库最新状态确认调用者。"""
    db.expire_all()
    super_role = _lock_super(db)
    me = db.get(AdminUser, p.admin.id)
    s = db.get(AdminSession, p.session_id)
    if me is None or me.disabled_at is not None or s is None or s.revoked_at is not None:
        raise AppError("admin.session_expired")
    menus = frozenset(menus_of(db, me.id))
    if "perm" not in menus:
        refuse_menu(db, p.admin, "perm")
    is_super = bool(db.scalar(select(exists().where(AdminUserRole.admin_id == me.id, AdminUserRole.role_id == super_role.id))))
    return _PermGate(db, p, action, target_type, target_id, label, super_role, is_super, menus)


def create_admin(db: Session, settings: Settings, p: AdminPrincipal, raw_account: str, display_name: str, role_ids: list[str]) -> tuple[dict, str]:
    account = rules.normalize_account(raw_account)
    if not rules.account_ok(account):
        raise AppError("request.invalid", "账号格式不正确", {"field": "account"})
    password = rules.generate_password(settings.admin_generated_password_len)
    pw_hash = security.hash_password(password)  # 慢哈希放在排队之前，不占锁
    g = _perm_gate(db, p, "admin_create", "admin", label=account)
    roles = _load_roles(db, role_ids)
    if any(r.is_super for r in roles):
        g.require_super()
    g.require_within(m for r in roles for m in r.menus)
    a = AdminUser(id=new_id("adm"), account=account, display_name=display_name.strip()[:64], password_hash=pw_hash, must_change_password=True)
    try:
        with db.begin_nested():
            db.add(a)
            db.flush()
    except IntegrityError as e:
        raise AppError("admin.account_taken") from e
    for r in roles:
        db.add(AdminUserRole(admin_id=a.id, role_id=r.id))
    audit(db, p.admin, "admin_create", "admin", a.id, a.account)
    db.flush()
    return admin_view(a, roles), password


def set_admin_roles(db: Session, p: AdminPrincipal, admin_id: str, role_ids: list[str], version: int) -> dict:
    g = _perm_gate(db, p, "admin_roles", "admin", admin_id)
    if admin_id == p.admin.id and g.is_super and g.super_role.id not in role_ids:
        g.deny("admin.self_super")
    g.require_super()  # 已存在的账号只有超级管理员能管理（PLAN-015-v1-A1 C 类）
    a = _locked_admin(db, admin_id, version)
    roles = _load_roles(db, role_ids)
    db.execute(delete(AdminUserRole).where(AdminUserRole.admin_id == a.id))
    for r in roles:
        db.add(AdminUserRole(admin_id=a.id, role_id=r.id))
    a.version += 1
    _ensure_super_left(db, g.super_role)
    audit(db, p.admin, "admin_roles", "admin", a.id, a.account)
    return admin_view(a, roles)


def set_admin_disabled(db: Session, p: AdminPrincipal, admin_id: str, disabled: bool, version: int) -> dict:
    if disabled and admin_id == p.admin.id:
        raise AppError("admin.self_disable")
    g = _perm_gate(db, p, "admin_disable" if disabled else "admin_enable", "admin", admin_id)
    g.require_super()
    a = _locked_admin(db, admin_id, version)
    a.disabled_at = utcnow() if disabled else None
    a.version += 1
    if disabled:
        _revoke_sessions(db, a.id, "disabled")
        _ensure_super_left(db, g.super_role)
    audit(db, p.admin, "admin_disable" if disabled else "admin_enable", "admin", a.id, a.account)
    return admin_view(a, _roles_by_admin(db).get(a.id, []))


def reset_admin_password(db: Session, settings: Settings, p: AdminPrincipal, admin_id: str, version: int) -> tuple[dict, str]:
    """加锁顺序与登录、维护清理一致：先输错记录、再管理员行、最后作废登录（ISS-152、ISS-153）。"""
    if admin_id == p.admin.id:
        raise AppError("admin.self_reset")
    password = rules.generate_password(settings.admin_generated_password_len)
    pw_hash = security.hash_password(password)  # 慢哈希放在排队之前，不占锁
    g = _perm_gate(db, p, "admin_reset_password", "admin", admin_id)
    g.require_super()
    account = db.scalar(select(AdminUser.account).where(AdminUser.id == admin_id))
    if account is None:
        raise AppError("not_found")
    db.execute(delete(AdminLoginFailure).where(AdminLoginFailure.account == account))
    a = _locked_admin(db, admin_id, version)
    _revoke_sessions(db, admin_id, "password_reset")
    a.password_hash = pw_hash
    a.must_change_password = True
    a.version += 1
    audit(db, p.admin, "admin_reset_password", "admin", a.id, a.account)
    return admin_view(a, _roles_by_admin(db).get(a.id, [])), password


# ---------------- 服务器上的超级管理员恢复命令（ISS-154；命令在 vco/cli/recover_admin.py，说明书 modules.md 1.17） ----------------


@dataclass
class SuperState:
    account: str
    disabled: bool
    locked: bool  # 有来源因输错被锁定


def _locked_accounts(db: Session, accounts: list[str]) -> set[str]:
    return set(db.scalars(select(AdminLoginFailure.account).where(AdminLoginFailure.account.in_(accounts), AdminLoginFailure.locked_until > utcnow())))


def super_accounts(db: Session) -> list[SuperState]:
    rows = db.scalars(
        select(AdminUser).join(AdminUserRole, AdminUserRole.admin_id == AdminUser.id).join(AdminRole, AdminRole.id == AdminUserRole.role_id).where(AdminRole.is_super).order_by(AdminUser.account)
    ).all()
    locked = _locked_accounts(db, [a.account for a in rows])
    return [SuperState(a.account, a.disabled_at is not None, a.account in locked) for a in rows]


def _super_target(db: Session, raw_account: str, lock: bool) -> AdminUser:
    """lock=True 时先锁超级管理员角色（与后台权限管理的写操作同一把锁），锁好以后再判断是不是超级管理员。"""
    q = select(AdminRole).where(AdminRole.is_super)
    role = db.scalars(q.with_for_update() if lock else q).first()
    if role is None:
        raise AppError("not_found", "还没有超级管理员角色", {"reason": "no_super_role"})
    a = db.scalars(select(AdminUser).where(AdminUser.account == rules.normalize_account(raw_account))).first()
    if a is None:
        raise AppError("not_found", "找不到这个管理员账号", {"reason": "no_account"})
    if not db.scalar(select(exists().where(AdminUserRole.admin_id == a.id, AdminUserRole.role_id == role.id))):
        raise AppError("request.invalid", "只能救超级管理员", {"field": "account", "reason": "not_super"})
    return a


def recover_target(db: Session, raw_account: str) -> SuperState:
    a = _super_target(db, raw_account, lock=False)
    return SuperState(a.account, a.disabled_at is not None, a.account in _locked_accounts(db, [a.account]))


def _recover_begin(db: Session, settings: Settings, raw_account: str) -> AdminUser:
    db.execute(text("select set_config('lock_timeout', :v, true)"), {"v": f"{max(1, round(settings.admin_recover_lock_timeout_s * 1000))}ms"})
    return _super_target(db, raw_account, lock=True)


def _recover_lock_row(db: Session, admin_id: str) -> AdminUser:
    a = db.get(AdminUser, admin_id, with_for_update={"key_share": True}, populate_existing=True)
    if a is None:
        raise AppError("not_found", "找不到这个管理员账号", {"reason": "no_account"})
    return a


def recover_reset_password(db: Session, settings: Settings, raw_account: str, password: str) -> SuperState:
    """效果与加锁顺序同 reset_admin_password（超级管理员角色 → 输错记录 → 管理员行 → 登录），操作者为空。"""
    _check_new_password(settings, password)
    pw_hash = security.hash_password(password)  # 慢哈希放在排队之前，不占锁
    a = _recover_begin(db, settings, raw_account)
    db.execute(delete(AdminLoginFailure).where(AdminLoginFailure.account == a.account))
    a = _recover_lock_row(db, a.id)
    _revoke_sessions(db, a.id, "password_reset")
    a.password_hash = pw_hash
    a.must_change_password = True
    a.version += 1
    audit(db, None, "admin_reset_password", "admin", a.id, a.account)
    return SuperState(a.account, a.disabled_at is not None, False)


def recover_enable(db: Session, settings: Settings, raw_account: str) -> bool:
    """效果与加锁顺序同 set_admin_disabled(…, False)，操作者为空；已经是启用时不改、不记，返回 False。"""
    a = _recover_lock_row(db, _recover_begin(db, settings, raw_account).id)
    if a.disabled_at is None:
        return False
    a.disabled_at = None
    a.version += 1
    audit(db, None, "admin_enable", "admin", a.id, a.account)
    return True


# ---------------- 权限管理：角色 ----------------


def role_view(r: AdminRole, admins: list[AdminUser]) -> dict:
    return {
        "id": r.id,
        "name": r.name,
        "is_super": r.is_super,
        "menus": list(rules.MENUS) if r.is_super else [m for m in rules.MENUS if m in r.menus],
        "admins": [a.account for a in sorted(admins, key=lambda a: a.account)],
        "version": r.version,
        "created_at": r.created_at,
    }


def list_roles(db: Session) -> list[dict]:
    users: dict[str, list[AdminUser]] = {}
    for role_id, a in db.execute(select(AdminUserRole.role_id, AdminUser).join(AdminUser, AdminUser.id == AdminUserRole.admin_id)).all():
        users.setdefault(role_id, []).append(a)
    roles = db.scalars(select(AdminRole).order_by(AdminRole.is_super.desc(), AdminRole.created_at)).all()
    return [role_view(r, users.get(r.id, [])) for r in roles]


def _clean_role(name: str, menus: list[str]) -> tuple[str, list[str]]:
    name = name.strip()
    if not name or len(name) > 64:
        raise AppError("request.invalid", "角色名称不正确", {"field": "name"})
    bad = [m for m in menus if m not in rules.MENUS]
    if bad:
        raise AppError("request.invalid", "菜单不存在", {"field": "menus"})
    picked = [m for m in rules.MENUS if m in set(menus)]
    if not picked:
        raise AppError("request.invalid", "至少勾选一个菜单", {"field": "menus"})
    return name, picked


def _name_taken(db: Session, name: str, except_id: str | None = None) -> bool:
    q = select(AdminRole.id).where(func.lower(AdminRole.name) == name.lower())
    if except_id:
        q = q.where(AdminRole.id != except_id)
    return db.scalars(q).first() is not None


def create_role(db: Session, p: AdminPrincipal, name: str, menus: list[str]) -> dict:
    name, picked = _clean_role(name, menus)
    g = _perm_gate(db, p, "role_save", "role", label=name)
    g.require_within(picked)
    if _name_taken(db, name):
        raise AppError("admin.role_taken")
    r = AdminRole(id=new_id("rol"), name=name, menus=picked)
    try:
        with db.begin_nested():
            db.add(r)
            db.flush()
    except IntegrityError as e:
        raise AppError("admin.role_taken") from e
    audit(db, p.admin, "role_save", "role", r.id, r.name)
    return role_view(r, [])


def _locked_role(db: Session, role_id: str, version: int) -> AdminRole:
    r = db.get(AdminRole, role_id, with_for_update=True, populate_existing=True)
    if r is None:
        raise AppError("not_found")
    if r.is_super:
        raise AppError("admin.role_locked")
    if r.version != version:
        raise AppError("admin.conflict")
    return r


def update_role(db: Session, p: AdminPrincipal, role_id: str, name: str, menus: list[str], version: int) -> dict:
    name, picked = _clean_role(name, menus)
    g = _perm_gate(db, p, "role_save", "role", role_id)
    r = _locked_role(db, role_id, version)
    if not g.is_super and db.scalar(select(exists().where(AdminUserRole.role_id == r.id))):
        g.deny("admin.super_only")  # 有人在用的角色（含自己持有的）只有超级管理员能改（C3）
    g.require_within([*r.menus, *picked])
    if _name_taken(db, name, r.id):
        raise AppError("admin.role_taken")
    r.name, r.menus = name, picked
    r.version += 1
    try:
        with db.begin_nested():
            db.flush()
    except IntegrityError as e:
        raise AppError("admin.role_taken") from e
    audit(db, p.admin, "role_save", "role", r.id, r.name)
    admins = db.scalars(select(AdminUser).join(AdminUserRole, AdminUserRole.admin_id == AdminUser.id).where(AdminUserRole.role_id == r.id)).all()
    return role_view(r, list(admins))


def delete_role(db: Session, p: AdminPrincipal, role_id: str, version: int) -> None:
    g = _perm_gate(db, p, "role_delete", "role", role_id)
    r = _locked_role(db, role_id, version)
    using = db.scalars(select(AdminUser.account).join(AdminUserRole, AdminUserRole.admin_id == AdminUser.id).where(AdminUserRole.role_id == r.id).order_by(AdminUser.account)).all()
    if using:
        raise AppError("admin.role_in_use", details={"admins": list(using)})
    g.require_within(r.menus)  # C5
    audit(db, p.admin, "role_delete", "role", r.id, r.name)
    db.delete(r)


# ---------------- 操作记录：只能看 ----------------


def list_audit(db: Session, admin_id: str | None, action: str | None, since: datetime | None, until: datetime | None, page: int, page_size: int) -> dict:
    q = select(AdminAuditLog)
    if admin_id:
        q = q.where(AdminAuditLog.admin_id == admin_id)
    if action:
        q = q.where(AdminAuditLog.action == action)
    if since:
        q = q.where(AdminAuditLog.created_at >= since)
    if until:
        q = q.where(AdminAuditLog.created_at < until)
    total = db.scalar(select(func.count()).select_from(q.subquery()))
    rows = db.scalars(q.order_by(AdminAuditLog.created_at.desc(), AdminAuditLog.id.desc()).offset((page - 1) * page_size).limit(page_size)).all()
    # 筛选用的管理员列表：全部管理员（原型同样），只有“操作记录”菜单的人也能选
    admins = db.execute(select(AdminUser.id, AdminUser.account).order_by(AdminUser.account)).all()
    actions = db.scalars(select(AdminAuditLog.action).distinct().order_by(AdminAuditLog.action)).all()
    return {
        "items": [
            {"id": r.id, "created_at": r.created_at, "admin_id": r.admin_id, "account": r.account, "action": r.action, "target_type": r.target_type, "target_id": r.target_id, "target_label": r.target_label, "result": r.result}
            for r in rows
        ],
        "total": total,
        "page": page,
        "page_size": page_size,
        "admins": [{"id": i, "account": acc} for i, acc in admins],
        "actions": list(actions),
    }


def purge(db: Session, settings: Settings) -> None:
    """先删输错记录再删登录：与重置密码的加锁顺序相同，同一个账号两种行都有时不会互等（ISS-153）。"""
    now = utcnow()
    old = now - timedelta(days=30)
    db.execute(delete(AdminLoginFailure).where(AdminLoginFailure.updated_at < now - timedelta(days=1), (AdminLoginFailure.locked_until.is_(None)) | (AdminLoginFailure.locked_until < now)))
    db.execute(delete(AdminSession).where((AdminSession.revoked_at < old) | (AdminSession.last_used_at < old)))
    db.execute(delete(AdminAuditLog).where(AdminAuditLog.created_at < now - timedelta(days=settings.admin_audit_retention_days)))
