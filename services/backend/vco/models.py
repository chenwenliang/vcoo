"""数据模型（需求第 9 节）。所有时间为 UTC；媒体时间统一整数毫秒。
字段的含义以本文件的注释为准，说明书只引用（docs/reference/modules.md 开头，PLAN-028-v2 修订 10）。

删除账户采用硬删除，用户拥有的数据通过外键 ON DELETE CASCADE 一并清除（需求 3.5、11.4）。
"""

from __future__ import annotations

from datetime import date, datetime

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    Date,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    LargeBinary,
    SmallInteger,
    String,
    Text,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

from vco.domain.jobs import ACTIVE


class Base(DeclarativeBase):
    pass


def _now():
    return mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)


def _owner(nullable: bool = False):
    return mapped_column(String(40), ForeignKey("users.id", ondelete="CASCADE"), nullable=nullable, index=True)


# ---------- 身份与凭据 ----------


class User(Base):
    __tablename__ = "users"
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    # 邮箱的显示写法（F04.9 起保留注册时输入的大小写，只规范化域名；没有发信时未验证归属），用于展示与发信；
    # 判断是否同一邮箱用 auth_identities.provider_subject（小写）；不作为账户合并依据（需求 11.1）
    email: Mapped[str | None] = mapped_column(String(320))
    preferences: Mapped[dict] = mapped_column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    # 同意的注册协议与隐私说明版本、时间（F04.8）；为空表示没同意过
    terms_version: Mapped[str | None] = mapped_column(String(16))
    terms_accepted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # 密码的加盐慢哈希（F04.9，security.hash_password）；为空表示还没设密码（早期用验证码注册的账户）
    password_hash: Mapped[str | None] = mapped_column(String(255))
    created_at: Mapped[datetime] = _now()
    # 看板数据（F18.1b）：注册时的国家代码（查不到为空）、注册入口 web | extension、获取渠道（来源域名与推广参数）、
    # 第一次有译文出来的时间（以后不变）
    signup_country: Mapped[str | None] = mapped_column(String(2))
    signup_via: Mapped[str | None] = mapped_column(String(16))
    acquisition: Mapped[dict | None] = mapped_column(JSONB)
    first_generation_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # 后台用户管理（F18.2）：停用时间（空 = 正常；停用后不能登录）、管理员重置密码后必须先改密码（与停用分开记，启用不清除，Q2）
    disabled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    must_change_password: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("false"))


class AuthIdentity(Base):
    __tablename__ = "auth_identities"
    __table_args__ = (UniqueConstraint("provider", "provider_subject"),)
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    user_id: Mapped[str] = _owner()
    provider: Mapped[str] = mapped_column(String(16), nullable=False)  # email | google
    provider_subject: Mapped[str] = mapped_column(String(320), nullable=False)
    email: Mapped[str | None] = mapped_column(String(320))
    created_at: Mapped[datetime] = _now()


class AuthSession(Base):
    """登录会话。web：Cookie 中的不透明令牌（只存摘要）；extension：刷新令牌族（见 RefreshToken）。"""

    __tablename__ = "sessions"
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    user_id: Mapped[str] = _owner()
    kind: Mapped[str] = mapped_column(String(16), nullable=False)  # web | extension
    token_hash: Mapped[str | None] = mapped_column(String(64), unique=True)  # web 会话令牌摘要
    csrf_hash: Mapped[str | None] = mapped_column(String(64))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    last_used_at: Mapped[datetime] = _now()
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    revoked_reason: Mapped[str | None] = mapped_column(String(32))
    # 插件会话：由哪一份网站会话换来（F04.11，同一浏览器里的“一对”）；主动退出时一起作废。改动前的会话为空
    parent_session_id: Mapped[str | None] = mapped_column(String(40), ForeignKey("sessions.id", ondelete="SET NULL"), index=True)
    # 登录时账户正处于“必须改密码”（F18.2）：这份会话只能看自己、改密码、退出；改完密码改回否
    password_change_only: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("false"))
    created_at: Mapped[datetime] = _now()


class RefreshToken(Base):
    """插件刷新令牌，每次使用即轮换；已用过的令牌再次出现视为泄漏，整族会话撤销。"""

    __tablename__ = "refresh_tokens"
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    session_id: Mapped[str] = mapped_column(String(40), ForeignKey("sessions.id", ondelete="CASCADE"), index=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, nullable=False)
    used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = _now()


class Captcha(Base):
    """图形校验码（F04.9）：只存答案的带密钥摘要；每张只能用一次，过期或答错即作废。"""

    __tablename__ = "captchas"
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    answer_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    # 仅开发 / 测试环境保存答案原文，供自动测试经 /dev/captcha-answer 读取（PLAN-009-v1-F04.9 Q4）；正式环境始终为空
    dev_answer: Mapped[str | None] = mapped_column(String(8))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = _now()


class LoginFailure(Base):
    """同一邮箱（小写）从同一来源连续输错密码的次数与锁定时间（F04.9；按来源分开记，PLAN-015-v1-C2 Q2）；邮箱不存在也同样记录，不泄露是否注册。"""

    __tablename__ = "login_failures"
    email: Mapped[str] = mapped_column(String(320), primary_key=True)
    source: Mapped[str] = mapped_column(String(64), primary_key=True)  # 请求的来源（IP）
    count: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")
    locked_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[datetime] = _now()


class PasswordReset(Base):
    """找回密码链接（F04.10）：只存令牌的带密钥摘要；15 分钟有效、只能用一次；申请新链接或设置成功后其他链接作废。"""

    __tablename__ = "password_resets"
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    user_id: Mapped[str] = _owner()
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = _now()


class OAuthState(Base):
    """Google 授权流程的一次性状态（state/nonce/PKCE），10 分钟有效。"""

    __tablename__ = "oauth_states"
    id: Mapped[str] = mapped_column(String(64), primary_key=True)  # state 摘要
    nonce: Mapped[str] = mapped_column(String(64), nullable=False)
    code_verifier: Mapped[str] = mapped_column(String(128), nullable=False)
    mode: Mapped[str] = mapped_column(String(16), nullable=False)  # login | link
    user_id: Mapped[str | None] = _owner(nullable=True)
    return_to: Mapped[str] = mapped_column(String(512), nullable=False, server_default="/")
    ui_language: Mapped[str] = mapped_column(String(8), nullable=False, server_default="en")
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    consumed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class ExtensionAuthCode(Base):
    """网站登录后交给插件的一次性码（60 秒，PKCE 绑定）。"""

    __tablename__ = "extension_auth_codes"
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    code_hash: Mapped[str] = mapped_column(String(64), unique=True, nullable=False)
    user_id: Mapped[str] = _owner()
    code_challenge: Mapped[str] = mapped_column(String(128), nullable=False)
    web_session_id: Mapped[str | None] = mapped_column(String(40))  # 换码的网站会话（F04.11）
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    consumed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class DevOutbox(Base):
    """仅开发/测试：代替真实发信，验证码显示在本机测试页。生产配置禁止启用。"""

    __tablename__ = "dev_outbox"
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    to_email: Mapped[str] = mapped_column(String(320), index=True)
    subject: Mapped[str] = mapped_column(String(200))
    body: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = _now()


