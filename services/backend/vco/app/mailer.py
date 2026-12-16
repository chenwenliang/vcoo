"""说明书：docs/reference/modules.md 1.13；发信设置 docs/reference/api-admin-ops.md 7.7（改这里时同步更新）。

有没有可用的发信只看 effective(...).available（F04.9 / F04.10 / F18.6 共用）。
"""

from __future__ import annotations

import logging
import smtplib
import socket
import ssl
from dataclasses import dataclass
from email.message import EmailMessage

from sqlalchemy.orm import Session

from vco import security
from vco.config import Settings
from vco.domain import mail as rules
from vco.domain.endpoints import ip_blocked, system_resolver
from vco.errors import AppError
from vco.models import DevOutbox, MailSettings

log = logging.getLogger("vco.mailer")

# 注册成功通知信（F04.9，按已确认原型 PROTO-001-v22 P8）
REGISTER_NOTICE_TEXT = {
    "zh": (
        "欢迎注册 VCO",
        "你好：\n\n你已用 {email} 注册了 VCO 账户。现在可以安装 VCO 插件，在 YouTube 和 X 上生成双语字幕，字幕会保存在你的资料库里。\n\n如果这不是你本人注册的，可以用登录页的“忘记密码”重设密码，再删除这个账户。\n\nVCO",
    ),
    "en": (
        "Welcome to VCO",
        "Hi,\n\nYou’ve created a VCO account with {email}. You can now install the VCO extension to get bilingual subtitles on YouTube and X, saved to your library.\n\nIf you didn’t sign up, use “Forgot password” on the login page to reset the password, then delete the account.\n\nVCO",
    ),
    "ja": (
        "VCO へようこそ",
        "こんにちは。\n\n{email} で VCO アカウントを作成しました。VCO 拡張機能をインストールすると、YouTube と X で二言語字幕を作成でき、字幕はライブラリに保存されます。\n\n心当たりがない場合は、ログインページの「パスワードをお忘れですか？」でパスワードを再設定し、このアカウントを削除してください。\n\nVCO",
    ),
}

# 找回密码邮件（F04.10，按已确认原型 PROTO-001-v22 P8）
RESET_TEXT = {
    "zh": (
        "VCO 找回密码",
        "你好：\n\n我们收到了为 {email} 重设 VCO 密码的申请。点下面的链接设置新密码（{minutes} 分钟内有效，只能用一次）：\n\n{link}\n\n如果不是你本人操作，请忽略这封邮件，你的密码不会改变。\n\nVCO",
    ),
    "en": (
        "Reset your VCO password",
        "Hi,\n\nWe received a request to reset the VCO password for {email}. Use the link below to set a new password (it works for {minutes} minutes and only once):\n\n{link}\n\nIf you didn’t ask for this, ignore this email — your password won’t change.\n\nVCO",
    ),
    "ja": (
        "VCO パスワードの再設定",
        "こんにちは。\n\n{email} の VCO パスワード再設定の申請を受け付けました。次のリンクから新しいパスワードを設定してください（{minutes} 分間有効、1 回だけ使えます）。\n\n{link}\n\n心当たりがない場合は、このメールを無視してください。パスワードは変わりません。\n\nVCO",
    ),
}


# 发信密码的加密绑定：固定用途，与用户模型密钥分开（沿用 security.encrypt_secret 的做法）
PASSWORD_OWNER, PASSWORD_ID, PASSWORD_USE = "platform", "mail_settings", "smtp_password"


@dataclass(frozen=True)
class MailConfig:
    source: str
    mode: str
    host: str
    port: int
    security: str
    username: str
    password: str | None
    from_addr: str
    register_notice: bool
    password_unreadable: bool = False

    @property
    def available(self) -> bool:
        if self.mode == "dev_outbox":
            return True  # 只可能来自服务器配置文件，正式环境由 Settings 校验禁止
        return rules.ready(self.mode, self.host, self.port, self.from_addr) and not self.password_unreadable


