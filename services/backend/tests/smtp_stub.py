"""本机假 SMTP 服务（F18.6 测试用，模拟）：不加密、STARTTLS、SSL/TLS 三个端口，证书由本机临时生成的测试 CA 签发。

- 必须登录，账号 USER / 密码 PASSWORD；收件人以 reject@ 开头的拒收（550），发件人以 badsender@ 开头的拒收（553），收件人以 dataerr@ 开头的信件内容被拒（554）。
- 收到的信记在内存（后端测试直接看 Stub.messages），也追加到 out_dir/messages.jsonl（浏览器测试读这个文件）。
- 后端测试：start(...) 拿到 Stub；浏览器测试服务：python tests/smtp_stub.py --dir <目录> --base-port <端口>（scripts/e2e-stack.sh 启动）。
"""

from __future__ import annotations

import argparse
import datetime as dt
import ipaddress
import json
import logging
import signal
import ssl
import threading
import warnings
from dataclasses import dataclass, field
from email import message_from_bytes
from email.policy import default as default_policy
from pathlib import Path

from aiosmtpd.controller import Controller
from aiosmtpd.smtp import AuthResult, LoginPassword
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

USER = "vco-test"
PASSWORD = "smtp-pass-1"
HOST = "localhost"


def _cert(subject: str, issuer_key, issuer_name, key, ca: bool) -> x509.Certificate:
    now = dt.datetime.now(dt.timezone.utc)
    b = (
        x509.CertificateBuilder()
        .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, subject)]))
        .issuer_name(issuer_name or x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, subject)]))
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - dt.timedelta(days=1))
        .not_valid_after(now + dt.timedelta(days=7))
        .add_extension(x509.BasicConstraints(ca=ca, path_length=None), critical=True)
    )
    if ca:
        b = b.add_extension(x509.KeyUsage(True, False, False, False, False, True, True, False, False), critical=True)
    else:
        b = b.add_extension(x509.SubjectAlternativeName([x509.DNSName(HOST), x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]), critical=False)
    return b.sign(issuer_key, hashes.SHA256())


def make_certs(d: Path) -> tuple[Path, Path, Path]:
    """测试 CA（ca.pem，给后端 VCO_SMTP_CA_FILE）与 localhost 的服务器证书。"""
    d.mkdir(parents=True, exist_ok=True)
    ca_key = ec.generate_private_key(ec.SECP256R1())
    ca = _cert("VCO test CA", ca_key, None, ca_key, True)
    key = ec.generate_private_key(ec.SECP256R1())
    srv = _cert(HOST, ca_key, ca.subject, key, False)
    (d / "ca.pem").write_bytes(ca.public_bytes(serialization.Encoding.PEM))
    (d / "server.pem").write_bytes(srv.public_bytes(serialization.Encoding.PEM))
    (d / "server.key").write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    return d / "ca.pem", d / "server.pem", d / "server.key"


@dataclass
class Stub:
    dir: Path
    ca_file: Path
    plain_port: int
    starttls_port: int
    ssl_port: int
    messages: list[dict] = field(default_factory=list)
    controllers: list[Controller] = field(default_factory=list)
    lock: threading.Lock = field(default_factory=threading.Lock)

    def clear(self) -> None:
        with self.lock:
            self.messages.clear()
        (self.dir / "messages.jsonl").write_text("")

    def stop(self) -> None:
        for c in self.controllers:
            c.stop()


class _Handler:
    def __init__(self, stub: Stub):
        self.stub = stub

    async def handle_MAIL(self, server, session, envelope, address, mail_options):
        if address.lower().startswith("badsender@"):
            return "553 5.7.1 sender rejected"
        envelope.mail_from = address
        return "250 OK"

    async def handle_RCPT(self, server, session, envelope, address, rcpt_options):
        if address.lower().startswith("reject@"):
            return "550 5.1.1 recipient rejected"
        envelope.rcpt_tos.append(address)
        return "250 OK"

    async def handle_DATA(self, server, session, envelope):
        if any(a.lower().startswith("dataerr@") for a in envelope.rcpt_tos):
            return "554 5.6.0 message rejected"
        m = message_from_bytes(envelope.content, policy=default_policy)
        rec = {
            "from": envelope.mail_from,
            "to": list(envelope.rcpt_tos),
            "header_from": str(m["From"]),
            "subject": str(m["Subject"]),
            "body": m.get_body(preferencelist=("plain",)).get_content(),
            "tls": server.transport.get_extra_info("ssl_object") is not None,
            "auth": session.authenticated,
            "port": server._vco_port,
        }
        with self.stub.lock:
            self.stub.messages.append(rec)
            with (self.stub.dir / "messages.jsonl").open("a") as f:
                f.write(json.dumps(rec, ensure_ascii=False) + "\n")
        return "250 Message accepted"


def _auth(server, session, envelope, mechanism, data):
    ok = isinstance(data, LoginPassword) and data.login.decode() == USER and data.password.decode() == PASSWORD
    return AuthResult(success=ok, handled=False)


class _Controller(Controller):
    def factory(self):
        s = super().factory()
        s._vco_port = self.port
        return s


def start(d: Path, base_port: int) -> Stub:
    # 测试里故意用错证书、错端口：aiosmtpd 会打印异常和“没要求加密却要求登录”的提醒，这里不输出
    logging.getLogger("mail.log").setLevel(logging.CRITICAL)
    warnings.filterwarnings("ignore", module="aiosmtpd")
    ca, cert, key = make_certs(d)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(cert, key)
    stub = Stub(d, ca, base_port, base_port + 1, base_port + 2)
    stub.clear()
    h = _Handler(stub)
    common = {"hostname": "127.0.0.1", "authenticator": _auth, "auth_require_tls": False, "auth_required": True}
    stub.controllers = [
        _Controller(h, port=stub.plain_port, **common),
        _Controller(h, port=stub.starttls_port, tls_context=ctx, **common),
        _Controller(h, port=stub.ssl_port, ssl_context=ctx, **common),
    ]
    for c in stub.controllers:
        c.start()
    return stub


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--dir", required=True)
    ap.add_argument("--base-port", type=int, required=True)
    a = ap.parse_args()
    st = start(Path(a.dir), a.base_port)
    print(f"SMTP stub: plain {st.plain_port}, starttls {st.starttls_port}, ssl {st.ssl_port}, ca {st.ca_file}", flush=True)
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    stop.wait()
    st.stop()
