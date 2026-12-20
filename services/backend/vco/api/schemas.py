"""响应契约（OpenAPI 生成前端类型）。字段与 app 层返回的字典一一对应，FastAPI 会按此校验与过滤输出。"""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, model_serializer

from vco.app.account import Preferences


class ErrorBody(BaseModel):
    code: str
    message: str
    retryable: bool
    request_id: str
    details: dict


class Identity(BaseModel):
    id: str
    provider: Literal["email", "google"]
    email: str | None


class TermsState(BaseModel):
    accepted_version: str | None
    current_version: str


class Me(BaseModel):
    id: str
    email: str | None
    created_at: str
    identities: list[Identity]
    preferences: Preferences
    terms: TermsState
    must_change_password: bool = False


class AuthRules(BaseModel):
    email_max_len: int
    password_min_len: int
    password_max_len: int
    password_pattern: str  # 正则；网站与后端同一条
    mail_available: bool  # 有可用的发信（F04.9 / F04.10；F18.6 起按后台设置或服务器配置文件，mailer.effective）
    reset_link_minutes: int  # 找回密码链接有效几分钟（F04.10，Settings.password_reset_ttl_s）
    reset_resend_wait_s: int  # 找回页“重新发送”倒计时秒数（F04.10，Settings.reset_email_interval_s）


class ResetSent(BaseModel):
    sent: Literal[True]  # 找回密码（F04.10）：总是 true，不泄露邮箱是否注册


class ResetCheckOut(BaseModel):
    email: str  # 这条找回链接对应的账户邮箱


class CaptchaOut(BaseModel):
    captcha_id: str
    image: str  # data:image/png;base64,…


class RegisterOut(BaseModel):
    user: Me
    notice_sent: bool  # 是否已发出注册成功通知信（没有可用发信或开关关闭时为 false）


class LegalOut(BaseModel):
    version: str
    effective_date: str


class UserEnvelope(BaseModel):
    user: Me


class ExtensionTokens(BaseModel):
    access_token: str
    access_expires_at: int
    refresh_token: str
    user_id: str


class ExtensionCode(BaseModel):
    code: str
    expires_in_s: int


class RedirectUrl(BaseModel):
    redirect_url: str


class Ok(BaseModel):
    ok: bool = True


class WatchReportOut(BaseModel):
    recorded_s: int  # 这一份实际记下的秒数（重复的为 0；超过上限的部分不记）


class Health(BaseModel):
    status: Literal["ok"]
    simulated: bool  # API 或处理程序任一使用模拟模型服务（ISS-029）
    worker: Literal["ok", "bad", "none"]  # 处理程序：正常 / 有处理程序没报到 / 一个都没有（ISS-181 S4 D5，与看板 M30 同一判断）


class ModelProfileOut(BaseModel):
    id: str
    purpose: Literal["translation", "asr"]
    protocol: Literal["openai_compatible", "gemini", "anthropic", "whisperx"]
    endpoint: str
    model: str
    has_key: bool
    key_mask: str | None
    capabilities: dict[str, Literal["supported", "unsupported", "unknown"]]
    usable: bool
    test_status: Literal["untested", "passed", "failed"]
    test_error_code: str | None
    tested_at: str | None
    retry_after_s: int | None = None


class ModelProfileList(BaseModel):
    items: list[ModelProfileOut]


class LanguageItem(BaseModel):
    tag: str
    rtl: bool


class LanguageList(BaseModel):
    items: list[LanguageItem]
    allow_custom: bool


class DomainList(BaseModel):
    items: list[str]
    custom: dict


class ModelHint(BaseModel):
    zh: str | None
    en: str | None
    ja: str | None  # 空时日语界面用英文


class ModelChoice(BaseModel):
    purpose: Literal["translation", "asr"]
    protocol: str
    model: str
    endpoint: str | None  # 空 = 用这个服务类型的官方地址
    tag: Literal["recommended", "usable"] | None
    hint: ModelHint
    is_default: bool


class ModelChoiceList(BaseModel):
    """用户设置页下拉（F18.4）：只含后台设为“显示”的，按后台排好的顺序。"""

    items: list[ModelChoice]
    protocols: dict[str, list[str]]
    endpoints: dict[str, str]