def env_config(settings: Settings) -> MailConfig:
    mode = settings.email_mode
    if mode == "dev_outbox" and settings.env == "production":
        mode = "off"
    return MailConfig("env", mode, settings.smtp_host, settings.smtp_port, "starttls", settings.smtp_user, settings.smtp_password or None, settings.smtp_from, settings.register_notice_enabled)


def saved_password(settings: Settings, row: MailSettings, keep: bool) -> tuple[str | None, bool]:
    """keep 为否时不留原文：只有要发信、发测试信时才把原文交出去。"""
    if row.password_ct is None or row.password_nonce is None or row.password_key_version is None:
        return None, False
    try:
        pw = security.decrypt_secret(settings, PASSWORD_OWNER, PASSWORD_ID, PASSWORD_USE, row.password_ct, row.password_nonce, row.password_key_version)
        return (pw if keep else None), False
    except Exception:  # 主密钥版本已删除、内容被改：当作读不出，不报 500
        log.warning("后台保存的发信密码无法解密")
        return None, True


def effective(db: Session, settings: Settings, with_password: bool = False) -> MailConfig:
    """with_password：要拿它发信时才带上密码原文（审查低-1）。"""
    row = db.get(MailSettings, 1)
    if row is None or not row.configured:
        return env_config(settings)
    pw, bad = saved_password(settings, row, keep=with_password)
    return MailConfig("admin", row.mode, row.host, row.port, row.security, row.username, pw, row.from_addr, row.register_notice, bad)


# ---------------- 发信服务器地址检查（PLAN-015-v1-C2 Q8） ----------------

resolve_host = system_resolver  # 测试可替换


class MailHostBlocked(Exception):
    """PLAN-015-v1-C2 Q8"""


def checked_ips(settings: Settings, cfg: MailConfig) -> list[str] | None:
    host = cfg.host.strip().rstrip(".").lower()
    if not settings.public_instance or cfg.source == "env" or host in {h.strip().rstrip(".").lower() for h in settings.mail_host_allowlist}:
        return None
    ips = resolve_host(cfg.host, cfg.port)
    if not ips or any(ip_blocked(ip) for ip in ips):
        raise MailHostBlocked(cfg.host)
    return ips


def _pinned(smtp_cls: type[smtplib.SMTP], ips: list[str] | None) -> type[smtplib.SMTP]:
    """只连检查过的地址：不让服务器名在检查之后再解析到别处。证书核对与 SNI 仍按服务器名（smtplib 用的是 _host）。"""
    if ips is None:
        return smtp_cls

    class Pinned(smtp_cls):
        def _get_socket(self, host, port, timeout):
            last: OSError | None = None
            for ip in ips:
                try:
                    return super()._get_socket(ip, port, timeout)
                except OSError as e:
                    last = e
            assert last is not None
            raise last

    return Pinned


class MailFailure(Exception):
    """只带分类和 SMTP 状态码，不带服务器原文和密码。"""

    def __init__(self, reason: str, code: int | None = None):
        super().__init__(reason if code is None else f"{reason} ({code})")
        self.reason, self.code = reason, code


def _tls_context(settings: Settings) -> ssl.SSLContext:
    return ssl.create_default_context(cafile=settings.smtp_ca_file or None)


def _reason_530(cfg: MailConfig, e: smtplib.SMTPResponseException) -> str:
    err = e.smtp_error if isinstance(e.smtp_error, bytes) else str(e.smtp_error).encode()
    return "tls_required" if cfg.security == "none" and b"STARTTLS" in err.upper() else "auth_required"


