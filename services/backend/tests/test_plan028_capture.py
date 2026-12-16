"""说明书示例采集部件（PLAN-028-v2-R1 T1）。"""

import json

import httpx
import pytest

from tests import reference_capture as rc
from tests.conftest import TEST_PASSWORD, captcha, login, register


def _rows(tmp_path):
    return [json.loads(line) for line in (tmp_path / rc.RAW_FILE).read_text(encoding="utf-8").splitlines()]


def _capture(tmp_path):
    return rc.install(tmp_path, rc.default_templates())


def test_templates_prefer_fixed_path():
    t = rc.load_templates({"paths": {"/api/v1/jobs/{job_id}": {}, "/api/v1/jobs/active": {}, "/api/v1/jobs/{job_id}/events": {}}})
    assert rc.match_template(t, "/api/v1/jobs/active") == "/api/v1/jobs/active"
    assert rc.match_template(t, "/api/v1/jobs/job_abc") == "/api/v1/jobs/{job_id}"
    assert rc.match_template(t, "/api/v1/jobs/job_abc/events") == "/api/v1/jobs/{job_id}/events"
    assert rc.match_template(t, "/api/v1/nothing") is None


def test_sanitizer_masks_secrets_and_keeps_rules():
    secrets: dict[str, set[str]] = {}
    san = rc.Sanitizer(secrets)
    out = san.value(
        {
            "password": "Secret-pass9",
            "api_key": "sk-abcdefghijkl",
            "captcha_answer": "ab3d",
            "password_min_len": 8,
            "has_key": True,
            "key_mask": "sk-…jkl",
            "tokens_in": 120,
            "key": "2026-11-12",
            "refresh_token": "x" * 200,
            "code_verifier": "rcVeuyFznPm4KoDdEW79",
            "code": "auth.email_taken",
            "nested": [{"access_token": "eyJhbGciOi.payloadpayload.signature123"}],
        }
    )
    assert out["password"] == out["api_key"] == out["captcha_answer"] == rc.PLACEHOLDER
    assert out["nested"][0]["access_token"] == rc.PLACEHOLDER
    assert (out["password_min_len"], out["has_key"], out["key_mask"], out["tokens_in"]) == (8, True, "sk-…jkl", 120)
    assert out["code"] == "auth.email_taken" and out["key"] == rc.PLACEHOLDER and out["code_verifier"] == rc.PLACEHOLDER
    assert secrets["Secret-pass9"] == {"password"} and secrets["sk-abcdefghijkl"] == {"api_key"} and "ab3d" not in secrets
    assert out["refresh_token"] == rc.PLACEHOLDER and "x" * 200 not in secrets


@pytest.mark.parametrize("plain", ["auth.email_taken", "not_found", "internal", "admin.password_change_required", "job.audio.too_large", "CNY"])
def test_code_field_keeps_error_and_currency_codes(plain):
    assert rc.Sanitizer({}).value({"code": plain, "n": {"code": 250}}) == {"code": plain, "n": {"code": 250}}


@pytest.mark.parametrize("secret", ["49k0aMfjjfIr29IRMikxVDX3zg-v61AiwonxazHG-mo", "0123456789abcdef0123456789abcdef", "abcdefghijklmnopqrstuvwxyz", "Ab3dEf", "a b", "483920", "ab3d9fxy", "x1"])
def test_code_field_masks_one_time_codes(secret):
    secrets: dict[str, set[str]] = {}
    assert rc.Sanitizer(secrets).value({"code": secret}) == {"code": rc.PLACEHOLDER}
    assert (secret in secrets) == (len(secret) >= rc.MIN_SECRET_LEN)


