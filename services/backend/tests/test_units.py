"""单元：密钥加密、地址安全检查、状态机、语言标签。"""

import pytest
from cryptography.exceptions import InvalidTag

from vco import security
from vco.config import get_settings
from vco.domain.catalog import domain_fingerprint, is_language_tag
from vco.domain.endpoints import check_endpoint, normalize_endpoint
from vco.domain.jobs import ACTIVE, TERMINAL, TRANSITIONS, can_transition
from vco.errors import AppError


def test_encrypt_roundtrip_and_binding():
    s = get_settings()
    ct, nonce, ver = security.encrypt_secret(s, "usr_a", "cred_1", "https://api.example.com/v1", "sk-secret-1234")
    assert b"sk-secret" not in ct and len(nonce) == 12 and ver == 1
    assert security.decrypt_secret(s, "usr_a", "cred_1", "https://api.example.com/v1", ct, nonce, ver) == "sk-secret-1234"
    # 换所有者、换凭据、换地址都无法解密
    for owner, cred, ep in [("usr_b", "cred_1", "https://api.example.com/v1"), ("usr_a", "cred_2", "https://api.example.com/v1"), ("usr_a", "cred_1", "https://evil.example/v1")]:
        with pytest.raises(InvalidTag):
            security.decrypt_secret(s, owner, cred, ep, ct, nonce, ver)
    # 每次 nonce 不同
    ct2, nonce2, _ = security.encrypt_secret(s, "usr_a", "cred_1", "https://api.example.com/v1", "sk-secret-1234")
    assert nonce2 != nonce and ct2 != ct


def test_key_rotation_old_version_still_decrypts(monkeypatch):
    s = get_settings()
    ct, nonce, ver = security.encrypt_secret(s, "u", "c", "e", "secret-value")
    monkeypatch.setenv("VCO_CURRENT_KEY_VERSION", "2")
    get_settings.cache_clear()
    try:
        s2 = get_settings()
        assert security.decrypt_secret(s2, "u", "c", "e", ct, nonce, ver) == "secret-value"
        assert security.encrypt_secret(s2, "u", "c", "e", "x")[2] == 2
    finally:
        get_settings.cache_clear()


def test_mask():
    assert security.mask_secret("sk-abcdefghijkl1234") == "••••1234"
    assert security.mask_secret("short") == "••••"


def public(host, port):
    return ["93.184.216.34"]


@pytest.mark.parametrize(
    "url",
    [
        "http://api.example.com",  # 非 https
        "https://127.0.0.1/v1",
        "https://10.0.0.5",
        "https://192.168.1.1",
        "https://169.254.169.254/latest",  # 云平台元数据
        "https://[::1]/",
        "https://[::ffff:127.0.0.1]/",
        "https://100.64.0.1",  # 运营商 NAT
        "https://0.0.0.0",
        "https://api.example.com:22",
    ],
)
def test_blocked_endpoints(url):
    with pytest.raises(AppError) as e:
        check_endpoint(url, public_instance=True, allowlist=[], resolver=public)
    assert e.value.code in ("profile.endpoint_blocked", "profile.endpoint_invalid")


def test_dns_to_private_blocked():
    with pytest.raises(AppError) as e:
        check_endpoint("https://internal.example.com", public_instance=True, allowlist=[], resolver=lambda h, p: ["93.184.216.34", "10.1.2.3"])
    assert e.value.code == "profile.endpoint_blocked"


@pytest.mark.parametrize("url", ["https://user:pw@api.example.com", "https://api.example.com/v1?x=1", "ftp://api.example.com", "not a url", ""])
def test_invalid_endpoints(url):
    with pytest.raises(AppError):
        check_endpoint(url, public_instance=True, allowlist=[], resolver=public)


def test_normalize():
    assert normalize_endpoint("HTTPS://API.Example.com:443/v1/") == "https://api.example.com/v1"
    assert check_endpoint("https://api.example.com/v1/", public_instance=True, allowlist=[], resolver=public) == "https://api.example.com/v1"


def test_allowlist_only_for_self_hosted():
    assert check_endpoint("http://localhost:11434/v1", public_instance=False, allowlist=["http://localhost:11434/v1"], resolver=public) == "http://localhost:11434/v1"
    with pytest.raises(AppError):
        check_endpoint("http://localhost:11434/v1", public_instance=True, allowlist=["http://localhost:11434/v1"], resolver=public)


def test_state_machine_complete_and_terminal_frozen():
    assert set(TRANSITIONS) == ACTIVE | TERMINAL
    for t in TERMINAL:
        assert not TRANSITIONS[t]
    assert can_transition("blocked_configuration", "probing")
    assert not can_transition("completed", "running")
    assert not can_transition("created", "completed")
    for s in ACTIVE:
        assert can_transition(s, "cancelled")


def test_language_tags():
    for ok in ["en", "zh-Hans", "zh-Hant", "pt-BR", "es-419", "und", "mul"]:
        assert is_language_tag(ok)
    for bad in ["", "english", "zh_Hans", "e", "en-"]:
        assert not is_language_tag(bad)


def test_domain_fingerprint():
    assert domain_fingerprint("finance", None) == domain_fingerprint("finance", "")
    assert domain_fingerprint("custom", "芯片") != domain_fingerprint("custom", "游戏")