def deliver(settings: Settings, cfg: MailConfig, to: str, subject: str, body: str) -> None:
    timeout = settings.smtp_timeout_s
    phase = "message"
    try:
        msg = EmailMessage()
        msg["From"], msg["To"], msg["Subject"] = cfg.from_addr, to, subject
        msg.set_content(body)
        phase = "connect"
        ips = checked_ips(settings, cfg)
        if cfg.security == "ssl":
            smtp = _pinned(smtplib.SMTP_SSL, ips)(cfg.host, cfg.port, timeout=timeout, context=_tls_context(settings))
        else:
            smtp = _pinned(smtplib.SMTP, ips)(cfg.host, cfg.port, timeout=timeout)
        with smtp:
            if cfg.security == "starttls":
                phase = "starttls"
                smtp.starttls(context=_tls_context(settings))
            if cfg.username:
                phase = "login"
                smtp.login(cfg.username, cfg.password or "")
            phase = "send"
            smtp.send_message(msg)
    except MailHostBlocked as e:  # 页面上的测试信先检查过；到这里是检查之后地址变了，或后台保存的设置
        raise MailFailure("other") from e
    except smtplib.SMTPAuthenticationError as e:
        raise MailFailure("auth_failed", e.smtp_code) from e
    except smtplib.SMTPNotSupportedError as e:
        if phase == "starttls":
            raise MailFailure("tls_unsupported") from e
        # 不加密时服务器不提供登录：多半是要求先加密（如 587 端口）
        raise MailFailure("tls_required" if phase == "login" and cfg.security == "none" else "other") from e
    except smtplib.SMTPSenderRefused as e:
        raise MailFailure(_reason_530(cfg, e) if e.smtp_code == 530 else "sender_refused", e.smtp_code) from e
    except smtplib.SMTPRecipientsRefused as e:
        codes = [c for c, _ in e.recipients.values()]
        raise MailFailure("recipient_refused", codes[0] if codes else None) from e
    except smtplib.SMTPResponseException as e:  # 含连接时的问候被拒（SMTPConnectError）、DATA 被拒
        if e.smtp_code == 530:
            raise MailFailure(_reason_530(cfg, e), 530) from e
        raise MailFailure("server_error", e.smtp_code) from e
    except ssl.SSLError as e:
        raise MailFailure("tls_failed") from e
    except socket.gaierror as e:
        raise MailFailure("host_not_found") from e
    except ConnectionRefusedError as e:
        raise MailFailure("refused") from e
    except TimeoutError as e:  # socket.timeout 是它的别名
        raise MailFailure("timeout") from e
    except smtplib.SMTPServerDisconnected as e:  # 例如对 SSL 端口用了 STARTTLS / 不加密：服务器直接断开
        raise MailFailure("tls_failed" if phase in ("connect", "starttls") else "other") from e
    except (OSError, smtplib.SMTPException) as e:
        raise MailFailure("other") from e
    except UnicodeError as e:  # 地址转不成 IDNA；账号密码不是 ASCII（后台保存时已拦，这里兜底，审查中-1）
        raise MailFailure("host_not_found" if phase == "connect" else "other") from e
    except ValueError as e:  # 信头里有换行等
        raise MailFailure("other") from e


def send(db: Session, settings: Settings, to: str, subject: str, body: str, cfg: MailConfig | None = None) -> None:
    cfg = cfg or effective(db, settings, with_password=True)
    if not cfg.available:
        raise AppError("service.unavailable", "没有可用的发信配置")
    if cfg.mode == "dev_outbox":
        db.add(DevOutbox(to_email=to.lower(), subject=subject, body=body))
        return
    try:
        deliver(settings, cfg, to, subject, body)
    except MailFailure as e:
        log.warning("发信失败：%s", e)
        raise AppError("service.unavailable", "发信失败") from e
    except Exception as e:  # 兜底：任何意外都按发不出处理，调用者照常（注册照常、找回链接作废）
        log.warning("发信失败（意外错误 %s）", type(e).__name__)
        raise AppError("service.unavailable", "发信失败") from e


def send_register_notice(db: Session, settings: Settings, cfg: MailConfig, to: str, lang: str) -> bool:
    """调用者在注册提交之后再调用、cfg 在提交前读好：发信时不占数据库事务（ISS-111，F18.6 Q8）。"""
    if not (cfg.available and cfg.register_notice):
        return False
    subject, body = REGISTER_NOTICE_TEXT.get(lang, REGISTER_NOTICE_TEXT["en"])
    try:
        send(db, settings, to, subject, body.format(email=to), cfg)
    except Exception:  # 任何发信错误都不影响已完成的注册（审查中-1）
        log.warning("注册成功通知信发送失败（注册照常完成）", exc_info=True)
        return False
    return True