class RateLimit(Base):
    """固定窗口计数（DEC-007：用数据库代替 Redis）。"""

    __tablename__ = "rate_limits"
    key: Mapped[str] = mapped_column(String(200), primary_key=True)
    window_start: Mapped[datetime] = mapped_column(DateTime(timezone=True), primary_key=True)
    count: Mapped[int] = mapped_column(Integer, nullable=False)


class ProviderCredential(Base):
    __tablename__ = "provider_credentials"
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    owner_id: Mapped[str] = _owner()
    protocol: Mapped[str] = mapped_column(String(32), nullable=False)
    endpoint: Mapped[str] = mapped_column(String(512), nullable=False)  # 凭据绑定地址
    encrypted_secret: Mapped[bytes] = mapped_column(LargeBinary, nullable=False)
    nonce: Mapped[bytes] = mapped_column(LargeBinary, nullable=False)
    key_version: Mapped[int] = mapped_column(Integer, nullable=False)
    mask: Mapped[str] = mapped_column(String(32), nullable=False)
    created_at: Mapped[datetime] = _now()


class ModelProfile(Base):
    __tablename__ = "model_profiles"
    __table_args__ = (
        UniqueConstraint("owner_id", "purpose"),
        CheckConstraint("purpose in ('translation','asr')", name="ck_profile_purpose"),
    )
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    owner_id: Mapped[str] = _owner()
    purpose: Mapped[str] = mapped_column(String(16), nullable=False)
    protocol: Mapped[str] = mapped_column(String(32), nullable=False)  # openai_compatible | gemini | anthropic | whisperx（自建识别）
    endpoint: Mapped[str] = mapped_column(String(512), nullable=False)
    model: Mapped[str] = mapped_column(String(200), nullable=False)
    credential_id: Mapped[str | None] = mapped_column(
        String(40), ForeignKey("provider_credentials.id", ondelete="SET NULL")
    )
    # {"translate": "supported|unsupported|unknown", "asr_timestamps": "..."}
    capabilities: Mapped[dict] = mapped_column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    test_status: Mapped[str] = mapped_column(String(16), nullable=False, server_default="untested")
    test_error_code: Mapped[str | None] = mapped_column(String(64))
    tested_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # 正在测试连接：这次测试的开始时间（PLAN-015-v1-A2）；同一份配置同时只测一次，过期（profile_test_total_s + 余量）后不再算
    test_started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = _now()
    updated_at: Mapped[datetime] = _now()


# ---------- 视频与源材料 ----------


class Video(Base):
    __tablename__ = "videos"
    __table_args__ = (UniqueConstraint("platform", "platform_video_id", "media_variant"),)
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    platform: Mapped[str] = mapped_column(String(16), nullable=False)  # youtube | x
    platform_video_id: Mapped[str] = mapped_column(String(100), nullable=False)
    media_variant: Mapped[str] = mapped_column(String(100), nullable=False, server_default="")
    canonical_url: Mapped[str] = mapped_column(String(512), nullable=False)
    duration_ms: Mapped[int | None] = mapped_column(BigInteger)
    revision_hint: Mapped[str | None] = mapped_column(String(100))
    # 后台内容管理显示用（F18.3 Q1）：插件建任务、复制、加载字幕时带来的最近一次非空标题与截图地址；用户接口不返回
    title: Mapped[str | None] = mapped_column(Text)
    cover_url: Mapped[str | None] = mapped_column(String(1024))
    created_at: Mapped[datetime] = _now()


class SourceTrack(Base):
    __tablename__ = "source_tracks"
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    owner_id: Mapped[str] = _owner()
    video_id: Mapped[str] = mapped_column(String(40), ForeignKey("videos.id"), index=True)
    source_type: Mapped[str] = mapped_column(String(16), nullable=False)  # human_caption | platform_auto（X 平台自动字幕，ISS-085）| asr
    language: Mapped[str] = mapped_column(String(35), nullable=False)
    origin_evidence: Mapped[dict] = mapped_column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    coverage: Mapped[list] = mapped_column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))
    revision: Mapped[int] = mapped_column(Integer, nullable=False, server_default="1")
    created_at: Mapped[datetime] = _now()


class SourceCue(Base):
    __tablename__ = "source_cues"
    __table_args__ = (
        UniqueConstraint("track_id", "cue_id"),
        CheckConstraint("start_ms >= 0 and end_ms > start_ms", name="ck_source_cue_range"),
    )
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    track_id: Mapped[str] = mapped_column(String(40), ForeignKey("source_tracks.id", ondelete="CASCADE"), index=True)
    cue_id: Mapped[str] = mapped_column(String(40), nullable=False)
    start_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    end_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    text: Mapped[str] = mapped_column(Text, nullable=False)
    language: Mapped[str | None] = mapped_column(String(35))
    timing_quality: Mapped[str] = mapped_column(String(16), nullable=False, server_default="verified")


# ---------- 字幕版本、资料库与共享 ----------


class SubtitleVersion(Base):
    __tablename__ = "subtitle_versions"
    __table_args__ = (
        Index("ix_versions_match", "video_id", "source_language", "target_language", "domain_hash"),
        CheckConstraint("status in ('in_progress','complete','partial')", name="ck_version_status"),
    )
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    owner_id: Mapped[str] = _owner()
    video_id: Mapped[str] = mapped_column(String(40), ForeignKey("videos.id"), nullable=False)
    source_track_id: Mapped[str | None] = mapped_column(
        String(40), ForeignKey("source_tracks.id", ondelete="SET NULL")
    )
    source_language: Mapped[str] = mapped_column(String(35), nullable=False)
    target_language: Mapped[str] = mapped_column(String(35), nullable=False)
    domain_id: Mapped[str] = mapped_column(String(32), nullable=False)
    domain_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    status: Mapped[str] = mapped_column(String(16), nullable=False, server_default="in_progress")
    generation_metadata: Mapped[dict] = mapped_column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    sharing_enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default="false")
    # 开启共享的时间（F11.1 Q4，详情显示“已共享（日期 起）”）；未共享为空，撤销时清空
    shared_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # 内容变化但字幕行时间记不下的时刻（F11.1-v2）：恢复原译文删掉补写的行、按组共享换成这一份时写。最近更新 = 它与字幕行、改译文记录时间中最晚的
    content_updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # 转为平台公共字幕的时间（F18.3 Q2）；不是平台公共的为空
    public_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = _now()