class SelfHostedAsrSpec(BaseModel):
    """说明页“自建语音识别服务的格式”里的数字（ISS-126）：都是代码里实际用的值。"""

    sample_rate: int  # 送去识别的 WAV 采样率（单声道、16 位）
    in_flight: int  # 同一份配置同一时间送几段
    time_slack_s: float  # start 可以超出这段声音长度多少秒
    no_speech_prob: float  # no_speech_prob 大于它且 avg_logprob 小于下一个值：当作没人说话
    avg_logprob: float
    language_max: int  # language 最长几个字
    max_attempts: int  # 5xx 与连不上最多试几次
    timeout_s: float  # 多少秒没回答算超时
    test_timeout_s: float  # 测试连接最多等几秒
    ports: list[int]  # 服务地址允许的端口
    probe_s: float  # 测试连接送的固定声音大约几秒


class ExtensionLatest(BaseModel):
    version: str
    date: str
    size_bytes: int | None
    download_url: str | None
    sha256: str | None
    notes: dict[str, str]
    store_listed: bool
    store_url: str | None
    # 本机最新构建的开发版插件编号（F16.5）；正式环境、未构建或读不出时为空
    dev_build: str | None = None


class VideoOut(BaseModel):
    id: str
    platform: Literal["youtube", "x"]
    platform_video_id: str
    media_variant: str
    canonical_url: str
    duration_ms: int | None


class ProbeOut(BaseModel):
    status: Literal["not_probed", "probed"]
    human_caption: Literal["available", "unavailable", "unknown"]
    # 有人工字幕的语言（BCP 47），按平台给出的顺序
    human_caption_languages: list[str]
    video_audio: Literal["available", "unavailable", "unknown"]
    # X 平台自动字幕的语言（只在 X 上给出；ISS-085）
    platform_auto_languages: list[str]
    # 将采用的字幕来源：human_caption（人工字幕翻译）/ platform_auto（X 平台自动字幕翻译，ISS-085）/ audio（录视频声音：预跑或边看边出）；不可用时为 null
    source_path: Literal["human_caption", "platform_auto", "audio"] | None
    unavailable_reason: Literal["live", "restricted", "too_long"] | None
    max_duration_ms: int


class ResolveOut(BaseModel):
    video: VideoOut
    probe: ProbeOut


class JobVideo(BaseModel):
    id: str
    platform: str
    canonical_url: str
    duration_ms: int | None


class JobProgress(BaseModel):
    done: int
    total: int
    failed: int
    refused: int = 0  # 其中被模型拒绝翻译的句数（ISS-094）
    # 录音路径（F07.3）：已收到的声音长度（毫秒）；人工字幕路径不出现此项
    received_ms: int | None = None
    # 录音路径（S2a）：字幕已准备到的视频时间（毫秒）；当前位置还没准备好时为 null；人工字幕路径不出现此项
    prepared_until_ms: int | None = None
    # 录音路径（S2b）：prepared_until_ms 是从哪个播放位置算起的（[from, until] 整段已准备好）；没准备好时为 null
    prepared_from_ms: int | None = None

    @model_serializer(mode="wrap")
    def _drop_empty(self, handler):
        data = handler(self)
        if data.get("received_ms") is None:
            data.pop("received_ms", None)
            data.pop("prepared_until_ms", None)
            data.pop("prepared_from_ms", None)
        return data


class AudioSegmentOut(BaseModel):
    accepted: bool
    duplicate: bool
    status: str
    # 之后的段用什么格式（ISS-181 S3 D7）：识别服务回答不收 Opus 后改为 wav
    format: Literal["opus", "wav"]


class JobAudio(BaseModel):
    """没字幕视频的切段设置（ISS-181 S3 D3）：数字只在后端设置里定义，插件按它切段、编码"""

    format: Literal["opus", "wav"]
    bitrate: int
    vad_on: float
    vad_off: float
    min_gap_s: float
    min_speech_s: float
    min_seg_s: float
    target_seg_s: float
    max_seg_s: float
    lead_keep_s: float
    idle_flush_s: float
    ahead_flush_s: float
    ahead_stall_s: float
    ahead_stall_window_s: float
    ahead_quiet_flush_s: float  # 提前拿到的声音离位置近 / 等字幕时，这么久没有新声音才切不满一段的尾巴（修订 4）


