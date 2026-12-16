"""说明书：docs/reference/api.md 1.3、第二节（改这里时同步更新）。"""

from __future__ import annotations

import base64
import hashlib
import hmac
import os
import secrets
import time

import jwt
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from vco.config import Settings


# ---- 模型密钥：AES-256-GCM，每条随机 nonce；附加认证数据绑定 所有者 + 凭据 + 地址 ----


def _aad(owner_id: str, credential_id: str, endpoint: str) -> bytes:
    return f"vco-cred-v1|{owner_id}|{credential_id}|{endpoint}".encode()


def encrypt_secret(settings: Settings, owner_id: str, credential_id: str, endpoint: str, secret: str) -> tuple[bytes, bytes, int]:
    ver = settings.current_key_version
    key = settings.master_key_map()[ver]
    nonce = os.urandom(12)
    ct = AESGCM(key).encrypt(nonce, secret.encode(), _aad(owner_id, credential_id, endpoint))
    return ct, nonce, ver


def decrypt_secret(settings: Settings, owner_id: str, credential_id: str, endpoint: str, ct: bytes, nonce: bytes, ver: int) -> str:
    """只在实际调用模型时短暂解密；任何字段被篡改或换绑都会失败。"""
    key = settings.master_key_map()[ver]
    return AESGCM(key).decrypt(nonce, ct, _aad(owner_id, credential_id, endpoint)).decode()


def mask_secret(secret: str) -> str:
    s = secret.strip()
    tail = s[-4:] if len(s) >= 12 else ""
    return f"••••{tail}"


# ---- 令牌与验证码摘要（数据库只存摘要） ----


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def keyed_hash(settings: Settings, value: str) -> str:
    """验证码等低熵值用带服务端密钥的 HMAC，防止数据库泄漏后被穷举。"""
    return hmac.new(settings.token_secret.encode(), value.encode(), hashlib.sha256).hexdigest()


def new_token(nbytes: int = 32) -> str:
    return secrets.token_urlsafe(nbytes)


# ---- 密码：scrypt 加盐慢哈希；参数随值保存（scrypt$n$r$p$盐$摘要），以后可以升级强度 ----

_SCRYPT = {"n": 2**14, "r": 8, "p": 1}


def hash_password(password: str) -> str:
    salt = os.urandom(16)
    dk = hashlib.scrypt(password.encode(), salt=salt, dklen=32, **_SCRYPT)
    return "scrypt${n}${r}${p}${s}${d}".format(**_SCRYPT, s=base64.b64encode(salt).decode(), d=base64.b64encode(dk).decode())


def verify_password(password: str, stored: str | None) -> bool:
    """stored 为空（还没设密码）时也做一次同样耗时的计算再返回 False，响应时间不泄露账户情况。"""
    try:
        algo, n, r, p, salt, digest = (stored or _DUMMY).split("$")
        dk = hashlib.scrypt(password.encode(), salt=base64.b64decode(salt), dklen=32, n=int(n), r=int(r), p=int(p))
    except (ValueError, TypeError):
        return False
    return stored is not None and algo == "scrypt" and hmac.compare_digest(dk, base64.b64decode(digest))


_DUMMY = hash_password(secrets.token_urlsafe(12))


# ---- 图形校验码答案：去掉 0/O、1/I/L 这类容易看错的字符 ----

CAPTCHA_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"


def new_captcha_answer(length: int = 4) -> str:
    return "".join(secrets.choice(CAPTCHA_ALPHABET) for _ in range(length))


def pkce_challenge(verifier: str) -> str:
    return base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()


# ---- 插件访问令牌：每次请求仍要到数据库核对会话没被作废 ----


def issue_access_token(settings: Settings, user_id: str, session_id: str) -> tuple[str, int]:
    now = int(time.time())
    exp = now + settings.access_token_ttl_s
    tok = jwt.encode({"sub": user_id, "sid": session_id, "typ": "ext", "iat": now, "exp": exp}, settings.token_secret, algorithm="HS256")
    return tok, exp


def read_access_token(settings: Settings, token: str) -> dict | None:
    try:
        claims = jwt.decode(token, settings.token_secret, algorithms=["HS256"], options={"require": ["sub", "sid", "exp"]})
    except jwt.PyJWTError:
        return None
    return claims if claims.get("typ") == "ext" else None
