"""F18.4 模型管理（PLAN-010-v1-F18.4）：首次导入与现有设置页清单一致、用户读清单（不需登录，只给显示中的）、后台新增 / 编辑 / 停用 / 启用 / 调顺序、
格式与重复检查、默认只有一个、两人同时改、WhisperX 那一行不能改名停用（Q7）、权限、操作记录、迁移升降。"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor

import pytest
from sqlalchemy import select

from tests.admin_helpers import admin_client, make_admin, role_id, super_admin
from tests.conftest import ROOT, login
from vco.db import session_scope
from vco.models import AdminAuditLog, ModelOption, ModelProfile

M = "/api/v1/admin/models"
PUBLIC = "/api/v1/model-options"

# 改动前 apps/web/src/pages/Settings.tsx 写死的清单（COMMON_MODELS、DEFAULT_MODEL、MODEL_ENDPOINTS、ASR_MODEL_TAGS）：导入后必须完全一样
OLD_TRANSLATION = {
    "openai_compatible": ["gpt-4", "gpt-4-turbo", "gpt-4o", "gpt-4o-mini", "gpt-4.1", "gpt-4.1-mini", "gpt-4.1-nano", "gpt-5", "gpt-5-mini", "gpt-5-nano", "gpt-5.2", "gpt-5.4-mini", "gpt-5.4-nano", "gpt-5.5"],
    "gemini": ["gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-3.6-flash"],
    "anthropic": ["claude-sonnet-5-5", "claude-sonnet-5", "claude-sonnet-4-6", "claude-sonnet-4-5", "claude-haiku-5-5", "claude-haiku-4-5", "claude-opus-5-5", "claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-fable-5-1", "claude-fable-5"],
}
OLD_ASR = {"openai_compatible": ["whisper-1", "whisper-large-v3-turbo"], "whisperx": ["whisperx"]}
OLD_DEFAULT = {("translation", "openai_compatible"): "gpt-4o-mini", ("translation", "gemini"): "gemini-3.8-flash", ("translation", "anthropic"): "claude-sonnet-5-5", ("asr", "openai_compatible"): "whisper-1", ("asr", "whisperx"): "whisperx"}
GROQ = "https://api.groq.com/openai/v1"
# 改动前 packages/i18n 的 settings.modelHint.thirdParty / whisper1（中文）
HINT_GROQ_ZH = "实测最快（每段约 0.5 秒），准确度好。这个模型由 Groq 提供，已自动填入 Groq 的服务地址，请使用 Groq 的 API Key。"
HINT_W1_EN = "Works for subtitles in our tests, about 1–2 s per segment (slower than the recommended one). Uses an OpenAI API key."


def _migration():
    """F18.4 迁移文件（初始清单只在那里写一份）。"""
    import importlib.util

    path = next((ROOT / "migrations" / "versions").glob("*_f18_4_model_options.py"))
    spec = importlib.util.spec_from_file_location("f18_4_migration", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture(autouse=True)
def seeded():
    """测试每次开始会清空所有表；清单的初始内容由迁移写入，这里按迁移里同一份数据补回。"""
    mig = _migration()
    with session_scope() as db:
        db.execute(ModelOption.__table__.insert(), mig.seed_rows())


@pytest.fixture
def adm(app):
    with admin_client(app) as c:
        super_admin(c)
        yield c


def _items(r) -> list[dict]:
    assert r.status_code == 200, r.text
    return r.json()["items"]


def _group(items: list[dict], purpose: str, protocol: str) -> list[str]:
    return [x["model"] for x in items if x["purpose"] == purpose and x["protocol"] == protocol]


def _find(adm, model: str, protocol: str = "openai_compatible", purpose: str = "translation") -> dict:
    return next(x for x in _items(adm.get(M)) if x["model"] == model and x["protocol"] == protocol and x["purpose"] == purpose)


def _new(**over) -> dict:
    body = {"purpose": "translation", "protocol": "openai_compatible", "model": "deepseek-chat", "endpoint": "", "tag": None, "hint_zh": "", "hint_en": "", "hint_ja": "", "is_default": False, "enabled": True}
    return {**body, **over}


def _audit(action: str) -> list[AdminAuditLog]:
    with session_scope() as db:
        return list(db.scalars(select(AdminAuditLog).where(AdminAuditLog.action == action).order_by(AdminAuditLog.id)))


# ---------------- 首次导入与用户读清单 ----------------


def test_public_list_matches_old_settings_page_exactly_without_login(client):
    r = client.get(PUBLIC)  # 不登录（Q2）
    items = _items(r)
    assert len(items) == 33
    for proto, models in OLD_TRANSLATION.items():
        assert _group(items, "translation", proto) == models
    for proto, models in OLD_ASR.items():
        assert _group(items, "asr", proto) == models
    defaults = {(x["purpose"], x["protocol"]): x["model"] for x in items if x["is_default"]}
    assert defaults == OLD_DEFAULT
    by = {(x["purpose"], x["model"]): x for x in items}
    turbo, w1 = by[("asr", "whisper-large-v3-turbo")], by[("asr", "whisper-1")]
    assert turbo["endpoint"] == GROQ and turbo["tag"] == "recommended" and turbo["hint"]["zh"] == HINT_GROQ_ZH and turbo["hint"]["ja"]
    assert w1["endpoint"] is None and w1["tag"] == "usable" and w1["hint"]["en"] == HINT_W1_EN
    others = [x for x in items if x["model"] not in ("whisper-1", "whisper-large-v3-turbo")]
    assert all(x["tag"] is None and x["endpoint"] is None and x["hint"] == {"zh": None, "en": None, "ja": None} for x in others)
    body = r.json()
    assert body["protocols"] == {"translation": ["openai_compatible", "gemini", "anthropic"], "asr": ["openai_compatible", "whisperx"]}
    assert body["endpoints"] == {"openai_compatible": "https://api.openai.com/v1", "gemini": "https://generativelanguage.googleapis.com", "anthropic": "https://api.anthropic.com", "whisperx": ""}
    assert "no-store" in r.headers.get("cache-control", "")  # 刷新就是最新
    assert "id" not in items[0] and "version" not in items[0]  # 用户那边只要显示用的内容


# ---------------- 新增 ----------------


def test_create_appears_for_users_at_end_of_group_and_is_logged(adm, client):
    r = adm.post(M, json=_new(endpoint="https://api.deepseek.com/v1/", tag="usable", hint_zh="用 DeepSeek 的密钥", hint_en="Use a DeepSeek key"))
    assert r.status_code == 200, r.text
    o = r.json()
    assert o["endpoint"] == "https://api.deepseek.com/v1" and o["enabled"] and not o["locked"] and o["version"] == 1
    items = _items(client.get(PUBLIC))
    assert _group(items, "translation", "openai_compatible")[-1] == "deepseek-chat"
    got = next(x for x in items if x["model"] == "deepseek-chat")
    assert got["hint"] == {"zh": "用 DeepSeek 的密钥", "en": "Use a DeepSeek key", "ja": None} and got["tag"] == "usable"
    logs = _audit("model_save")
    assert [(x.target_type, x.target_id, x.target_label) for x in logs] == [("model", o["id"], "openai_compatible / deepseek-chat")]


@pytest.mark.parametrize("name", ["", "deep seek", "模型", "a/b", "x" * 81])
def test_create_rejects_bad_names(adm, name):
    r = adm.post(M, json=_new(model=name))
    assert r.status_code == 422 and r.json()["code"] == "request.invalid" and r.json()["details"]["field"] == "model", r.text


def test_create_accepts_allowed_characters_and_80_chars(adm):
    assert adm.post(M, json=_new(model="org.Model_v2:latest-1")).status_code == 200
    assert adm.post(M, json=_new(model="x" * 80)).status_code == 200


def test_duplicate_in_same_type_ignores_case_but_other_type_is_allowed(adm):
    r = adm.post(M, json=_new(model="GPT-4O"))
    assert r.status_code == 409 and r.json()["code"] == "admin.model_taken"
    assert adm.post(M, json=_new(protocol="gemini", model="gpt-4o")).status_code == 200
    assert adm.post(M, json=_new(purpose="asr", model="gpt-4o")).status_code == 200


@pytest.mark.parametrize("ep", ["http://api.example.com/v1", "https://user:pw@api.example.com", "not a url", "ftp://x.com", "https://api.example.com/v1?x=1"])
def test_create_rejects_bad_endpoints(adm, ep):
    r = adm.post(M, json=_new(endpoint=ep))
    assert r.status_code == 422 and r.json()["details"]["field"] == "endpoint", r.text


def test_empty_endpoint_and_hints_are_stored_as_empty(adm):
    o = adm.post(M, json=_new(endpoint="  ", hint_zh="  ")).json()
    assert o["endpoint"] is None and o["hint_zh"] is None


def test_hint_over_limit_rejected(adm):
    r = adm.post(M, json=_new(hint_en="x" * 301))
    assert r.status_code == 422 and r.json()["details"]["field"] == "hint_en"
    assert adm.post(M, json=_new(hint_en="x" * 300)).status_code == 200


@pytest.mark.parametrize("purpose,protocol", [("asr", "whisperx"), ("asr", "gemini"), ("translation", "whisperx"), ("translation", "nope")])
def test_create_rejects_types_that_are_not_offered(adm, purpose, protocol):
    r = adm.post(M, json=_new(purpose=purpose, protocol=protocol))
    assert r.status_code == 422 and r.json()["details"]["field"] == "protocol", r.text


def test_bad_tag_rejected(adm):
    assert adm.post(M, json=_new(tag="best")).status_code == 422


# ---------------- 默认选中 ----------------


def test_new_default_replaces_old_default_in_same_group_only(adm, client):
    adm.post(M, json=_new(is_default=True))
    defaults = {(x["purpose"], x["protocol"]): x["model"] for x in _items(client.get(PUBLIC)) if x["is_default"]}
    assert defaults[("translation", "openai_compatible")] == "deepseek-chat"
    assert defaults[("translation", "gemini")] == "gemini-3.8-flash"
    assert len([x for x in _items(adm.get(M)) if x["is_default"] and x["protocol"] == "openai_compatible" and x["purpose"] == "translation"]) == 1


def test_disabled_default_is_not_offered(adm, client):
    d = _find(adm, "gpt-4o-mini")
    assert adm.post(f"{M}/{d['id']}/enabled", json={"enabled": False, "version": d["version"]}).status_code == 200
    items = _items(client.get(PUBLIC))
    assert "gpt-4o-mini" not in _group(items, "translation", "openai_compatible")
    assert not [x for x in items if x["is_default"] and x["purpose"] == "translation" and x["protocol"] == "openai_compatible"]  # 网站改用这一组第一个


def test_hidden_model_cannot_become_default(adm, client):
    """不显示的模型不能新设为默认（用户 2026-10-22 决定，审查低-3）；原来的默认不变。"""
    r = adm.post(M, json=_new(is_default=True, enabled=False))
    assert r.status_code == 422 and r.json()["details"]["field"] == "is_default"
    o = _find(adm, "gpt-5")
    r = adm.put(f"{M}/{o['id']}", json={**_new(model="gpt-5", is_default=True, enabled=False), "version": o["version"]})
    assert r.status_code == 422 and r.json()["details"]["field"] == "is_default"
    assert [x["model"] for x in _items(client.get(PUBLIC)) if x["is_default"] and x["protocol"] == "openai_compatible" and x["purpose"] == "translation"] == ["gpt-4o-mini"]


def test_disabled_default_moved_to_other_type_counts_as_new_default(adm, client):
    """复核低-A：停用的默认换到别的服务类型、仍勾默认 = 在那一组新设默认，不允许；那组原来的默认不变。"""
    d = _find(adm, "gpt-4o-mini")
    assert adm.post(f"{M}/{d['id']}/enabled", json={"enabled": False, "version": d["version"]}).status_code == 200
    d = _find(adm, "gpt-4o-mini")
    r = adm.put(f"{M}/{d['id']}", json={**_new(protocol="gemini", model="gpt-4o-mini", is_default=True, enabled=False), "version": d["version"]})
    assert r.status_code == 422 and r.json()["details"]["field"] == "is_default"
    assert [x["model"] for x in _items(client.get(PUBLIC)) if x["is_default"] and x["protocol"] == "gemini"] == ["gemini-3.8-flash"]


def test_disabled_default_row_can_still_be_edited(adm):
    """已经是默认、后来被停用的那一行：编辑保存照常（不算新设默认）。"""
    d = _find(adm, "gpt-4o-mini")
    assert adm.post(f"{M}/{d['id']}/enabled", json={"enabled": False, "version": d["version"]}).status_code == 200
    d = _find(adm, "gpt-4o-mini")
    r = adm.put(f"{M}/{d['id']}", json={**_new(model="gpt-4o-mini", hint_zh="改个提示", is_default=True, enabled=False), "version": d["version"]})
    assert r.status_code == 200, r.text


# ---------------- 编辑 ----------------


def test_edit_changes_fields_bumps_version_and_logs(adm, client):
    o = _find(adm, "gpt-5")
    r = adm.put(f"{M}/{o['id']}", json={**_new(model="gpt-5-pro", tag="recommended", hint_ja="ヒント"), "version": o["version"]})
    assert r.status_code == 200, r.text
    assert r.json()["version"] == o["version"] + 1 and r.json()["position"] == o["position"]
    assert "gpt-5-pro" in _group(_items(client.get(PUBLIC)), "translation", "openai_compatible")
    assert _audit("model_save")[-1].target_label == "openai_compatible / gpt-5-pro"


def test_edit_to_existing_name_rejected(adm):
    o = _find(adm, "gpt-5")
    r = adm.put(f"{M}/{o['id']}", json={**_new(model="gpt-4o"), "version": o["version"]})
    assert r.status_code == 409 and r.json()["code"] == "admin.model_taken"
    assert adm.put(f"{M}/{o['id']}", json={**_new(model="GPT-5"), "version": o["version"]}).status_code == 200  # 自己改大小写可以


def test_edit_moving_to_other_type_goes_to_end_and_keeps_purpose(adm):
    o = _find(adm, "gpt-5")
    r = adm.put(f"{M}/{o['id']}", json={**_new(purpose="asr", protocol="gemini", model="gpt-5"), "version": o["version"]})
    assert r.status_code == 200, r.text
    assert r.json()["purpose"] == "translation" and r.json()["protocol"] == "gemini"  # 用途不能改
    assert _group(_items(adm.get(M)), "translation", "gemini")[-1] == "gpt-5"


def test_default_row_moved_to_other_type_stays_default_there_without_error(adm, client):
    """审查中-1：默认的那一行换服务类型并保持默认，新的一组只有它一个默认，原来那组没有默认（用户那边用第一个）。"""
    o = _find(adm, "gpt-4o-mini")
    r = adm.put(f"{M}/{o['id']}", json={**_new(protocol="gemini", model="gpt-4o-mini", is_default=True), "version": o["version"]})
    assert r.status_code == 200, r.text
    defaults = {(x["purpose"], x["protocol"]): x["model"] for x in _items(adm.get(M)) if x["is_default"]}
    assert defaults[("translation", "gemini")] == "gpt-4o-mini"
    assert ("translation", "openai_compatible") not in defaults
    assert _group(_items(client.get(PUBLIC)), "translation", "gemini")[-1] == "gpt-4o-mini"


def test_stale_version_is_conflict_and_nothing_changes(adm):
    o = _find(adm, "gpt-5")
    assert adm.put(f"{M}/{o['id']}", json={**_new(model="gpt-5-a"), "version": o["version"]}).status_code == 200
    r = adm.put(f"{M}/{o['id']}", json={**_new(model="gpt-5-b"), "version": o["version"]})
    assert r.status_code == 409 and r.json()["code"] == "admin.conflict"
    r = adm.post(f"{M}/{o['id']}/enabled", json={"enabled": False, "version": o["version"]})
    assert r.status_code == 409 and r.json()["code"] == "admin.conflict"
    assert _find(adm, "gpt-5-a")["enabled"]


def test_two_admins_edit_same_row_at_once_only_one_wins(app, adm):
    o = _find(adm, "gpt-5")
    other = make_admin(adm, "mod2", [role_id(adm, "models-only", ["models"])], app=app)

    def put(c, name):
        return c.put(f"{M}/{o['id']}", json={**_new(model=name), "version": o["version"]}).status_code

    with ThreadPoolExecutor(2) as ex:
        codes = sorted(ex.map(lambda a: put(*a), [(adm, "gpt-5-x"), (other, "gpt-5-y")]))
    assert codes == [200, 409]
    assert _find(adm, "gpt-5-x" if any(x["model"] == "gpt-5-x" for x in _items(adm.get(M))) else "gpt-5-y")["version"] == o["version"] + 1


def test_unticking_shown_in_edit_box_is_logged_as_disable(adm):
    """在编辑框里取消“在用户设置页显示”= 停用，操作记录写“停用模型”（用户 2026-10-22 决定，审查低-2）；再勾上记“保存模型”。"""
    o = _find(adm, "gpt-5")
    r = adm.put(f"{M}/{o['id']}", json={**_new(model="gpt-5", enabled=False), "version": o["version"]})
    assert r.status_code == 200 and not r.json()["enabled"]
    assert [x.target_label for x in _audit("model_disable")] == ["openai_compatible / gpt-5"]
    r = adm.put(f"{M}/{o['id']}", json={**_new(model="gpt-5", enabled=False, hint_zh="x"), "version": r.json()["version"]})
    assert len(_audit("model_disable")) == 1 and _audit("model_save")[-1].target_label == "openai_compatible / gpt-5"  # 本来就停用：保存
    assert adm.put(f"{M}/{o['id']}", json={**_new(model="gpt-5"), "version": r.json()["version"]}).status_code == 200
    assert len(_audit("model_disable")) == 1


def test_unknown_id_not_found(adm):
    assert adm.put(f"{M}/mop_nope", json={**_new(), "version": 1}).json()["code"] == "not_found"
    assert adm.post(f"{M}/mop_nope/enabled", json={"enabled": False, "version": 1}).json()["code"] == "not_found"


# ---------------- 停用 / 启用 ----------------


def test_disable_hides_from_users_keeps_profiles_and_enable_restores_position(app, adm, client):
    login(client, "u@example.com")
    pr = client.post("/api/v1/model-profiles", json={"purpose": "translation", "protocol": "openai_compatible", "endpoint": "https://93.184.216.34/v1", "model": "gpt-4.1", "api_key": "sk-test-key-0000"})
    assert pr.status_code == 200, pr.text
    o = _find(adm, "gpt-4.1")
    r = adm.post(f"{M}/{o['id']}/enabled", json={"enabled": False, "version": o["version"]})
    assert r.status_code == 200 and not r.json()["enabled"]
    assert "gpt-4.1" not in _group(_items(client.get(PUBLIC)), "translation", "openai_compatible")
    assert _audit("model_disable")[-1].target_label == "openai_compatible / gpt-4.1"
    with session_scope() as db:
        assert db.scalars(select(ModelProfile.model).where(ModelProfile.id == pr.json()["id"])).one() == "gpt-4.1"
    # 停用的模型用户仍能保存（后端不检查名称在不在清单里）
    assert client.post("/api/v1/model-profiles", json={"purpose": "translation", "protocol": "openai_compatible", "endpoint": "https://93.184.216.34/v1", "model": "gpt-4.1"}).status_code == 200
    o = _find(adm, "gpt-4.1")
    assert adm.post(f"{M}/{o['id']}/enabled", json={"enabled": True, "version": o["version"]}).status_code == 200
    assert _group(_items(client.get(PUBLIC)), "translation", "openai_compatible") == OLD_TRANSLATION["openai_compatible"]
    assert _audit("model_save")[-1].target_label == "openai_compatible / gpt-4.1"


def test_whole_group_disabled_leaves_group_empty_for_users(adm, client):
    for m in OLD_TRANSLATION["gemini"]:
        o = _find(adm, m, "gemini")
        assert adm.post(f"{M}/{o['id']}/enabled", json={"enabled": False, "version": o["version"]}).status_code == 200  # Q6：允许
    body = client.get(PUBLIC).json()
    assert _group(body["items"], "translation", "gemini") == [] and "gemini" in body["protocols"]["translation"]


# ---------------- 调整顺序 ----------------


def _move(adm, model: str, direction: int, protocol="openai_compatible", purpose="translation"):
    items = [x for x in _items(adm.get(M)) if x["purpose"] == purpose and x["protocol"] == protocol]
    i = next(k for k, x in enumerate(items) if x["model"] == model)
    nb = items[i + direction] if 0 <= i + direction < len(items) else items[i]
    return adm.post(f"{M}/{items[i]['id']}/move", json={"direction": direction, "version": items[i]["version"], "neighbor_id": nb["id"], "neighbor_version": nb["version"]})


def test_move_swaps_with_neighbor_and_users_see_new_order(adm, client):
    r = _move(adm, "gpt-4o", -1)
    assert r.status_code == 200, r.text
    assert _group(_items(client.get(PUBLIC)), "translation", "openai_compatible")[:4] == ["gpt-4", "gpt-4o", "gpt-4-turbo", "gpt-4o-mini"]
    assert _move(adm, "gpt-4o", 1).status_code == 200
    assert _group(_items(client.get(PUBLIC)), "translation", "openai_compatible") == OLD_TRANSLATION["openai_compatible"]
    assert [x.target_label for x in _audit("model_move")] == ["openai_compatible / gpt-4o"] * 2  # Q4


def test_move_past_ends_rejected(adm):
    assert _move(adm, "gpt-4", -1).json()["code"] == "request.invalid"
    assert _move(adm, "gpt-5.5", 1).json()["code"] == "request.invalid"


def test_move_when_neighbor_changed_meanwhile_is_conflict(adm):
    items = [x for x in _items(adm.get(M)) if x["purpose"] == "translation" and x["protocol"] == "openai_compatible"]
    a, b = items[2], items[1]
    assert _move(adm, items[1]["model"], -1).status_code == 200  # 别人先把 b 移走了
    r = adm.post(f"{M}/{a['id']}/move", json={"direction": -1, "version": a["version"], "neighbor_id": b["id"], "neighbor_version": b["version"]})
    assert r.status_code == 409 and r.json()["code"] == "admin.conflict"


# ---------------- WhisperX 那一行（Q7） ----------------


def test_whisperx_row_cannot_be_renamed_or_disabled(adm):
    o = _find(adm, "whisperx", "whisperx", "asr")
    assert o["locked"]
    r = adm.put(f"{M}/{o['id']}", json={**_new(purpose="asr", model="whisperx2"), "version": o["version"]})
    assert r.status_code == 409 and r.json()["code"] == "admin.model_locked"
    r = adm.post(f"{M}/{o['id']}/enabled", json={"enabled": False, "version": o["version"]})
    assert r.status_code == 409 and r.json()["code"] == "admin.model_locked"
    assert all(not x["locked"] for x in _items(adm.get(M)) if x["protocol"] != "whisperx")


# ---------------- 后台列表与权限 ----------------


def test_admin_list_has_rules_for_the_page(adm):
    body = adm.get(M).json()
    assert len(body["items"]) == 33
    assert body["protocols"]["asr"] == ["openai_compatible", "whisperx"] and body["endpoints"]["gemini"].startswith("https://")
    assert body["addable"] == {"translation": ["openai_compatible", "gemini", "anthropic"], "asr": ["openai_compatible"]}
    assert body["model_max_len"] == 80 and body["hint_max_len"] == 300 and body["model_pattern"]
    assert body["user_settings_url"] == "http://127.0.0.1:8710/settings/translation"


def test_without_models_menu_every_models_api_is_denied_and_logged(app, adm):
    o = _find(adm, "gpt-5")
    c = make_admin(adm, "nomod", [role_id(adm, "users-only", ["users"])], app=app)
    calls = [
        c.get(M),
        c.post(M, json=_new()),
        c.put(f"{M}/{o['id']}", json={**_new(), "version": 1}),
        c.post(f"{M}/{o['id']}/enabled", json={"enabled": False, "version": 1}),
        c.post(f"{M}/{o['id']}/move", json={"direction": 1, "version": 1, "neighbor_id": o["id"], "neighbor_version": 1}),
    ]
    assert [(r.status_code, r.json()["code"]) for r in calls] == [(403, "admin.forbidden")] * 5
    assert len([x for x in _audit("access_denied") if x.target_id == "models"]) == 5
    assert _find(adm, "gpt-5")["version"] == o["version"]


def test_only_models_menu_is_enough(app, adm):
    c = make_admin(adm, "onlymod", [role_id(adm, "models-only", ["models"])], app=app)
    assert c.post(M, json=_new()).status_code == 200


def test_user_site_session_cannot_call_admin_models(client):
    login(client, "u@example.com")
    assert client.get(M).status_code in (401, 403)


# ---------------- 迁移 ----------------


def test_migration_down_and_up_imports_33_rows():
    """新迁移可降可升；升级时写入与现有设置页相同的 33 行（在临时数据库上，不动测试库）。"""
    import os
    import subprocess
    import sys

    from tests.conftest import ROOT

    db = "vco_test_mig_f184"
    url = f"postgresql+psycopg://vco:vco-dev-only@127.0.0.1:5432/{db}"
    subprocess.run(["dropdb", "--if-exists", db], check=True)
    subprocess.run(["createdb", "-O", "vco", db], check=True)
    env = {**os.environ, "VCO_DATABASE_URL": url}
    psql = lambda q: subprocess.run(["psql", "-d", db, "-v", "ON_ERROR_STOP=1", "-Atc", q], check=True, capture_output=True, text=True).stdout.strip()  # noqa: E731
    alembic = lambda *a: subprocess.run([sys.executable, "-m", "alembic", *a], cwd=ROOT, env=env, check=True, capture_output=True)  # noqa: E731
    exists = "select count(*) from information_schema.tables where table_schema = 'public' and table_name = 'model_options'"
    try:
        alembic("upgrade", "head")
        assert psql("select count(*) from model_options where enabled") == "33"
        assert psql("select string_agg(model, ',' order by position) from model_options where purpose = 'asr' and protocol = 'openai_compatible'") == "whisper-1,whisper-large-v3-turbo"
        assert psql("select count(*) from model_options where is_default") == "5"
        alembic("downgrade", "e7a9c1d3f5b6")
        assert psql(exists) == "0"
        alembic("upgrade", "head")
        assert psql("select count(*) from model_options") == "33"
    finally:
        subprocess.run(["dropdb", "--if-exists", db], check=True)


def test_seed_has_33_distinct_rows():
    rows = _migration().seed_rows()
    assert len(rows) == 33
    assert len({(s["purpose"], s["protocol"], s["model"].lower()) for s in rows}) == 33


def test_one_default_per_group_enforced_by_database(adm):
    """数据库同样保证一组只有一个默认（并发时兜底）。"""
    from sqlalchemy.exc import IntegrityError

    with pytest.raises(IntegrityError):
        with session_scope() as db:
            o = db.scalars(select(ModelOption).where(ModelOption.model == "gpt-5")).one()
            o.is_default = True
            db.flush()