class JobOut(BaseModel):
    id: str
    status: Literal["created", "probing", "awaiting_capture", "running", "waiting_input", "blocked_configuration", "completed", "partial", "failed", "cancelled"]
    mode: Literal["generate", "fill_gaps"]
    error_code: str | None
    error_purpose: Literal["asr", "translation"] | None = None
    version_id: str
    parent_job_id: str | None
    video: JobVideo | None
    title: str
    source_language: str | None
    target_language: str | None
    domain: dict | None
    source_path: str | None
    audio: JobAudio | None = None
    progress: JobProgress | None = None
    rate_limited: bool = False
    initiated_by: Literal["extension"]
    last_event_seq: int
    created_at: str
    updated_at: str
    finished_at: str | None


class JobCreateOut(BaseModel):
    job: JobOut | None
    cache_hit: bool
    version_id: str | None = None


class JobList(BaseModel):
    items: list[JobOut]
    next_cursor: str | None


class CueOut(BaseModel):
    cue_id: str
    revision: int
    epoch: int
    start_ms: int
    end_ms: int
    source_text: str
    target_text: str
    finalized: bool
    sentence_id: str | None = None  # 所属句子（该句第一行的 cue_id），F08.1-v2


class SnapshotOut(BaseModel):
    job: JobOut
    simulated: bool = False  # 字幕由模拟模型生成（浮窗显示“模拟”）
    last_event_seq: int
    cues: list[CueOut]
    failed_ranges: list[list[int]]  # 这个任务记为没翻译成功的句子时间段 [开始毫秒, 结束毫秒]（视频自带字幕路径，ISS-179）；录音路径为空


class PlaybackOut(BaseModel):
    accepted: bool
    playback: dict


class LastWatchedVideo(BaseModel):
    id: str
    platform: str
    platform_video_id: str
    canonical_url: str


class LastWatchedItem(BaseModel):
    id: str
    title: str
    subtitle_version_id: str


class LastWatched(BaseModel):
    video: LastWatchedVideo
    position_ms: int
    updated_at: str
    library_item: LastWatchedItem | None


class LastWatchedOut(BaseModel):
    last_watched: LastWatched | None


class SourceTrackOut(BaseModel):
    accepted: bool
    job: JobOut


# ---------------- 已保存字幕（F09.1） ----------------


class SavedDomain(BaseModel):
    id: str
    custom_text: str | None


class SavedVersion(BaseModel):
    id: str
    video_id: str
    status: Literal["in_progress", "complete", "partial"]
    source_language: str
    target_language: str
    domain: SavedDomain
    created_at: str
    total_cues: int  # 按字幕行计
    untranslated_cues: int
    refused_cues: int = 0  # 其中被模型拒绝翻译的句数（ISS-094）
    stopped: bool  # 翻译中途停止过
    simulated: bool  # 由模拟模型生成（浮窗显示“模拟”）
    library_item_id: str | None
    source_kind: Literal["human_caption", "platform_auto", "audio"] | None = None  # 来源（F09.3，面板判断能否接着做）
    # F11.2：mine 自己的 / shared 别人共享的（含平台公共字幕）；覆盖情况（与资料库同一个计算）；还没处理的时间段（结尾 null = 总长不知道）；最近更新
    origin: Literal["mine", "shared"] = "mine"
    coverage: LibraryCoverage
    missing: list[tuple[int, int | None]]
    updated_at: str


class OtherVersion(BaseModel):
    """ISS-258：这个视频你自己其他设置的一份字幕（面板列表里的一行，一种设置一行）"""
    id: str
    target_language: str
    domain: SavedDomain
    source_language: str
    detected_source_language: str | None = None  # 原文记为 und 时识别出的语言（同资料库）
    switch_source: str  # 改用这一行时面板用的源语言：auto 或具体语言
    status: Literal["in_progress", "complete", "partial"]
    created_at: str


class MatchOut(BaseModel):
    match: SavedVersion | None
    # F11.2：别人共享的那一份（自己没有、或自己的是部分且共享的更完整时才有）
    shared: SavedVersion | None = None
    # 同条件的任务正在进行：面板显示任务进度，不显示“加载”
    active_job: JobOut | None
    # ISS-258：这个视频你自己其他设置的字幕，已排好序，最多 20 行；others_total 是一共几种（行）
    others: list[OtherVersion] = []
    others_total: int = 0


class SavedVideo(BaseModel):
    id: str
    platform: Literal["youtube", "x"]
    platform_video_id: str
    canonical_url: str


class SavedSourceCue(BaseModel):
    start_ms: int
    end_ms: int
    text: str