class TranslatedCue(Base):
    __tablename__ = "translated_cues"
    __table_args__ = (
        UniqueConstraint("version_id", "cue_id"),
        Index("ix_translated_cues_start", "version_id", "start_ms"),
        CheckConstraint("start_ms >= 0 and end_ms > start_ms", name="ck_translated_cue_range"),
    )
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    version_id: Mapped[str] = mapped_column(String(40), ForeignKey("subtitle_versions.id", ondelete="CASCADE"))
    cue_id: Mapped[str] = mapped_column(String(40), nullable=False)
    revision: Mapped[int] = mapped_column(Integer, nullable=False)
    epoch: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")
    start_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    end_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    source_text: Mapped[str] = mapped_column(Text, nullable=False)
    target_text: Mapped[str] = mapped_column(Text, nullable=False)
    finalized: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default="false")
    # 这一行属于哪一句（该句第一行的 cue_id；F08.1-v2 浮窗整句显示）。没有时浮窗按逐行显示
    sentence_id: Mapped[str | None] = mapped_column(String(40))
    updated_at: Mapped[datetime] = _now()


class SentenceEdit(Base):
    """用户改过 / 补写的一句译文（F10.8，PLAN-005-v4-F10.8-v2 4.2）。

    三层：原文与时间（source_cues）不改；这里原样存你写的整句与模型原来各行的译文（可恢复）；
    各行的“当前译文”（translated_cues.target_text）由整句拆出来写好，读译文的地方不用判断。
    machine：{行编号: 模型原来的译文}；补写的行（原来没有译文记录）为 null，恢复时删掉那一行。"""

    __tablename__ = "sentence_edits"
    __table_args__ = (UniqueConstraint("version_id", "sentence_id"),)
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    version_id: Mapped[str] = mapped_column(String(40), ForeignKey("subtitle_versions.id", ondelete="CASCADE"), index=True)
    sentence_id: Mapped[str] = mapped_column(String(40), nullable=False)  # 这一句第一行的编号
    cue_ids: Mapped[list] = mapped_column(JSONB, nullable=False)  # 这一句包含的行（按时间）
    text: Mapped[str] = mapped_column(Text, nullable=False)  # 你写的整句
    machine: Mapped[dict] = mapped_column(JSONB, nullable=False)
    updated_at: Mapped[datetime] = _now()


class ShareGrant(Base):
    __tablename__ = "share_grants"
    __table_args__ = (UniqueConstraint("recipient_user_id", "version_id"),)
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    owner_user_id: Mapped[str] = mapped_column(String(40), ForeignKey("users.id", ondelete="CASCADE"), index=True)
    recipient_user_id: Mapped[str] = mapped_column(String(40), ForeignKey("users.id", ondelete="CASCADE"))
    version_id: Mapped[str] = mapped_column(String(40), ForeignKey("subtitle_versions.id", ondelete="CASCADE"))
    granted_at: Mapped[datetime] = _now()


class LibraryItem(Base):
    __tablename__ = "library_items"
    __table_args__ = (Index("ix_library_owner_created", "owner_id", "created_at"),)
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    owner_id: Mapped[str] = _owner()
    video_id: Mapped[str] = mapped_column(String(40), ForeignKey("videos.id"), nullable=False)
    subtitle_version_id: Mapped[str] = mapped_column(
        String(40), ForeignKey("subtitle_versions.id", ondelete="CASCADE"), nullable=False
    )
    share_grant_id: Mapped[str | None] = mapped_column(String(40), ForeignKey("share_grants.id", ondelete="CASCADE"))
    # 用户私有的元数据快照（受限视频的标题不进入全局 videos 表）
    title: Mapped[str] = mapped_column(Text, nullable=False, server_default="")
    author: Mapped[str] = mapped_column(Text, nullable=False, server_default="")
    cover_url: Mapped[str | None] = mapped_column(String(1024))
    duration_ms: Mapped[int | None] = mapped_column(BigInteger)
    # 用户修订的来源语言（F10.2 / ISS-065）：只影响这一份的显示，不改字幕本身
    source_language_override: Mapped[str | None] = mapped_column(String(35))
    created_at: Mapped[datetime] = _now()


class WatchProgress(Base):
    __tablename__ = "watch_progress"
    __table_args__ = (UniqueConstraint("owner_id", "video_id"), Index("ix_watch_owner_updated", "owner_id", "updated_at"))
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    owner_id: Mapped[str] = _owner()
    video_id: Mapped[str] = mapped_column(String(40), ForeignKey("videos.id"), nullable=False)
    library_item_id: Mapped[str | None] = mapped_column(
        String(40), ForeignKey("library_items.id", ondelete="SET NULL")
    )
    position_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    updated_at: Mapped[datetime] = _now()


# ---------- 任务与事件 ----------

# 进行中状态只在 domain/jobs.py 规定（代码检查 A3）；索引条件由它生成，状态集合须与已有数据库索引一致（顺序可不同，test_contracts 核对）
ACTIVE_JOBS_WHERE = "status in (" + ",".join(f"'{s}'" for s in sorted(ACTIVE)) + ")"


class Job(Base):
    __tablename__ = "jobs"
    __table_args__ = (
        UniqueConstraint("owner_id", "idempotency_key"),
        Index("ix_jobs_owner_status", "owner_id", "status"),
        # 每个用户同时只有一个进行中任务（需求 8.3 默认值）；数据库层兜底，防并发绕过
        Index(
            "ux_jobs_one_active_per_owner",
            "owner_id",
            unique=True,
            postgresql_where=text(ACTIVE_JOBS_WHERE),
        ),
        Index("ix_jobs_queue", "status", "run_after"),
    )
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    owner_id: Mapped[str] = _owner()
    video_id: Mapped[str] = mapped_column(String(40), ForeignKey("videos.id"), nullable=False)
    version_id: Mapped[str] = mapped_column(String(40), ForeignKey("subtitle_versions.id", ondelete="CASCADE"))
    parent_job_id: Mapped[str | None] = mapped_column(String(40), ForeignKey("jobs.id", ondelete="SET NULL"))
    mode: Mapped[str] = mapped_column(String(24), nullable=False)  # generate | fill_gaps
    source_policy: Mapped[str] = mapped_column(String(32), nullable=False)
    status: Mapped[str] = mapped_column(String(32), nullable=False)
    config_snapshot: Mapped[dict] = mapped_column(JSONB, nullable=False)
    idempotency_key: Mapped[str] = mapped_column(String(100), nullable=False)
    request_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    playback: Mapped[dict] = mapped_column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    lease_owner: Mapped[str | None] = mapped_column(String(100))
    lease_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    run_after: Mapped[datetime] = _now()
    attempts: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")
    error_streak: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")  # 安排时连续出了几次意外错误，有一次正常就清零（C1 Q3）
    error_retry_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))  # 出错后最早什么时候再试：上传声音等把 run_after 改回“现在”也不提前（C1 审查中 1）
    error_code: Mapped[str | None] = mapped_column(String(64))
    error_purpose: Mapped[str | None] = mapped_column(String(16))  # asr | translation：error_code 对应哪种服务（ISS-051）
    last_event_seq: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default="0")
    created_at: Mapped[datetime] = _now()
    updated_at: Mapped[datetime] = _now()
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # 录音路径的采集状态（F07.3）：ended 采集已结束、reason、seen 最近一次收到声音或心跳、gap_ms 插件断网超过 30 秒丢弃的声音
    capture: Mapped[dict] = mapped_column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    # 首条字幕等待（F18.1b，M25）：从建任务到第一句译文写入的毫秒数；没有译文出来为空
    first_cue_ms: Mapped[int | None] = mapped_column(BigInteger)