def test_sanitizer_replaces_emails_ids_and_long_text():
    san = rc.Sanitizer({})
    a, b = "job_" + "a" * 24, "vid_" + "b2" * 12
    out = san.value({"owner": "Lin@Example.com", "again": "lin@example.com", "other": "wang@example.com", "job": a, "path": f"/x/{a}/{b}", "image": "x" * (rc.MAX_STRING + 1)})
    assert (out["owner"], out["again"], out["other"]) == ("user1@example.com", "user1@example.com", "user2@example.com")
    assert out["job"] == "job_示例1" and out["path"] == "/x/job_示例1/vid_示例2"
    assert out["image"] == f"<省略，共 {rc.MAX_STRING + 1} 个字符>"
    assert san.text("https://x/reset?token=abcdefghij&lang=zh") == f"https://x/reset?token={rc.PLACEHOLDER}&lang=zh"
    assert san.query([("code", "4/0Abcdefghij"), ("lang", "zh")]) == {"code": rc.PLACEHOLDER, "lang": "zh"}


def test_records_real_requests_without_secrets(client, tmp_path):
    cap = _capture(tmp_path)
    try:
        assert client.get("/api/v1/health").status_code == 200
        user = login(client, "lin@example.com")
        assert register(client, "lin@example.com").status_code == 409
        assert client.get("/api/v1/me").status_code == 200
        assert client.get("/api/v1/no-such-thing").status_code == 404
        assert client.get("/not-api").status_code in (200, 404)
    finally:
        summary = rc.uninstall(cap)
    rows = _rows(tmp_path)
    assert summary == {"records": len(rows), "capture_errors": 0, "secrets_checked": summary["secrets_checked"], "secrets_found_in_output": 0, "secrets_found": []}
    assert summary["secrets_checked"] > 0
    assert all(r["path"].startswith(rc.API_PREFIX) for r in rows)
    by = {(r["method"], r["template"], r["status"]): r for r in rows}
    assert by[("GET", "/api/v1/health", 200)]["response"]["status"] == "ok"
    reg = by[("POST", "/api/v1/auth/register", 200)]
    assert reg["request"]["password"] == rc.PLACEHOLDER and reg["request"]["captcha_answer"] == rc.PLACEHOLDER
    assert reg["request"]["email"] == "user1@example.com" and reg["test"].endswith("test_records_real_requests_without_secrets")
    assert by[("POST", "/api/v1/auth/register", 409)]["response"]["code"] == "auth.email_taken"
    assert by[("GET", None, 404)]["path"] == "/api/v1/no-such-thing"
    text = (tmp_path / rc.RAW_FILE).read_text(encoding="utf-8")
    assert TEST_PASSWORD not in text and "lin@example.com" not in text and user["id"] not in text
    assert client.cookies.get("vco_session") not in text and client.cookies.get("vco_csrf") not in text


def test_stream_and_binary_are_not_read(client, tmp_path):
    cap = _capture(tmp_path)
    try:
        with client.stream("GET", "/api/v1/health") as r:
            assert r.status_code == 200
            assert r.read()
        client.post("/api/v1/no-such-thing", content=b"\x00\x01\x02", headers={"content-type": "application/octet-stream"})
    finally:
        rc.uninstall(cap)
    stream, binary = _rows(tmp_path)
    assert stream["stream"] is True and stream["response"] is None
    assert binary["request"] == {"类型": "application/octet-stream", "大小": 3}


def test_capture_failure_never_breaks_the_test(client, tmp_path, monkeypatch):
    cap = _capture(tmp_path)
    try:
        monkeypatch.setattr(rc, "match_template", lambda *a: 1 / 0)
        assert client.get("/api/v1/health").json()["status"] == "ok"
        monkeypatch.setattr(cap, "record", lambda *a: 1 / 0)
        assert client.get("/api/v1/health").json()["status"] == "ok"
    finally:
        summary = rc.uninstall(cap)
    assert summary["capture_errors"] == 1
    assert _rows(tmp_path) == [{"capture_error": "ZeroDivisionError", "method": "GET", "test": _rows(tmp_path)[0]["test"]}]