class ReuseOut(BaseModel):
    """加载别人共享的字幕（F11.2）：我资料库里“来自共享”那一项与这份字幕的说明"""

    library_item_id: str
    version: SavedVersion


class VersionCuesOut(BaseModel):
    version: SavedVersion
    video: SavedVideo
    cues: list[CueOut]
    source: list[SavedSourceCue]


# ---------------- 资料库（F10.1） ----------------


class LibraryCue(BaseModel):
    start_ms: int
    source_text: str
    target_text: str


class LibraryHit(LibraryCue):
    cue_id: str


class LibraryCoverage(BaseModel):
    complete: bool
    # 卡片文字：complete 完整 / percent 已有 62% / processed_only 已有 02:10（总长不知道）/ untranslated N 句翻译没成功 / stopped N 句还没翻译（中途停止过）/ translating 正在翻译 · 已翻译 m / n 句（人工字幕任务进行中）
    label: Literal["complete", "percent", "processed_only", "untranslated", "stopped", "translating"]
    processed_ms: int
    total_ms: int | None
    percent: int | None
    untranslated_cues: int
    total_cues: int  # 原文句子总数（人工字幕；录音字幕为 0）
    blocks: list[list[int]]  # 覆盖条深色段 [开始, 结束]（毫秒）
    gaps: list[list[int]]  # 还没有字幕的时间段（≥5 秒）


class LibraryJob(BaseModel):
    """这份字幕进行中 / 需要处理的任务（F10.7）"""

    id: str
    status: Literal["running", "blocked"]  # blocked：需要处理（额度用完、密钥失效等）
    error_code: str | None
    error_purpose: Literal["asr", "translation"] | None
    source_path: Literal["human_caption", "platform_auto", "audio"] | None


class LibraryEntry(BaseModel):
    id: str
    subtitle_version_id: str
    video: SavedVideo
    title: str
    author: str
    cover_url: str | None
    duration_ms: int | None
    source_language: str
    detected_source_language: str | None  # source_language 为 und（自动识别）时语音识别认出的语言；认不出为空
    source_language_override: str | None  # 用户修订的来源语言（F10.2 / ISS-065），只影响显示
    target_language: str
    domain: SavedDomain
    source_kind: Literal["human_caption", "platform_auto", "audio"] | None
    created_at: str
    origin: Literal["mine", "shared"]
    sharing_enabled: bool
    shared_at: str | None  # 开启共享的时间（F11.1）；未共享为空
    shared_updated_at: str | None  # 最近更新（F11.1-v2）：你这边为开启后内容变过时的时间；来自共享为这份内容最后变化的时间
    share_min_ms: int  # 部分字幕可共享门槛：已有至少这么长（F11.1-v2，说明文字用）
    share_min_percent: int  # 或至少视频时长的这个百分比
    # 不能共享的原因（F11.1）；为空即可以共享。not_owner 来自共享 / simulated 模拟生成 / no_content 没有译文 / below_threshold 不到门槛
    share_block: Literal["not_owner", "simulated", "no_content", "below_threshold"] | None
    first_cue: LibraryCue | None
    exportable: bool  # 有可导出的内容（F10.3：导出按钮可用）
    hit: LibraryHit | None
    coverage: LibraryCoverage
    job: LibraryJob | None  # F10.7
    continue_at_ms: int | None  # F10.7：能在原站接着生成时回原站跳到的位置（毫秒）；不能时为空


class LibraryCounts(BaseModel):
    all: int
    partial: int
    shared_by_me: int
    shared_with_me: int


class LibraryGroup(BaseModel):
    """资料库一张卡 = 一个视频（F10.6）"""

    video_id: str
    video: SavedVideo
    title: str  # 取最新一份的快照
    author: str
    cover_url: str | None
    duration_ms: int | None
    created_at: str  # 最新一份的保存时间
    versions: list[LibraryEntry]  # 各份：完整的在前、已有多的在前、最近的在前；条件相同只留最好的一份；筛选的目标语言排第一


class SharingOut(BaseModel):
    """开启 / 撤销共享（F11.1）：这一份的最新状态与各分类数量"""

    entry: LibraryEntry
    counts: LibraryCounts


class LibraryDeleteOut(BaseModel):
    counts: LibraryCounts  # 删除后的各分类数量（F10.5）


class LibraryOut(BaseModel):
    items: list[LibraryGroup]
    total: int  # 符合当前分类、筛选与搜索的视频数
    counts: LibraryCounts
    target_languages: list[str]
    next_cursor: str | None