class JobChunk(Base):
    __tablename__ = "job_chunks"
    __table_args__ = (UniqueConstraint("job_id", "epoch", "seq"),)
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    job_id: Mapped[str] = mapped_column(String(40), ForeignKey("jobs.id", ondelete="CASCADE"), nullable=False)
    epoch: Mapped[int] = mapped_column(Integer, nullable=False)
    seq: Mapped[int] = mapped_column(Integer, nullable=False)
    sample_start: Mapped[int] = mapped_column(BigInteger, nullable=False)
    sample_end: Mapped[int] = mapped_column(BigInteger, nullable=False)
    media_intervals: Mapped[list] = mapped_column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))
    checksum: Mapped[str] = mapped_column(String(64), nullable=False)
    # 声音来源（S2b）：a 播放器已下载的声音 / b 字幕缓冲预读 / c 边看边录；空视为 c（旧插件）。同一段（epoch）只有一种来源
    source: Mapped[str | None] = mapped_column(String(1))
    # ISS-181 S3：一行即插件切好的一段（帧范围 sample_start–sample_end）；format = opus / wav / silent（静音段没有声音文件），
    # audio_start = 送识别的声音从哪一帧开始（插件已去掉段首不说话的部分，留 0.1 秒；静音段为空）。为空的是旧方式的原始声音（不再处理）
    format: Mapped[str | None] = mapped_column(String(8))
    audio_start: Mapped[int | None] = mapped_column(BigInteger)
    # 插件切下这一段后这个段号手上已没有声音时，距最后一次收到声音的毫秒数；还有声音为空（ISS-181 S3 独立审查 H1）
    idle_ms: Mapped[int | None] = mapped_column(Integer)
    stage: Mapped[str] = mapped_column(String(16), nullable=False, server_default="received")
    attempts: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")
    created_at: Mapped[datetime] = _now()


class AsrSegment(Base):
    """录音路径的识别段（F07.3）：同一段（epoch）内按帧范围切出的一段声音。

    status：pending 待识别 / done 已识别 / silent 全静音（不送识别）/ covered 该视频时间已识别过（不重复花钱）/
    failed 识别失败或结果不合格（缺口）/ unknown 超时、结果未知（缺口，不自动重做）。
    """

    __tablename__ = "asr_segments"
    __table_args__ = (UniqueConstraint("job_id", "epoch", "start_frame"), CheckConstraint("end_frame > start_frame", name="ck_asr_segment_range"))
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    # 哪个任务切出的；复制别人共享的字幕时带过来的已处理时间（F11.3）不属于任何任务，为空，只属于这份字幕（version_id）
    job_id: Mapped[str | None] = mapped_column(String(40), ForeignKey("jobs.id", ondelete="CASCADE"), index=True)
    epoch: Mapped[int] = mapped_column(Integer, nullable=False)
    start_frame: Mapped[int] = mapped_column(BigInteger, nullable=False)
    end_frame: Mapped[int] = mapped_column(BigInteger, nullable=False)
    media_start_ms: Mapped[int | None] = mapped_column(BigInteger)
    media_end_ms: Mapped[int | None] = mapped_column(BigInteger)
    status: Mapped[str] = mapped_column(String(16), nullable=False, server_default="pending")
    attempts: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")
    # 属于哪一份字幕（S2a）：同一份字幕下所有任务已识别过的视频时间不再识别（补缺口任务不重做）
    version_id: Mapped[str | None] = mapped_column(String(40), ForeignKey("subtitle_versions.id", ondelete="CASCADE"), index=True)
    created_at: Mapped[datetime] = _now()


class WorkItem(Base):
    """流式字幕引擎的工作项（S2a）：一段识别或一批翻译。安排者（每个任务一个，不调用服务）生成，执行者并行领取。

    status：queued 排队 / leased 进行中 / done 完成 / failed 失败（缺口）/ unknown 结果未知（缺口，识别不重做）/
    dropped 不再需要（任务停止、内容已被替换）。priority 越小越先做（离当前播放位置越近越小）。
    """

    __tablename__ = "work_items"
    __table_args__ = (
        Index("ix_work_items_queue", "status", "priority", "id"),
        # 同一识别段最多一个未结束的工作项
        Index("ux_work_items_segment_active", "segment_id", unique=True, postgresql_where=text("segment_id is not null and status in ('queued','leased')")),
    )
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    job_id: Mapped[str] = mapped_column(String(40), ForeignKey("jobs.id", ondelete="CASCADE"), index=True)
    kind: Mapped[str] = mapped_column(String(16), nullable=False)  # asr | translate
    segment_id: Mapped[int | None] = mapped_column(BigInteger, ForeignKey("asr_segments.id", ondelete="CASCADE"))
    sentences: Mapped[list] = mapped_column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))  # 翻译：[[cue_id, ...], ...] 每句的行
    profile_id: Mapped[str | None] = mapped_column(String(40), ForeignKey("model_profiles.id", ondelete="SET NULL"))
    media_start_ms: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default="0")
    media_end_ms: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default="0")
    epoch: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")
    priority: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default="0")
    status: Mapped[str] = mapped_column(String(16), nullable=False, server_default="queued")
    lease_owner: Mapped[str | None] = mapped_column(String(100))
    lease_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    not_before: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    attempts: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")
    retries: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")  # 确定服务没处理的失败已自动重试的次数
    errors: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")  # 调用前准备时连续出了几次意外错误（C1 Q3）
    created_at: Mapped[datetime] = _now()
    # 最近一次放回队列的时刻（ISS-181 S4 修订 2：排队等待从“可以开始”算起；没有就用 not_before / 建立时间）
    queued_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class ProviderBudget(Base):
    """按服务配置控制同时数量与每分钟次数（S2a）：被限流时暂停并把同时数量减半，连续成功后逐步恢复。"""

    __tablename__ = "provider_budgets"
    profile_id: Mapped[str] = mapped_column(String(40), ForeignKey("model_profiles.id", ondelete="CASCADE"), primary_key=True)
    concurrency: Mapped[int] = mapped_column(Integer, nullable=False)  # 当前允许的同时数量（≤ 配置上限）
    ok_streak: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")
    paused_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # 每分钟次数：令牌桶（容量 = 上限的 1/4，补充速度 = 上限 − 容量 每分钟），保证任意 60 秒内不超过上限
    tokens: Mapped[float] = mapped_column(nullable=False, server_default="0")
    refilled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class ProviderFullness(Base):
    """模型配置“同时数量已满”的时段（ISS-181 S4 修订 12）：排队等待扣掉等用户自己模型的所有时段。
    单独一张表（不放在 provider_budgets：那一行是领取与保存都要锁的热点），只由处理程序的后台线程写（engine.apply_fullness），领取时不加锁地读。
    full_since：此刻已满的起点（没满为空）；full_log：最近 ops_full_log_s 秒内各段已满的 [起, 止]（数据库时间，秒）"""

    __tablename__ = "provider_fullness"
    profile_id: Mapped[str] = mapped_column(String(40), ForeignKey("model_profiles.id", ondelete="CASCADE"), primary_key=True)
    full_since: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    full_log: Mapped[list] = mapped_column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))