def test_send_is_restored_and_nesting_works(client, tmp_path):
    before = httpx.Client.send
    outer = rc.install(tmp_path / "outer", rc.default_templates())
    inner = rc.install(tmp_path / "inner", rc.default_templates())
    client.get("/api/v1/health")
    assert rc.uninstall(inner)["records"] == 1
    client.get("/api/v1/health", params=captcha(client))
    assert rc.uninstall(outer)["records"] == 3
    assert httpx.Client.send is before
    client.get("/api/v1/health")
    assert len(_rows(tmp_path / "outer")) == 3


def test_routes_dump_lists_registered_routes(tmp_path):
    rc.dump_routes(tmp_path)
    rows = json.loads((tmp_path / rc.ROUTES_FILE).read_text(encoding="utf-8"))
    assert {"method": "GET", "path": "/api/v1/health", "in_schema": True} in rows
    assert all(r["method"] not in ("HEAD", "OPTIONS") for r in rows)


def test_leaked_secret_is_reported_by_source_without_its_value(tmp_path):
    cap = _capture(tmp_path)
    cap.secrets["Leaky-value-123"] = {"password"}
    cap._write({"note": "这里漏了 Leaky-value-123"})
    cap._write({"note": "这里没有"})
    summary = rc.uninstall(cap)
    assert summary["secrets_found_in_output"] == 1 and summary["records"] == 2
    assert summary["secrets_found"] == [{"来源": ["password"], "长度": 15, "行": [1]}]
    assert "Leaky-value-123" not in (tmp_path / rc.SUMMARY_FILE).read_text(encoding="utf-8")


def test_cookie_attributes_are_not_secrets():
    secrets: dict[str, set[str]] = {}
    rc.Sanitizer(secrets).headers(httpx.Headers([("set-cookie", "vco_admin=session-value-1; Path=/api/v1/admin; Max-Age=2592000; HttpOnly; SameSite=lax"), ("cookie", "vco_session=session-value-2; vco_csrf=csrf-value-3")]))
    assert {"session-value-1", "session-value-2", "csrf-value-3"} <= set(secrets)
    assert "/api/v1/admin" not in secrets and "2592000" not in secrets


def test_test_name_drops_parameters():
    assert rc.current_test("tests/test_a.py::test_x (call)") == "tests/test_a.py::test_x"
    assert rc.current_test("tests/test_a.py::test_rules[has space1] (setup)") == "tests/test_a.py::test_rules[参数化]"
    assert rc.current_test("tests/test_a.py::test_zip[PK\x03\n(x)-bad] (call)") == "tests/test_a.py::test_zip[参数化]"
    assert rc.current_test("") == ""


def test_leak_search_matches_whole_values_only():
    assert rc.leaked("abcdefgh", '{"password_hint": "abcdefgh"}')
    assert rc.leaked("Leaky-value-123", "link https://x/reset?t=Leaky-value-123&lang=zh")
    assert rc.leaked("has space1", "note: has space1.")
    assert not rc.leaked("abcdefgh", '{"platform_video_id": "abcdefghijk"}')
    assert not rc.leaked("x" * 21, '{"host": "' + "x" * 64 + '.example.com"}')
    assert not rc.leaked("abcdefgh", "nothing here")


def test_parametrized_test_name_does_not_carry_values(client, tmp_path, monkeypatch):
    monkeypatch.setenv("PYTEST_CURRENT_TEST", "tests/test_a.py::test_rules[Secret-pass9] (call)")
    cap = _capture(tmp_path)
    try:
        client.get("/api/v1/health")
    finally:
        rc.uninstall(cap)
    assert _rows(tmp_path)[0]["test"] == "tests/test_a.py::test_rules[参数化]"


