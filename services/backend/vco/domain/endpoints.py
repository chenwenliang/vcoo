"""说明书：docs/reference/modules.md 1.8（改这里时同步更新）。防 SSRF（需求 11.3）；真正连接时还要再查一次（adapters/http_call.py，ISS-008 ②）。"""

from __future__ import annotations

import ipaddress
import socket
from collections.abc import Callable
from urllib.parse import urlsplit, urlunsplit

from vco.errors import AppError

Resolver = Callable[[str, int], list[str]]
ALLOWED_PORTS = (443, 8443)  # 说明页经接口读这个值（ISS-126）


def system_resolver(host: str, port: int) -> list[str]:
    infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    # 保留系统给出的顺序：连接时按这个顺序试，与系统自己连接时相同（M4.8 独立审查低 1）
    return list(dict.fromkeys(i[4][0] for i in infos))


def normalize_endpoint(raw: str) -> str:
    raw = (raw or "").strip()
    try:
        parts = urlsplit(raw)
    except ValueError as e:
        raise AppError("profile.endpoint_invalid") from e
    if parts.scheme.lower() not in ("https", "http") or not parts.hostname:
        raise AppError("profile.endpoint_invalid")
    if parts.username or parts.password:
        raise AppError("profile.endpoint_invalid", "地址中不能包含账号密码")
    if parts.query or parts.fragment:
        raise AppError("profile.endpoint_invalid", "地址中不能包含查询参数")
    scheme = parts.scheme.lower()
    host = parts.hostname.lower()
    try:
        port = parts.port
    except ValueError as e:
        raise AppError("profile.endpoint_invalid") from e
    netloc = host if ":" not in host else f"[{host}]"
    if port and not (scheme == "https" and port == 443) and not (scheme == "http" and port == 80):
        netloc = f"{netloc}:{port}"
    path = parts.path.rstrip("/")
    return urlunsplit((scheme, netloc, path, "", ""))


def ip_blocked(ip: str) -> bool:
    addr = ipaddress.ip_address(ip)
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped:
        addr = addr.ipv4_mapped
    if (
        addr.is_private
        or addr.is_loopback
        or addr.is_link_local
        or addr.is_multicast
        or addr.is_reserved
        or addr.is_unspecified
        or not addr.is_global
    ):
        return True
    return False


def check_endpoint(raw: str, *, public_instance: bool, allowlist: list[str], resolver: Resolver | None = None, resolve: bool = True) -> str:
    url = normalize_endpoint(raw)
    if not public_instance and url in {normalize_endpoint(a) for a in allowlist}:
        return url
    parts = urlsplit(url)
    if parts.scheme != "https":
        raise AppError("profile.endpoint_blocked", "公共实例只接受 https 地址")
    port = parts.port or 443
    if port not in ALLOWED_PORTS:
        raise AppError("profile.endpoint_blocked", "端口不在允许范围")
    host = parts.hostname or ""
    try:
        literal = ipaddress.ip_address(host)
    except ValueError:
        literal = None
    if literal is not None:
        ips = [str(literal)]
    elif not resolve:
        return url
    else:
        try:
            ips = (resolver or system_resolver)(host, port)
        except OSError as e:
            raise AppError("profile.endpoint_invalid", "域名无法解析") from e
        except UnicodeError as e:  # 连续两个点、某段超过 63 个字（ISS-216）
            raise AppError("profile.endpoint_invalid", "域名格式不正确") from e
    if not ips or any(ip_blocked(ip) for ip in ips):
        raise AppError("profile.endpoint_blocked", "地址指向内网或保留地址")
    return url