class GlossaryTerm(Base):
    """同一份字幕的术语表（S2a）：专有名词的译法以第一次出现的为准，之后各批按表翻译。"""

    __tablename__ = "glossary_terms"
    __table_args__ = (UniqueConstraint("version_id", "source_key"),)
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    version_id: Mapped[str] = mapped_column(String(40), ForeignKey("subtitle_versions.id", ondelete="CASCADE"), index=True)
    source: Mapped[str] = mapped_column(String(120), nullable=False)
    source_key: Mapped[str] = mapped_column(String(120), nullable=False)  # 比较用：小写、去首尾空白
    target: Mapped[str] = mapped_column(String(120), nullable=False)
    created_at: Mapped[datetime] = _now()


class ProcessedInterval(Base):
    __tablename__ = "processed_intervals"
    __table_args__ = (CheckConstraint("end_ms > start_ms", name="ck_interval_range"),)
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    job_id: Mapped[str] = mapped_column(String(40), ForeignKey("jobs.id", ondelete="CASCADE"), index=True)
    stage: Mapped[str] = mapped_column(String(16), nullable=False)  # captured | transcribed | translated
    start_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    end_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    result_type: Mapped[str] = mapped_column(String(16), nullable=False)  # speech | silence | gap


class JobEvent(Base):
    __tablename__ = "job_events"
    __table_args__ = (UniqueConstraint("job_id", "event_seq"), Index("ix_job_events_created", "created_at"))
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    job_id: Mapped[str] = mapped_column(String(40), ForeignKey("jobs.id", ondelete="CASCADE"), nullable=False)
    event_seq: Mapped[int] = mapped_column(BigInteger, nullable=False)
    type: Mapped[str] = mapped_column(String(40), nullable=False)
    schema_version: Mapped[int] = mapped_column(Integer, nullable=False, server_default="1")
    payload: Mapped[dict] = mapped_column(JSONB, nullable=False)
    created_at: Mapped[datetime] = _now()


class UsageRecord(Base):
    __tablename__ = "usage_records"
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    owner_id: Mapped[str] = _owner()
    job_id: Mapped[str | None] = mapped_column(String(40), ForeignKey("jobs.id", ondelete="SET NULL"))
    profile_id: Mapped[str | None] = mapped_column(String(40), ForeignKey("model_profiles.id", ondelete="SET NULL"))
    protocol: Mapped[str] = mapped_column(String(32), nullable=False)
    operation: Mapped[str] = mapped_column(String(32), nullable=False)  # capability_test | asr | translate
    # F10.9：调用时用的模型与服务地址的域名（参考花费按它们查价格）；早期记录能确定的已补齐，认不准的为空
    model: Mapped[str | None] = mapped_column(String(200))
    endpoint_host: Mapped[str | None] = mapped_column(String(255))
    tokens_in: Mapped[int | None] = mapped_column(Integer)
    tokens_out: Mapped[int | None] = mapped_column(Integer)
    audio_ms: Mapped[int | None] = mapped_column(BigInteger)
    attempt: Mapped[int] = mapped_column(Integer, nullable=False, server_default="1")
    outcome: Mapped[str] = mapped_column(String(16), nullable=False)  # ok | error | unknown
    # 失败原因（F18.1b，M29）：调用失败时的错误码（如 model.rate_limited），成功为空
    error_code: Mapped[str | None] = mapped_column(String(64))
    # 服务商的请求编号（PLAN-015-v1-A3 Q5）：回答头 x-request-id / request-id，有回答且带了才有；用于向服务商核对“可能收费”的调用
    request_id: Mapped[str | None] = mapped_column(String(128))
    cost_estimate_usd: Mapped[float | None] = mapped_column()
    created_at: Mapped[datetime] = _now()


class TemporaryAsset(Base):
    """临时文件登记（F09.2 起用于录音路径的临时声音）：属于谁、哪个任务、存放位置、最晚删除时间、删除时间。不含文件内容。"""

    __tablename__ = "temporary_assets"
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    owner_id: Mapped[str] = _owner()
    job_id: Mapped[str | None] = mapped_column(String(40), ForeignKey("jobs.id", ondelete="SET NULL"), index=True)
    storage_key: Mapped[str] = mapped_column(String(512), nullable=False)
    kind: Mapped[str] = mapped_column(String(32), nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class AuditLog(Base):
    """安全审计（需求 11.4）：只记账号、操作类型、对象 ID 与结果，保留 30 天。用户删除后保留匿名记录。"""

    __tablename__ = "audit_log"
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    user_id: Mapped[str | None] = mapped_column(String(40), index=True)
    action: Mapped[str] = mapped_column(String(48), nullable=False)
    object_id: Mapped[str | None] = mapped_column(String(64))
    result: Mapped[str] = mapped_column(String(16), nullable=False)
    created_at: Mapped[datetime] = _now()


class ServiceMode(Base):
    """各进程的运行方式（ISS-029）：处理程序启动时记下自己是否使用模拟模型服务，健康检查据此一并标明。"""

    __tablename__ = "service_modes"
    component: Mapped[str] = mapped_column(String(32), primary_key=True)  # worker
    simulated: Mapped[bool] = mapped_column(Boolean, nullable=False)
    updated_at: Mapped[datetime] = _now()


class WorkerHeartbeat(Base):
    """处理程序心跳（F09.2）：每个处理程序定时报到；超过判定时长没报到的，它手上的工作立即收回。正常停止时删除自己的一行。"""

    __tablename__ = "worker_heartbeats"
    worker_id: Mapped[str] = mapped_column(String(100), primary_key=True)  # 主机:进程号:随机串；执行槽的领取者编号以它加“:s序号”开头
    host: Mapped[str] = mapped_column(String(255), nullable=False)
    started_at: Mapped[datetime] = _now()
    seen_at: Mapped[datetime] = _now()


# ---------- 管理后台（F18.1，PLAN-010-v1-F18.1）：管理员与用户账户完全分开 ----------


class AdminUser(Base):
    """管理员账号。账号存小写（不分大小写，F18.1 Q4）；version 用于两人同时修改时核对。"""

    __tablename__ = "admin_users"
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    account: Mapped[str] = mapped_column(String(32), unique=True, nullable=False)
    display_name: Mapped[str] = mapped_column(String(64), nullable=False, server_default="")
    password_hash: Mapped[str] = mapped_column(String(255), nullable=False)
    must_change_password: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("true"))
    disabled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_login_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    version: Mapped[int] = mapped_column(Integer, nullable=False, server_default="1")
    created_at: Mapped[datetime] = _now()