def test_key_is_a_group_name_only_in_listed_reports():
    row = {"rows": [{"key": "2026-11-12", "api_key": "sk-abcdefghijkl"}]}
    for template in rc.KEY_IS_GROUP_NAME:
        assert rc.Sanitizer({}, template).value(row) == {"rows": [{"key": "2026-11-12", "api_key": rc.PLACEHOLDER}]}
    assert rc.Sanitizer({}, "/api/v1/model-profiles").value(row) == {"rows": [{"key": rc.PLACEHOLDER, "api_key": rc.PLACEHOLDER}]}
    assert rc.KEY_IS_GROUP_NAME <= {t for t, _ in rc.default_templates()}


@pytest.mark.parametrize("name", ["token", "access_token", "id_token", "reset_token", "code", "state", "nonce", "code_challenge", "key", "password", "signature"])
def test_named_values_inside_text_are_masked(name):
    secrets: dict[str, set[str]] = {}
    san = rc.Sanitizer(secrets)
    assert san.text(f"https://x/cb?lang=zh&{name}=Abc123-secret-value&next=/a") == f"https://x/cb?lang=zh&{name}={rc.PLACEHOLDER}&next=/a"
    assert secrets == {"Abc123-secret-value": {f"文字里的 {name}="}}


def test_ordinary_named_values_inside_text_stay():
    assert rc.Sanitizer({}).text("https://x/list?page=2&lang=zh&password_min_len=8#top") == "https://x/list?page=2&lang=zh&password_min_len=8#top"


def test_jwt_form_body_dict_keys_and_other_sensitive_names():
    secrets: dict[str, set[str]] = {}
    san = rc.Sanitizer(secrets)
    jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3IifQ.c2lnbmF0dXJlLXZhbHVl"
    assert san.text(f"登录凭证 {jwt} 已签发") == f"登录凭证 {rc.PLACEHOLDER} 已签发"
    assert rc._body(san, "application/x-www-form-urlencoded", b"username=lin%40example.com&password=Form-pass-99&state=st-12345678") == {"username": "user1@example.com", "password": rc.PLACEHOLDER, "state": rc.PLACEHOLDER}
    assert san.value({"wang@example.com": 3, "otp": "483920", "passwd": "p", "signature": "sig-value-123"}) == {"user2@example.com": 3, "otp": rc.PLACEHOLDER, "passwd": rc.PLACEHOLDER, "signature": rc.PLACEHOLDER}
    assert {jwt, "Form-pass-99", "st-12345678", "sig-value-123"} <= set(secrets)


def test_bearer_token_itself_is_registered():
    secrets: dict[str, set[str]] = {}
    rc.Sanitizer(secrets).headers(httpx.Headers({"Authorization": "Bearer tok-abcdef-123456"}))
    assert {"Bearer tok-abcdef-123456", "tok-abcdef-123456"} <= set(secrets) and "Bearer" not in secrets


def test_leak_search_finds_escaped_and_embedded_long_values():
    tricky = 'Pa"ss\\word\n1'
    assert rc.leaked(tricky, json.dumps({"note": f"密码是 {tricky}"}, ensure_ascii=False))
    assert rc.leaked("v2abcdefgh12sig-9Z", "prefixv2abcdefgh12sig-9Zsuffix")
    assert not rc.leaked("c" * 43, '{"utm_campaign": "' + "c" * 100 + '"}')
    assert not rc.leaked("abcdefgh12", "xabcdefgh12y")


def test_env_secrets_listed_once(monkeypatch):
    monkeypatch.setenv("VCO_TOKEN_SECRET", "token-secret-value-0123")
    monkeypatch.setenv("VCO_MASTER_KEYS", "1:master-key-one==,2:master-key-two==")
    monkeypatch.setenv("VCO_GOOGLE_CLIENT_SECRET", "")
    monkeypatch.setenv("VCO_DATABASE_URL", "postgresql+psycopg://vco:db-pass-word@127.0.0.1:5432/vco_test")
    assert env_names(rc.env_secrets()) == {"token-secret-value-0123": "环境变量 VCO_TOKEN_SECRET", "master-key-one==": "环境变量 VCO_MASTER_KEYS", "master-key-two==": "环境变量 VCO_MASTER_KEYS", "db-pass-word": "环境变量 VCO_DATABASE_URL 里的密码"}


