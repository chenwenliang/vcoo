"""F04.5 账户与偏好、F06.6 观看位置、删除账户。"""

from sqlalchemy import func, select

from tests.conftest import login, new_client
from vco.db import session_scope
from vco.models import AuthSession, Job, ModelProfile, ProviderCredential, User


def test_preferences_patch_merge_and_validation(client):
    login(client)
    r = client.patch("/api/v1/me/preferences", json={"ui_language": "en", "default_target_language": "zh-Hans", "default_domain": "finance", "default_bilingual": True})
    assert r.status_code == 200 and r.json()["ui_language"] == "en"
    r = client.patch("/api/v1/me/preferences", json={"overlay_styles": {"youtube": {"font_scale": 1.2, "opacity_pct": 80}}})
    p = r.json()
    assert p["default_domain"] == "finance" and p["overlay_styles"]["youtube"]["opacity_pct"] == 80
    r = client.patch("/api/v1/me/preferences", json={"overlay_styles": {"x": {"offset_ms": -2000}}})
    assert set(r.json()["overlay_styles"]) == {"youtube", "x"}
    for bad in [{"ui_language": "fr"}, {"default_target_language": "chinese"}, {"default_domain": "cooking"}, {"overlay_styles": {"youtube": {"offset_ms": 20000}}}, {"overlay_styles": {"tiktok": {}}}]:
        r = client.patch("/api/v1/me/preferences", json=bad)
        assert r.status_code == 422 and r.json()["code"] == "request.invalid", bad
    assert client.get("/api/v1/me/preferences").json()["default_target_language"] == "zh-Hans"


def test_preferences_clear_value(client):
    login(client)
    client.patch("/api/v1/me/preferences", json={"default_domain": "gaming"})
    r = client.patch("/api/v1/me/preferences", json={"default_domain": None})
    assert "default_domain" not in r.json()


def _video(client, vid="dQw4w9WgXcQ"):
    return client.post("/api/v1/videos/resolve", json={"platform": "youtube", "platform_video_id": vid}).json()["video"]["id"]


def test_video_resolve_validation_and_idempotent(client):
    login(client)
    a = client.post("/api/v1/videos/resolve", json={"platform": "youtube", "platform_video_id": "dQw4w9WgXcQ"}).json()
    b = client.post("/api/v1/videos/resolve", json={"platform": "youtube", "platform_video_id": "dQw4w9WgXcQ"}).json()
    assert a["video"]["id"] == b["video"]["id"] and a["video"]["canonical_url"] == "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
    assert a["probe"]["status"] == "not_probed"
    x = client.post("/api/v1/videos/resolve", json={"platform": "x", "platform_video_id": "1840000000000000001", "media_variant": "1840000000000000002", "post_id": "1840000000000000000"}).json()
    assert x["video"]["canonical_url"] == "https://x.com/i/status/1840000000000000000"
    for bad in [{"platform": "youtube", "platform_video_id": "../../etc"}, {"platform": "x", "platform_video_id": "abc"}, {"platform": "vimeo", "platform_video_id": "1"}]:
        r = client.post("/api/v1/videos/resolve", json=bad)
        assert r.status_code == 422


def test_watch_progress_and_last_watched(client):
    login(client)
    assert client.get("/api/v1/me/last-watched").json() == {"last_watched": None}
    v1, v2 = _video(client), _video(client, "aaaaaaaaaaa")
    assert client.post("/api/v1/watch-progress", json={"video_id": v1, "position_ms": 42000}).status_code == 204
    assert client.post("/api/v1/watch-progress", json={"video_id": v2, "position_ms": 1000}).status_code == 204
    assert client.post("/api/v1/watch-progress", json={"video_id": v1, "position_ms": 65000}).status_code == 204
    lw = client.get("/api/v1/me/last-watched").json()["last_watched"]
    assert lw["video"]["id"] == v1 and lw["position_ms"] == 65000
    assert client.post("/api/v1/watch-progress", json={"video_id": v1, "position_ms": -1}).status_code == 422
    assert client.post("/api/v1/watch-progress", json={"video_id": "vid_missing", "position_ms": 1}).status_code == 404