class AdminRole(Base):
    """角色 = 一组可用菜单（菜单代号见 vco/domain/admin.py MENUS）。超级管理员角色拥有全部菜单，不能改、不能删。"""

    __tablename__ = "admin_roles"
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    name: Mapped[str] = mapped_column(String(64), unique=True, nullable=False)
    menus: Mapped[list] = mapped_column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))
    is_super: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("false"))
    version: Mapped[int] = mapped_column(Integer, nullable=False, server_default="1")
    created_at: Mapped[datetime] = _now()


Index("ux_admin_roles_one_super", AdminRole.is_super, unique=True, postgresql_where=AdminRole.is_super)


class AdminUserRole(Base):
    __tablename__ = "admin_user_roles"
    admin_id: Mapped[str] = mapped_column(String(40), ForeignKey("admin_users.id", ondelete="CASCADE"), primary_key=True)
    role_id: Mapped[str] = mapped_column(String(40), ForeignKey("admin_roles.id", ondelete="RESTRICT"), primary_key=True, index=True)


class AdminSession(Base):
    """后台登录：Cookie 里的不透明令牌只存摘要；最后一次后台请求超过 admin_idle_s、或登录超过 admin_session_max_s 即失效。"""

    __tablename__ = "admin_sessions"
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    admin_id: Mapped[str] = mapped_column(String(40), ForeignKey("admin_users.id", ondelete="CASCADE"), nullable=False, index=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, nullable=False)
    csrf_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    last_used_at: Mapped[datetime] = _now()
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    revoked_reason: Mapped[str | None] = mapped_column(String(32))
    created_at: Mapped[datetime] = _now()


class AdminLoginFailure(Base):
    """同一管理员账号（小写）从同一来源连续输错次数与锁定时间（按来源分开记，PLAN-015-v1-C2 Q1）；账号不存在也同样记录，不泄露有没有这个账号。"""

    __tablename__ = "admin_login_failures"
    account: Mapped[str] = mapped_column(String(64), primary_key=True)
    source: Mapped[str] = mapped_column(String(64), primary_key=True)  # 请求的来源（IP）
    count: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")
    locked_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[datetime] = _now()


class AdminAuditLog(Base):
    """管理员操作记录（D15）：只追加，没有修改与删除的接口；处理程序删除超过 admin_audit_retention_days 的。
    account 另存一份，管理员以后被停用仍看得懂；不记录任何密码。"""

    __tablename__ = "admin_audit_log"
    __table_args__ = (Index("ix_admin_audit_created", "created_at"),)
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    admin_id: Mapped[str | None] = mapped_column(String(40), index=True)
    account: Mapped[str] = mapped_column(String(64), nullable=False, server_default="")
    action: Mapped[str] = mapped_column(String(48), nullable=False, index=True)
    target_type: Mapped[str | None] = mapped_column(String(32))
    target_id: Mapped[str | None] = mapped_column(String(64))
    target_label: Mapped[str | None] = mapped_column(String(200))
    result: Mapped[str] = mapped_column(String(16), nullable=False)
    created_at: Mapped[datetime] = _now()


class ModelOption(Base):
    """用户设置页下拉里能选的模型（F18.4，D2）：后台维护；用户已保存的配置不引用这里（停用不影响已配置的人）。
    初始内容由迁移写入（与改动前设置页写死的清单相同）；规则见 vco/domain/models_catalog.py。version 用于两人同时修改时核对。"""

    __tablename__ = "model_options"
    __table_args__ = (
        Index("ux_model_options_name", "purpose", "protocol", text("lower(model)"), unique=True),
        Index("ux_model_options_default", "purpose", "protocol", unique=True, postgresql_where=text("is_default")),
    )
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    purpose: Mapped[str] = mapped_column(String(16), nullable=False)
    protocol: Mapped[str] = mapped_column(String(32), nullable=False)
    model: Mapped[str] = mapped_column(String(80), nullable=False)
    endpoint: Mapped[str | None] = mapped_column(String(1024))  # 空 = 用这个服务类型的官方地址
    tag: Mapped[str | None] = mapped_column(String(16))  # recommended / usable / 空
    hint_zh: Mapped[str | None] = mapped_column(Text)
    hint_en: Mapped[str | None] = mapped_column(Text)
    hint_ja: Mapped[str | None] = mapped_column(Text)  # 空时日语界面显示英文
    position: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")
    is_default: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("false"))
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("true"))
    version: Mapped[int] = mapped_column(Integer, nullable=False, server_default="1")
    created_at: Mapped[datetime] = _now()
    updated_at: Mapped[datetime] = _now()


# ---------- 参考价格表（F18.5，PLAN-010-v1-F18.5）：初始内容由迁移写入；算法见 vco/domain/pricing.py ----------


class PriceProvider(Base):
    """服务商：只认这些地址域名（同名模型走别的地址没有参考价格）；source_url 是官网价格页（取价时读它）。"""

    __tablename__ = "price_providers"
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    name: Mapped[str] = mapped_column(String(64), nullable=False, unique=True)
    hosts: Mapped[list] = mapped_column(JSONB, nullable=False)
    source_url: Mapped[str] = mapped_column(String(1024), nullable=False)
    position: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")


class Price(Base):
    """一个模型的价格（服务商 + 用途 + 模型名，不分大小写唯一）；各段价格在 PricePeriod。"""

    __tablename__ = "prices"
    __table_args__ = (Index("ux_prices_name", "provider_id", "purpose", text("lower(model)"), unique=True),)
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    provider_id: Mapped[str] = mapped_column(String(40), ForeignKey("price_providers.id", ondelete="RESTRICT"), nullable=False)
    purpose: Mapped[str] = mapped_column(String(16), nullable=False)  # translate | asr（与用量记录的 operation 一致）
    model: Mapped[str] = mapped_column(String(80), nullable=False)
    page_name: Mapped[str | None] = mapped_column(String(200))  # 官网价格页上的写法与模型名不同时填（取价用）
    note: Mapped[str | None] = mapped_column(String(200))
    position: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")
    created_at: Mapped[datetime] = _now()


class PricePeriod(Base):
    """一段价格：从 start（含，UTC 日期）起；最早一段 start 为空。翻译填 usd_in / usd_out（每百万 token），识别填 usd_minute 与 min_seconds。"""

    __tablename__ = "price_periods"
    __table_args__ = (Index("ux_price_periods_start", "price_id", text("coalesce(start, date '0001-01-01')"), unique=True),)
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    price_id: Mapped[str] = mapped_column(String(40), ForeignKey("prices.id", ondelete="CASCADE"), nullable=False, index=True)
    start: Mapped[date | None] = mapped_column(Date)
    usd_in: Mapped[float | None] = mapped_column()
    usd_out: Mapped[float | None] = mapped_column()
    usd_minute: Mapped[float | None] = mapped_column()
    min_seconds: Mapped[float] = mapped_column(nullable=False, server_default="0")
    source: Mapped[str] = mapped_column(String(16), nullable=False)  # official | manual
    updated_at: Mapped[datetime] = _now()