def env_names(found):
    return {k: "、".join(sorted(v)) for k, v in found.items()}


def _transport(handler):
    return httpx.Client(transport=httpx.MockTransport(handler), base_url="http://testserver")


def test_push_by_content_type_upload_and_download_keep_no_content(tmp_path):
    def handler(request):
        if request.url.path.endswith("/events"):
            return httpx.Response(200, headers={"content-type": "text/event-stream; charset=utf-8"}, content=b"event: cue\ndata: {}\n\n")
        if request.url.path.endswith("/files/a.zip"):
            return httpx.Response(200, headers={"content-type": "application/zip"}, content=b"PK\x03\x04binary")
        return httpx.Response(201, json={"ok": True})

    cap = _capture(tmp_path)
    try:
        with _transport(handler) as c:
            c.get("/api/v1/jobs/job_x/events")
            c.get("/api/v1/extension/files/a.zip")
            c.post("/api/v1/jobs/job_x/audio-segments", files={"audio": ("a.ogg", b"OggS-binary-bytes", "audio/ogg")}, data={"sha256": "0" * 64})
    finally:
        rc.uninstall(cap)
    push, download, upload = _rows(tmp_path)
    assert push["stream"] is True and push["response"] is None
    assert download["response"] == {"类型": "application/zip", "大小": 10}
    assert upload["request"]["类型"] == "multipart/form-data" and set(upload["request"]) == {"类型", "大小"}
    assert "OggS" not in (tmp_path / rc.RAW_FILE).read_text(encoding="utf-8")


def test_followed_redirect_records_the_first_answer(tmp_path):
    def handler(request):
        if request.url.path == "/api/v1/auth/google/start":
            return httpx.Response(302, headers={"location": "/api/v1/health", "set-cookie": "vco_oauth=oauth-cookie-value; Path=/"})
        return httpx.Response(200, json={"status": "ok"})

    cap = _capture(tmp_path)
    try:
        with _transport(handler) as c:
            assert c.get("/api/v1/auth/google/start", follow_redirects=True).json() == {"status": "ok"}
    finally:
        rc.uninstall(cap)
    rows = _rows(tmp_path)
    assert [(r["template"], r["status"], r["response"]) for r in rows] == [("/api/v1/auth/google/start", 302, None)]
    assert "oauth-cookie-value" in cap.secrets


def test_old_summary_is_removed_when_capture_starts(tmp_path):
    (tmp_path / rc.SUMMARY_FILE).write_text("{}", encoding="utf-8")
    (tmp_path / rc.ROUTES_FILE).write_text("[]", encoding="utf-8")
    cap = _capture(tmp_path)
    assert not (tmp_path / rc.SUMMARY_FILE).exists() and not (tmp_path / rc.ROUTES_FILE).exists()
    rc.uninstall(cap)


def test_plugin_is_registered_only_with_the_option(request):
    registered = request.config.pluginmanager.has_plugin("tests.reference_capture")
    if registered:
        assert request.config.getoption("--reference-capture") and len(rc._sinks) == 1
    else:
        assert not rc._sinks and httpx.Client.send.__module__ == "httpx._client"
        with pytest.raises(ValueError):
            request.config.getoption("--reference-capture")


def test_code_suffix_fields_follow_the_code_rule():
    out = rc.Sanitizer({}).value({"error_code": "model.auth_failed", "test_error_code": None, "verification_code": "483920", "invite_code": "Ab3dEf9Z"})
    assert out == {"error_code": "model.auth_failed", "test_error_code": None, "verification_code": rc.PLACEHOLDER, "invite_code": rc.PLACEHOLDER}