# ---------------- 字幕详情（F10.2） ----------------


class UsagePrice(BaseModel):
    usd_in: float | None  # 翻译：输入每百万 token（美元）
    usd_out: float | None  # 翻译：输出每百万 token
    usd_minute: float | None  # 识别：每分钟
    min_seconds: float  # 识别：每次请求最少按几秒算


class UsageRow(BaseModel):
    purpose: Literal["translate", "asr"]
    model: str | None  # 早期记录认不准模型时为空（“没记下型号”）
    tokens_in: int
    tokens_out: int
    audio_ms: int
    self_hosted: bool  # 自建，不计费
    priced: bool  # 有参考价格
    usd: float | None
    price: UsagePrice | None


class CostMaybe(BaseModel):
    """可能收费（PLAN-015-v1-A3b）：请求已发给服务商、没拿到完整回答的调用，服务商可能已收费；不计入参考花费 / 估算费用"""

    calls: int
    usd: float | None  # 能算出的参考金额合计（美元）；一次都算不出为空
    no_usage: int  # 其中没记下用量、算不出金额的次数（翻译没拿到回答）
    no_price: int  # 其中没有参考价格、算不出金额的次数


class UsageMaybePrice(BaseModel):
    purpose: Literal["translate", "asr"]
    model: str | None
    price: UsagePrice


class UsageMaybe(CostMaybe):
    prices: list[UsageMaybePrice]  # 估算用到的价格（“怎么算的”列出）


class UsageCurrency(BaseModel):
    code: str
    decimals: int


class VersionUsage(BaseModel):
    """用了多少与参考花费（F10.9）：价格、汇率与各界面语言的货币都来自后台数据库价格表（F18.5），网站只负责显示。
    rows、usd_total 只算已确认收费（A3b 起；以前含结果不确定的调用）；可能收费在 maybe 单独给，确认未收费不给"""

    state: Literal["detail", "none", "empty", "shared"]
    runs: int  # 几次生成（含接着生成）
    rows: list[UsageRow]  # 只算已确认收费（A3b）
    usd_total: float | None  # 已确认收费里有价格的部分合计；都没有价格或只有可能收费时为空
    has_unpriced: bool
    maybe: UsageMaybe  # 可能收费，单独给、不计入合计；确认未收费不给
    prices_updated: str
    rates_date: str
    rates: dict[str, float]  # 1 美元 = 多少（各货币）
    currencies: dict[str, UsageCurrency]  # 界面语言 → 货币


class LibraryDetail(LibraryEntry):
    siblings: list[LibraryEntry]  # 同一视频的各份（顺序与去重同列表），详情语言页签用（F10.6）
    total_lines: int  # 时间线总行数（句子、翻译没成功、没人说话、还没字幕）
    cue_lines: int  # 其中有字幕的句子数
    usage: VersionUsage


class TimelineLine(BaseModel):
    # cue 有字幕 / failed 翻译没成功（灰色原文）/ silent 没人说话（≥30 秒）/ gap 还没有字幕（≥5 秒）
    kind: Literal["cue", "failed", "silent", "gap"]
    start_ms: int
    end_ms: int
    cue_id: str | None  # 按句显示（F10.8）起：这一句第一行的编号
    source_text: str  # 整句（几行拼起来）
    target_text: str  # 整句；你改过的是你写的原文
    cue_ids: list[str]  # 这一句包含的原始字幕行
    edited: bool  # 你改过 / 补写过
    machine_text: str | None  # 改过的句子：模型原来的整句；补写的为空


class SentenceEditOut(BaseModel):
    """保存 / 恢复一句的译文（F10.8）：这一句的新样子与这份字幕的覆盖情况（补写后完整度可能变）"""

    line: TimelineLine | None
    coverage: LibraryCoverage
    continue_at_ms: int | None


class TimelineOut(BaseModel):
    lines: list[TimelineLine]
    offset: int
    total: int
    cue_index: int | None  # 带 cue_id 时那一句在整条时间线里的位置；找不到为空


class ExportOut(BaseModel):
    """导出文件（F10.3）：网站预览开头几行，下载时原样存成文件（加 UTF-8 标记）"""

    format: Literal["srt", "txt"]
    file_name: str  # 标题.视频编号.目标语言[.partial].格式
    content: str
    complete: bool
    coverage: LibraryCoverage  # 取文件这一刻的覆盖情况