class PricingSettings(Base):
    """只有一行（id = 1）：汇率（1 美元 = 多少）、各界面语言的货币、自建不计费的服务类型；version 任何一处价格或汇率改了就加 1（两人同时改时核对）。"""

    __tablename__ = "pricing_settings"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    usd_to: Mapped[dict] = mapped_column(JSONB, nullable=False)
    rates_date: Mapped[date] = mapped_column(Date, nullable=False)
    rates_source: Mapped[str | None] = mapped_column(String(1024))
    currencies: Mapped[dict] = mapped_column(JSONB, nullable=False)
    self_hosted: Mapped[list] = mapped_column(JSONB, nullable=False)
    version: Mapped[int] = mapped_column(Integer, nullable=False, server_default="1")
    updated_at: Mapped[datetime] = _now()


class MailSettings(Base):
    """发信设置（F18.6，PLAN-010-v1-F18.6）：只有一行（id = 1）。configured 为否 = 沿用服务器配置文件（迁移时建成这样，上线当天行为不变）。
    密码只存加密内容（沿用模型密钥的加密方式）和掩码；上次测试不改版本号。"""

    __tablename__ = "mail_settings"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    configured: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("false"))
    mode: Mapped[str] = mapped_column(String(8), nullable=False, server_default="off")  # smtp | off
    host: Mapped[str] = mapped_column(String(255), nullable=False, server_default="")
    port: Mapped[int] = mapped_column(Integer, nullable=False, server_default="587")
    security: Mapped[str] = mapped_column(String(10), nullable=False, server_default="starttls")  # starttls | ssl | none
    username: Mapped[str] = mapped_column(String(255), nullable=False, server_default="")
    password_ct: Mapped[bytes | None] = mapped_column(LargeBinary)
    password_nonce: Mapped[bytes | None] = mapped_column(LargeBinary)
    password_key_version: Mapped[int | None] = mapped_column(Integer)
    password_mask: Mapped[str | None] = mapped_column(String(16))
    from_addr: Mapped[str] = mapped_column(String(320), nullable=False, server_default="")
    register_notice: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("true"))
    # 告警邮件收件人（ISS-181 S4 修订 3，PROTO-002-v8）：运行状态报警开始 / 恢复时发给这些地址；空 = 不发
    alert_to: Mapped[list] = mapped_column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))
    last_test_ok: Mapped[bool | None] = mapped_column(Boolean)
    last_test_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    version: Mapped[int] = mapped_column(Integer, nullable=False, server_default="1")
    updated_at: Mapped[datetime] = _now()
    updated_by: Mapped[str | None] = mapped_column(String(64))


class ExtensionRelease(Base):
    """上传过的插件安装包（F18.7，PLAN-010-v1-F18.7）：一个包一行，只记信息；文件在 settings.release_dir（Q1）。
    status pending 已上传待发布（file_name 在 pending/ 下）/ published 已发布（vco-extension-{版本}.zip）；发布过的版本号不重复。"""

    __tablename__ = "extension_releases"
    __table_args__ = (
        CheckConstraint("status in ('pending', 'published')", name="ck_extension_releases_status"),
        Index("ux_extension_releases_published_version", "version", unique=True, postgresql_where=text("status = 'published'")),
    )
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    version: Mapped[str] = mapped_column(String(32), nullable=False)
    status: Mapped[str] = mapped_column(String(10), nullable=False)
    file_name: Mapped[str] = mapped_column(String(255), nullable=False)  # release_dir 里的相对路径
    size_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False)
    sha256: Mapped[str] = mapped_column(String(64), nullable=False)
    server_origin: Mapped[str | None] = mapped_column(String(255))  # 包里清单连接的网站
    notes: Mapped[dict] = mapped_column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))  # 更新说明 zh / en / ja（ja 可没有）
    uploaded_by: Mapped[str | None] = mapped_column(String(64))
    uploaded_at: Mapped[datetime] = _now()
    published_by: Mapped[str | None] = mapped_column(String(64))
    published_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class ReleaseState(Base):
    """当前版本（F18.7）：只有一行（id = 1）。网站安装页与插件读的就是 current_id 那一版；
    store_listed / store_url 从改动前的版本文件原样导入，后台不显示、不能改（Q6）。版本号防两人同时发布 / 退回。"""

    __tablename__ = "release_state"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    current_id: Mapped[str | None] = mapped_column(ForeignKey("extension_releases.id", ondelete="RESTRICT"))
    store_listed: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("false"))
    store_url: Mapped[str | None] = mapped_column(String(500))
    version: Mapped[int] = mapped_column(Integer, nullable=False, server_default="1")
    updated_at: Mapped[datetime] = _now()
    updated_by: Mapped[str | None] = mapped_column(String(64))


# ---------- 看板数据记录（F18.1b，PLAN-010-v1-F18.1b）：都不存网络地址；国家只存两位代码，查不到为空 ----------


class ExtensionDownload(Base):
    """安装页“下载插件”被点一次记一行（M1）。不需要登录，不含个人信息。"""

    __tablename__ = "extension_downloads"
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    version: Mapped[str | None] = mapped_column(String(32))
    country: Mapped[str | None] = mapped_column(String(2))
    ref_domain: Mapped[str | None] = mapped_column(String(255))
    utm: Mapped[dict] = mapped_column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    created_at: Mapped[datetime] = _now()


class ExtensionInstall(Base):
    """插件报告的安装（M2、M5）：随机安装编号只记第一次；kind install 新安装 / update 更新时才第一次报（老插件）。
    登录后关联第一个账户；账户删除时只去掉关联。"""

    __tablename__ = "extension_installs"
    install_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    kind: Mapped[str] = mapped_column(String(8), nullable=False)
    version: Mapped[str | None] = mapped_column(String(32))
    browser_language: Mapped[str | None] = mapped_column(String(35))
    country: Mapped[str | None] = mapped_column(String(2))
    user_id: Mapped[str | None] = mapped_column(String(40), ForeignKey("users.id", ondelete="SET NULL"), index=True)
    linked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = _now()


class DailyUsage(Base):
    """每个用户每天一行（M10、M18）：开始生成次数、加载已有字幕次数（自己的 / 别人共享的 / 平台公共的）、当天第一次出现时的国家。
    删除账户时只去掉关联、记录匿名保留（F18.1b Q4 用户改选 B）。"""

    __tablename__ = "daily_usage"
    __table_args__ = (UniqueConstraint("user_id", "day"),)
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    user_id: Mapped[str | None] = mapped_column(String(40), ForeignKey("users.id", ondelete="SET NULL"))
    day: Mapped[date] = mapped_column(Date, nullable=False)
    generations: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")
    loads_own: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")
    loads_shared: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")
    loads_public: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")
    country: Mapped[str | None] = mapped_column(String(2))


Index("ix_daily_usage_day", DailyUsage.day)


class DailyWatch(Base):
    """看双语字幕的时长（M7、M11、M19）：每个用户每天每个视频合计秒数，不记看了哪一段。删除账户时只去掉关联、匿名保留（Q4 改选 B）。"""

    __tablename__ = "daily_watch"
    __table_args__ = (UniqueConstraint("user_id", "day", "video_id"),)
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    user_id: Mapped[str | None] = mapped_column(String(40), ForeignKey("users.id", ondelete="SET NULL"))
    day: Mapped[date] = mapped_column(Date, nullable=False)
    video_id: Mapped[str] = mapped_column(String(40), ForeignKey("videos.id", ondelete="CASCADE"), nullable=False)
    seconds: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")