def test_last_watched_isolated(client, app):
    login(client, "a@example.com")
    client.post("/api/v1/watch-progress", json={"video_id": _video(client), "position_ms": 5})
    c2 = new_client(app)
    login(c2, "b@example.com")
    assert c2.get("/api/v1/me/last-watched").json()["last_watched"] is None


def test_delete_account(client, app):
    from tests.test_auth_google_extension import ext_login

    me = login(client, "del@example.com")
    t = ext_login(client)
    client.post("/api/v1/model-profiles", json={"purpose": "translation", "protocol": "openai_compatible", "endpoint": "https://93.184.216.34/v1", "model": "m", "api_key": "sk-delete-me-1234"})
    vid = _video(client)
    client.post("/api/v1/jobs", json={"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "general"}, "source_path": "human_caption"}, headers={"Idempotency-Key": "k-delete-0001"})
    # 必须确认
    assert client.request("DELETE", "/api/v1/me", json={}).status_code == 422
    r = client.request("DELETE", "/api/v1/me", json={"confirm": True})
    assert r.status_code == 200
    assert client.get("/api/v1/me").status_code == 401
    ext = new_client(app)
    assert ext.get("/api/v1/me", headers={"authorization": f"Bearer {t['access_token']}"}).status_code == 401
    with session_scope() as db:
        assert db.get(User, me["id"]) is None
        for model in (AuthSession, ProviderCredential, ModelProfile, Job):
            assert db.scalar(select(func.count()).select_from(model)) == 0
    # 同邮箱重新注册得到全新账户
    again = login(new_client(app), "del@example.com")
    assert again["id"] != me["id"]


def test_delete_account_requires_web_session(client, app):
    from tests.test_auth_google_extension import ext_login

    login(client)
    t = ext_login(client)
    r = new_client(app).request("DELETE", "/api/v1/me", json={"confirm": True}, headers={"authorization": f"Bearer {t['access_token']}"})
    assert r.status_code == 401


def test_catalogs_and_extension_latest(client):
    langs = client.get("/api/v1/languages").json()
    assert {"tag": "ar", "rtl": True} in langs["items"] and langs["allow_custom"]
    assert "computing" in client.get("/api/v1/domains").json()["items"]
    latest = client.get("/api/v1/extension/latest").json()
    assert set(latest) == {"version", "date", "size_bytes", "download_url", "sha256", "notes", "store_listed", "store_url", "dev_build"}
    assert latest["store_listed"] is False


def test_dev_extension_build(tmp_path):
    """F16.5：本机构建的插件编号来自清单“版本名称”；正式环境、目录或清单缺失、无编号时为空。"""
    import json

    from vco.api.main import dev_extension_build
    from vco.config import Settings

    def at(env="development"):
        # 正式环境的其他必填配置与此无关：复制设置只改 env
        return dev_extension_build(Settings(extension_dev_dist=str(tmp_path)).model_copy(update={"env": env}))

    assert at() is None  # 目录里还没有清单（未构建 / 正在构建）
    (tmp_path / "manifest.json").write_text(json.dumps({"version": "0.1.0", "version_name": "0.1.0 (1a2b3c4d)"}))
    assert at() == "1a2b3c4d"
    assert at(env="production") is None
    assert dev_extension_build(Settings(extension_dev_dist="")) is None
    assert dev_extension_build(Settings(extension_dev_dist=str(tmp_path / "missing"))) is None
    (tmp_path / "manifest.json").write_text(json.dumps({"version": "0.1.0"}))  # 发布包：没有版本名称
    assert at() is None
    (tmp_path / "manifest.json").write_text("{not json")
    assert at() is None
    (tmp_path / "manifest.json").write_text(json.dumps(["x"]))
    assert at() is None