Index("ix_daily_watch_day", DailyWatch.day)


class DailyLoad(Base):
    """加载已有字幕（M18、M26）：每人每天每份字幕只记一行（刷新、重连、重新打开不重复算）；kind own / shared / public。
    字幕以后被删除也保留这条使用记录（字幕编号不设外键）；删除账户时只去掉关联（Q4 改选 B）。"""

    __tablename__ = "daily_loads"
    __table_args__ = (UniqueConstraint("user_id", "day", "version_id"),)
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    user_id: Mapped[str | None] = mapped_column(String(40), ForeignKey("users.id", ondelete="SET NULL"))
    day: Mapped[date] = mapped_column(Date, nullable=False)
    version_id: Mapped[str] = mapped_column(String(40), nullable=False, index=True)
    kind: Mapped[str] = mapped_column(String(8), nullable=False)


Index("ix_daily_loads_day", DailyLoad.day)


class WatchReport(Base):
    """插件看字幕时长汇总的编号：同一份重试不重复计算；seconds 是这一份实际记下的秒数。保存 watch_report_retention_days 天。"""

    __tablename__ = "watch_reports"
    __table_args__ = (Index("ix_watch_reports_user_received", "user_id", "received_at"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    user_id: Mapped[str] = mapped_column(String(40), ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    seconds: Mapped[int] = mapped_column(Integer, nullable=False)
    received_at: Mapped[datetime] = _now()


# ---------- 数据看板（F18.8，PLAN-010-v1-F18.8） ----------


class DashboardSettings(Base):
    """只有一行：看板“记录开始日”（Q1）。迁移时取 F18.1b 新记录里最早的一天，没有时取迁移当天；以后不变。
    built_asof / built_version：每天定时计算（第十二节）最近一次算到哪天、用的算法版本；build_lease_until：正在算的处理程序占用到何时。"""

    __tablename__ = "dashboard_settings"
    __table_args__ = (CheckConstraint("id = 1", name="ck_dashboard_settings_one_row"),)
    id: Mapped[int] = mapped_column(SmallInteger, primary_key=True)
    record_start: Mapped[date] = mapped_column(Date, nullable=False)
    built_asof: Mapped[date | None] = mapped_column(Date)
    built_version: Mapped[str | None] = mapped_column(String(64))
    build_lease_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class DashboardCache(Base):
    """算好的看板 / 详情页结果（第十二节）。pkey = 条件；key = 条件 + 算法版本 + 数据截至日期。
    scheduled = 每天定时算的那几页，保留最近一次；其余只当天有效。由处理程序清理。"""

    __tablename__ = "dashboard_cache"
    __table_args__ = (Index("ix_dashboard_cache_pkey", "pkey", "version", "asof"),)
    key: Mapped[str] = mapped_column(String(64), primary_key=True)
    pkey: Mapped[str] = mapped_column(String(64), nullable=False)
    version: Mapped[str] = mapped_column(String(64), nullable=False)
    asof: Mapped[date] = mapped_column(Date, nullable=False)
    scheduled: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("false"))
    payload: Mapped[dict] = mapped_column(JSONB, nullable=False)
    created_at: Mapped[datetime] = _now()


# ---------- 运行状态与告警（ISS-181 S4，PLAN-025-v4-S4） ----------


class OpsMinute(Base):
    """每个后端进程每分钟一行的运行记录（D1）：proc = 进程（后端服务“api:主机:进程号”/ 处理程序编号）。
    用时类的 bins 是分档计数（vco/domain/ops.py）；保留 ops_retention_days 天，由处理程序的维护清理删除。"""

    __tablename__ = "ops_minutes"
    __table_args__ = (Index("ix_ops_minutes_metric", "metric", "minute"),)
    minute: Mapped[datetime] = mapped_column(DateTime(timezone=True), primary_key=True)
    metric: Mapped[str] = mapped_column(String(16), primary_key=True)
    key: Mapped[str] = mapped_column(String(200), primary_key=True)
    proc: Mapped[str] = mapped_column(String(120), primary_key=True)
    n: Mapped[int] = mapped_column(BigInteger, nullable=False)
    total: Mapped[float] = mapped_column(nullable=False)
    max: Mapped[float | None] = mapped_column()
    last: Mapped[float | None] = mapped_column()
    cap: Mapped[int | None] = mapped_column(Integer)
    bins: Mapped[dict | None] = mapped_column(JSONB)


class OpsAlert(Base):
    """告警记录（D3）：同一项持续超阈值只算一条（未恢复的每项最多一条），恢复时写 ended_at。
    value / peak：此刻与最严重时的数（{v, th} 或处理程序、进程说明）；mail：报警邮件 {start: {status, n, reason, at}, end: {...}}。"""

    __tablename__ = "ops_alerts"
    __table_args__ = (
        Index("ux_ops_alerts_open", "key", unique=True, postgresql_where=text("ended_at is null")),
        Index("ix_ops_alerts_started", "started_at"),
    )
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    key: Mapped[str] = mapped_column(String(16), nullable=False)
    level: Mapped[str] = mapped_column(String(8), nullable=False)  # 此刻：warn | alarm
    peak_level: Mapped[str] = mapped_column(String(8), nullable=False)
    started_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    seen_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)  # 最近一次判断仍超阈值
    ended_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    value: Mapped[dict] = mapped_column(JSONB, nullable=False)
    peak: Mapped[dict] = mapped_column(JSONB, nullable=False)
    mail: Mapped[dict] = mapped_column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))


class OpsState(Base):
    """只有一行：最近一次告警判断是哪一分钟（几个处理程序同一分钟只有一个判断，D3）。"""

    __tablename__ = "ops_state"
    __table_args__ = (CheckConstraint("id = 1", name="ck_ops_state_one_row"),)
    id: Mapped[int] = mapped_column(SmallInteger, primary_key=True)
    judged_minute: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    rolled_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))  # 每 15 分钟汇总到哪一刻（不含，S4 修订 8）


class OpsRollup(Base):
    """运行记录每 ops_rollup_min 分钟的汇总（S4 修订 8，同 recording rules）：24 小时 / 7 天的趋势图只读这张表。
    queue / api / push：各进程分档相加（接口只算合计）与最大值；inflight：每分钟各处理程序最多之和的最大值、上限之和的最大值；audio：字节数合计。"""

    __tablename__ = "ops_rollups"
    bucket: Mapped[datetime] = mapped_column(DateTime(timezone=True), primary_key=True)
    metric: Mapped[str] = mapped_column(String(16), primary_key=True)
    n: Mapped[int] = mapped_column(BigInteger, nullable=False)
    total: Mapped[float] = mapped_column(nullable=False)
    max: Mapped[float | None] = mapped_column()
    cap: Mapped[int | None] = mapped_column(Integer)
    bins: Mapped[dict | None] = mapped_column(JSONB)
