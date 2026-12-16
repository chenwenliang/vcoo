"""运行配置。全部来自环境变量（前缀 VCO_），本机开发值见 services/backend/.env.example。
设置项的含义以本文件的注释为准，说明书只引用（docs/reference/modules.md 开头，PLAN-028-v2 修订 10）。"""

from __future__ import annotations

import base64
import os
from functools import lru_cache
from typing import Annotated, Literal

from pydantic import Field, field_validator, model_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict

StrList = Annotated[list[str], NoDecode]


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="VCO_", env_file=".env", extra="ignore")

    env: Literal["development", "test", "production"] = "development"
    database_url: str = "postgresql+psycopg://vco:vco-dev-only@127.0.0.1:5432/vco"
    # 推送监听（LISTEN）用的直连地址：经 PgBouncer 事务模式时监听不能走它（PLAN-025-v4-S2 D5）；空 = 同 database_url
    listen_database_url: str = ""
    # 每个进程（后端服务、处理程序各自）的数据库连接池（ISS-181 S2 D4）
    db_pool_size: int = Field(10, ge=1)
    db_max_overflow: int = Field(10, ge=0)
    db_pool_timeout_s: float = Field(30.0, gt=0)
    # 后端服务的数据库名额（ISS-184，S2 D1）：请求先拿名额再用数据库，拿到名额的一定拿得到连接和线程，不会互相等待。
    # 启动检查：连接池总数 ≥ 名额 × 2（一个请求最多同时占两个连接：删除带声音的任务提交时、限流计数 app/common.py rate_*、管理后台记最后操作时间 app/admin.py _touch 都会另开一条，依次进行），线程数 > 名额
    api_db_slots: int = Field(10, ge=1)
    api_db_wait_s: float = Field(10.0, gt=0)  # 等名额最长秒数，超过回答 service.unavailable（503，可重试）
    api_threads: int = Field(40, ge=2)  # 每个后端进程的线程数（同步接口、依赖、推送补读共用）
    api_timing_log: str = ""  # 只供压测（ISS-181 S2 修订 2）：设成一个目录时记每个请求的用时、等名额时间与事件循环延迟（vco/api/timing.py）；正式运行不设

    # 网站地址（Cookie、CORS、登录跳转）；插件来源 chrome-extension://<id>
    web_origin: str = "http://127.0.0.1:8710"
    api_origin: str = "http://127.0.0.1:8700"
    extension_ids: StrList = []

    # 密钥加密主密钥：格式 "版本:base64(32字节)"，逗号分隔；current_key_version 指定新数据使用的版本
    master_keys: str = ""
    current_key_version: int = 1
    # 签发插件访问令牌与验证码摘要
    token_secret: str = ""

    access_token_ttl_s: int = 15 * 60
    refresh_token_ttl_s: int = 30 * 24 * 3600
    web_session_ttl_s: int = 30 * 24 * 3600

    # 发信（F04.9）：dev_outbox 只写本机测试收件箱（开发 / 测试）；smtp 真实发信；off 不发信（正式环境没配 SMTP 时用）。
    # 后台“配置管理”保存过之后以后台为准（F18.6）；是否“有可用的发信”只看 vco/app/mailer.py effective(...).available
    email_mode: Literal["dev_outbox", "smtp", "off"] = "dev_outbox"
    smtp_host: str = ""
    smtp_port: int = 587
    smtp_user: str = ""
    smtp_password: str = ""
    smtp_from: str = ""

    register_notice_enabled: bool = True  # 注册成功通知信开关；后台“配置管理”保存过之后以后台为准（F18.6）
    smtp_timeout_s: float = 15  # 连接发信服务器、每一步最多等多久（F18.6）
    smtp_ca_file: str = ""  # 检查发信服务器证书用的证书文件；空 = 系统自带的（F18.6 Q1；测试用本机证书时指定）
    mail_test_per_admin_hour: int = 20  # 后台每个管理员每小时最多发多少封测试信（F18.6 Q5）

    # 注册与密码登录（F04.9，PLAN-009-v1 第四节）
    email_max_len: int = 100
    password_min_len: int = 6
    password_max_len: int = 20
    captcha_ttl_s: int = 5 * 60  # 校验码有效期；每张只能用一次
    captcha_per_ip_hour: int = 120  # 同一来源每小时最多取多少张校验码
    login_max_failures: int = 5  # 同一邮箱从同一来源连续输错这么多次就锁定这个来源（PLAN-015-v1-C2 Q2）
    login_lock_s: int = 15 * 60
    login_fail_per_ip_hour: int = 30  # 同一来源每小时最多失败次数
    register_per_ip_hour: int = 10

    # 找回密码（F04.10，PLAN-009-v1 第四节）：超出次数时也只回答“已发送”、不发信
    password_reset_ttl_s: int = 15 * 60  # 链接有效期；只能用一次
    reset_email_interval_s: int = 60  # 同一邮箱这么久内只发一封
    reset_email_per_hour: int = 3  # 同一邮箱每小时最多发几封
    reset_per_ip_hour: int = 10  # 同一来源每小时最多申请几次

    # 管理后台（F18.1，PLAN-010-v1-F18.1）：单独的网站地址；后台接口只接受来自这里的请求
    admin_origin: str = "http://127.0.0.1:8720"
    admin_initial_password: str = "admin"  # 一个管理员都没有时建 admin 用的初始密码；正式环境可在服务器配置里指定（PLAN-010-v1 Q3），首次登录必须改
    admin_password_min_len: int = 8
    admin_password_max_len: int = 64
    admin_generated_password_len: int = 12  # 新建管理员、重置密码时系统生成的密码长度
    admin_login_max_failures: int = 5  # 同一管理员账号从同一来源连续输错这么多次就锁定这个来源（PLAN-015-v1-C2 Q1）
    admin_login_lock_s: int = 15 * 60
    admin_login_fail_per_ip_hour: int = 30
    admin_idle_s: int = 30 * 60  # 这么久没有后台请求就自动退出（PLAN-010-v1 Q5）
    admin_session_max_s: int = 12 * 3600  # 后台登录从登录起最长多久，到点必须重新登录，一直在操作也一样（PLAN-015-v1-C2 Q3）
    admin_idle_warn_s: int = 60  # 自动退出前多久提示“继续使用”
    admin_audit_retention_days: int = 365  # 管理员操作记录保存多久（PLAN-010-v1 Q9）
    admin_recover_lock_timeout_s: float = Field(10.0, gt=0)  # 服务器上的超级管理员恢复命令（vco/cli/recover_admin.py）每次等别的操作放开锁最多多久，超过就停下、什么都不改（PLAN-041-v1 Q5）
    user_generated_password_len: int = 12  # 后台重置用户密码时系统生成的密码长度（F18.2；须在用户密码长度范围内）
    admin_content_cues_page: int = 200  # 后台查看一份字幕时每次读多少行（F18.3 Q11）
    admin_content_delete_max: int = 200  # 后台一次最多删除多少份字幕

    # 看板数据记录（F18.1b，PLAN-010-v1-F18.1b）：国家只存代码，不存网络地址
    geoip_db_path: str = "var/geoip/dbip-country-lite.mmdb"  # DB-IP 国家库（scripts/update-geoip.sh 下载）；文件不在时国家记“未知”
    stats_timezone: str = "Asia/Shanghai"  # 统计按哪里的时间分天（F18.1b Q3：北京时间）；看板也用它
    download_count_per_ip_hour: int = 20  # 同一来源每小时最多记几次下载（超过的照常下载、不记）
    install_report_per_ip_hour: int = 30  # 同一来源每小时最多报几次“已安装 / 更新”
    watch_report_max_s: int = 3600  # 一份看字幕时长汇总最多记多少秒（插件断网后补报时按这个分成几份）；另外每人每天合计不超过一天
    watch_report_retention_days: int = 7  # 汇总编号保存多久（防重复计算）；须与插件 WATCH_KEEP_MS 一致（apps/extension/src/watch-report.ts）
    watch_report_max_items: int = 50  # 一份汇总最多几项；须与插件 WATCH_ITEMS_MAX 一致
    # 数据看板（F18.8，PLAN-010-v1-F18.8）：只显示到昨天；数字来自已确认的 METRICS / 原型，放这里一处定义
    dashboard_ranges: tuple[int, ...] = (7, 30, 90)  # 看板时间范围（天）
    dashboard_detail_presets: tuple[int, ...] = (7, 30, 90, 180)  # 详情页时间范围预设（天，第十节）
    dashboard_max_span_days: int = 366  # 详情页自定日期最长（Q17）
    dashboard_small_n: int = 20  # 分母少于这么多人 / 次：样本少，仅供参考（Q10）
    dashboard_top_n: int = 20  # 按维度拆开最多列几项，其余合成“其他”（Q16）
    dashboard_prebuild_top_n: int = 20  # 每天定时多算首页常用画面时，地区 / 语言对 / 平台各取数据最多的前几个值（PLAN-015-v1-C6 Q10、审查低-4）；调小可缩短定时计算
    dashboard_aha_s: int = 180  # Aha：注册后 7 天内在同一个视频上累计看双语字幕的秒数（METRICS Q3）
    dashboard_north_s: int = 60  # 北极星：近 7 天看双语字幕累计秒数（METRICS M11）
    dashboard_m9_bins_h: tuple[float, ...] = (1, 24, 72)  # 首次翻译用时的区间分界（小时，Q21）
    dashboard_m25_bins_s: tuple[float, ...] = (3, 10, 30)  # 首条字幕等待的区间分界（秒，Q21）
    dashboard_build_at: str = Field("01:00", pattern=r"^([01]\d|2[0-3]):[0-5]\d$")  # 每天几点（统计时区）定时算看板（第十二节）
    dashboard_build_check_s: int = 60  # 处理程序多久看一次是否该算
    dashboard_build_lease_s: int = 1800  # 一台处理程序算的时候占用多久（中途中断时，过了这么久别的处理程序可以接着算）
    # 运行状态与告警（ISS-181 S4，PLAN-025-v4-S4 D1–D6）：阈值是（预警，报警），只在这里定义一处
    ops_retention_days: int = Field(7, ge=1)  # 运行记录与告警记录保存多久（Q2）
    ops_window_s: int = Field(300, ge=60)  # 告警与“此刻”看最近多久（整分钟）
    ops_min_samples: int = Field(20, ge=1)  # 样本少于这么多不判断
    ops_queue95_s: tuple[float, float] = (0.25, 0.5)  # 排队等待 95%（一级 Plan v3 Q2：p95 ≤ 0.5 秒）
    ops_queue99_s: tuple[float, float] = (1.0, 2.0)  # 排队等待 99%（p99 ≤ 2 秒）
    ops_push95_s: tuple[float, float] = (0.25, 0.5)  # 字幕推送延迟 95%
    ops_api95_s: tuple[float, float] = (0.15, 0.3)  # 接口回答用时 95%
    ops_inflight_warn_pct: int = Field(80, ge=1, le=100)  # 同时在途占上限达到这么多预警；满了（100%）报警
    ops_record_miss_min: int = Field(2, ge=1)  # 某进程连续这么多分钟没写进运行记录：预警
    ops_record_lookback_min: int = Field(10, ge=3)  # 往回看这么多分钟内写过记录的进程（更早停了的不再算）
    ops_judge_delay_s: float = Field(15.0, ge=0, lt=60)  # 每分钟开始后过这么久再判断（等各进程写完上一分钟）
    ops_sample_s: float = Field(5.0, gt=0)  # 处理程序多久取一次在途数；后端服务、处理程序也按它多久看一次该不该写记录、判断告警
    # 排队等待记录（S4 修订 13，ISS-193）：关掉后不记排队等待（领取与保存时不做任何额外读写），运行状态页这一项没有数据，其余监控照常。
    # 本机压测里开着时排队、接口、推送偏慢且测不稳，S5 在同型号服务器上开 / 关各测一次再定
    ops_queue_enabled: bool = True
    # 接口用时与推送用时记录（ISS-193，2026-11-12 用户选“再加一个开关”）：关掉后不装接口用时中间件、推送不记延迟，
    # 运行状态页这两项没有数据、这两项告警不判断（样本为 0），其余监控照常；S5 复测时与 ops_queue_enabled 分开开 / 关
    ops_timing_enabled: bool = True
    ops_queue_sample_n: int = Field(10, ge=1)  # 排队等待按编号固定抽 1/n 记（没字幕视频按模型配置、有字幕视频按任务）；1 = 全部
    ops_full_log_s: int = Field(300, ge=30)  # provider_fullness 记最近多久内“同时数量已满”的各段（排队等待扣掉这些时段；等得更久的，更早的部分不扣）
    ops_full_log_max: int = Field(100, ge=10)  # 最多记几段（超过丢最早的）
    ops_mail_gap_s: int = Field(1800, ge=0)  # 同一项报警多久内最多发一封开始的邮件（Q4）
    ops_mail_stuck_s: int = Field(600, ge=60)  # 报警邮件“正在发”超过这么久（发信的进程中途停了）：按没发出记（独立审查低 5）
    ops_alert_to_max: int = Field(10, ge=1)  # 告警邮件收件人最多几个（修订 3）
    ops_refresh_s: int = Field(15, ge=5)  # 运行状态页多久自动刷新一次
    ops_slow_top_n: int = Field(5, ge=1)  # 最慢的几个接口（Q6）
    ops_rollup_min: int = Field(15, ge=1)  # 趋势汇总每段几分钟（S4 修订 8）；须能整除 24 小时 / 7 天图的每点分钟数（15、120）
    ops_rollup_settle_s: int = Field(120, ge=60)  # 一段结束后过这么久再汇总（等各进程写完这一段的最后一分钟）
    ops_endpoint_keep_min: int = Field(60, ge=10)  # 每个接口一行的记录保存多久（只用于最慢的几个接口；合计照常保存 ops_retention_days）
    ops_egress_usd_per_gb: float = Field(0.114, ge=0)  # 服务器流出流量单价（美元 / GB，沿用 v3；部署前按实际地区核对）
    # 用量与费用（F18.5）：从官网获取价格时每页最多等多久、最多读多大；对比结果多久内能保存
    price_fetch_timeout_s: float = 15.0
    price_fetch_max_bytes: int = 5_000_000
    price_fetch_token_ttl_s: int = 15 * 60
    price_pages_base: str = ""  # 仅开发 / 测试：取价改读这里的本机假页面（{地址}/{服务商名称小写}）；正式环境必须为空

    google_client_id: str = ""
    google_client_secret: str = ""
    google_auth_url: str = "https://accounts.google.com/o/oauth2/v2/auth"
    google_token_url: str = "https://oauth2.googleapis.com/token"
    google_jwks_url: str = "https://www.googleapis.com/oauth2/v3/certs"
    google_issuers: StrList = ["https://accounts.google.com", "accounts.google.com"]

    # 公共实例只允许 https 公网模型地址；自建部署可显式放行（如本地模型）
    public_instance: bool = True
    model_endpoint_allowlist: StrList = []
    # 公共实例上后台填的发信服务器不能是内网 / 本机地址（PLAN-015-v1-C2 Q8）；这里列出的服务器名（如开发与测试用的本机假 SMTP）照常放行
    mail_host_allowlist: StrList = []
    model_timeout_s: float = 20.0
    # 测试连接与模型调用的边界（PLAN-015-v1-A2，ISS-135）
    profile_test_per_user_hour: int = 10  # 每人每小时最多点几次“测试连接”（Q1）
    profile_test_total_s: float = 120  # 一次测试连接从开始到结束最多多久（Q5）；其中每次请求另按测试连接的等待时间
    profile_test_concurrent: int = Field(20, ge=1)  # 每个后端进程同时最多几个测试连接在等模型回答（ISS-214，PLAN-032-v1 Q1）；改 api_threads、api_db_slots 时一起看
    model_response_max_bytes: int = 4 * 1024 * 1024  # 模型服务的一次回答最多读多大（Q4），超过就停止读取

    extension_release_file: str = "../../infra/extension-release.json"  # F18.7 起只在迁移时导入一次（网站改读数据库）
    # 发布管理（F18.7，PLAN-010-v1-F18.7）：安装包放在这个文件夹（Q1；相对路径从 services/backend 算起），数据库只记版本信息；要单独备份
    release_dir: str = "var/releases"
    release_upload_max_mb: int = 20  # 上传的安装包最大多少 MB（Q7）
    release_pending_hours: int = 24  # 上传了没发布的保留多久（Q7）；到期由处理程序的维护清理删除
    # 开发版插件过旧提示（F16.5）：本机构建的插件目录，读其清单里的构建编号；正式环境（env=production）不读
    extension_dev_dist: str = "../../apps/extension/dist"
    instance_name: str = "official"

    # 运营限制（需求 12.2）。每人同时只能有 1 个进行中的任务：由数据库规则 ux_jobs_one_active_per_owner 固定，
    # 不能用设置调整（M4.8 F3 删掉了不起作用的 max_active_jobs_per_user；做成可设置见 ISS-098）
    # 单个视频最长时长（秒），超过时面板说明并禁止开始（PLAN-004-v1 P1：2 小时）
    max_video_duration_s: int = 2 * 3600
    event_retention_hours: int = 24
    # 录音路径（F07.3）的临时声音目录：识别成功后立即删除。相对路径从 services/backend 算起；正式环境必须写完整路径（PLAN-015-v1-A4 Q3）
    audio_dir: str = "var/audio"
    sse_heartbeat_s: float = 15.0
    # 稳定与清理（F09.2）
    blocked_expire_h: float = 24  # “需要处理”这么久没有处理：自动停止（用户 2026-10-12 Q1）
    temp_audio_max_h: float = 24  # 临时声音最晚删除时间（登记后；用户 2026-10-12 Q3 先选 48，验收前改为 24）
    worker_heartbeat_s: float = 5.0  # 处理程序报到间隔
    worker_dead_s: float = 30.0  # 超过这么久没报到：视为已中断，收回它手上的工作
    # 意外出错（程序本身没料到的错误，不是模型服务的错误；PLAN-015-v1-C1 Q3）
    worker_item_error_limit: int = 3  # 一件工作调用前的准备连续出错这么多次：不再做，这段记缺口 / 这几句记没翻译成功
    worker_job_error_limit: int = 5  # 安排一个任务连续出错这么多次：自动停止（结束原因 job.internal_error）
    worker_error_wait_s: float = 30.0  # 出错后过这么久再试
    continue_drain_wait_s: float = 300.0  # 接着生成时，同一份字幕上一个任务还在收尾：最多等这么久再开始识别（C1 Q5）

    # 流式字幕引擎（S2a）：同一任务多段同时识别 / 翻译（M4.1 删除了 F07.3 的逐步处理方式与切换开关）
    # 模型调用的执行方式（ISS-181 S1，PLAN-025-v4-S1 D4）：async = 执行器（一个处理程序同时等几百个回答）；
    # threads = 原来的执行槽线程（过渡用，S1-Q2：S5 验收通过后删除）
    worker_executor: Literal["async", "threads"] = "async"
    worker_max_inflight: int = Field(500, ge=1)  # 每个处理程序同时在途的模型调用上限（执行器方式）
    worker_db_threads: int = Field(8, ge=1)  # 执行器做数据库读写的后台线程数（不超过本进程数据库连接池，启动时检查）
    worker_slots: int = 4  # 每个处理程序的执行槽（同时进行的调用）；只在 threads 方式下使用
    lead_limit_s: int = 30  # 只安排当前播放位置往后这么多秒以内的声音（用户 2026-10-11 选 30 秒）
    # 没字幕视频的语音检测与切段（ISS-181 S3，PLAN-025-v4-S3 D3，S3-Q2 = A）：插件在浏览器里做，数字只在这里定义，建任务时随任务发给插件，
    # 后端检查上传的段也用这一份。数值沿用原后端 worker/vad.py、worker/audio.py、domain/audio_rules.py（S1 决定 D4、S2b、ISS-063）
    audio_vad_on: float = 0.5  # 说话概率超过这个算开始说话
    audio_vad_off: float = 0.35  # 说话中低于这个算停下
    audio_min_gap_s: float = 0.2  # 至少这么久不说话算停顿（切在停顿中间）
    audio_min_speech_s: float = 0.3  # 一段里说话不足这么久：静音，不送识别
    audio_min_seg_s: float = 2.0  # 每段至少这么长
    audio_groq_min_seg_s: float = 6.0  # Groq 每分钟 20 次的限额：每段至少这么长
    audio_target_seg_s: float = 6.0  # 到这么长还没停顿就等到最长，切在其间说话概率最低处
    audio_max_seg_s: float = 10.0
    audio_lead_keep_s: float = 0.1  # 去掉段首不说话的部分后保留这么多
    audio_idle_flush_s: float = 2.5  # 边看边录：这么久没有新声音（暂停、停止），手上剩下的直接切下
    audio_ahead_flush_s: float = 8.0  # 提前拿到的声音：播放位置离这块末尾不到这么远，剩下的直接切下
    audio_ahead_stall_s: float = 5.0  # 插件说“正在等字幕”的那次报告在这么久以内仍算数（ISS-063）
    audio_ahead_stall_window_s: float = 30.0  # 等字幕时，当前位置往后这么远以内的提前声音立即切下（ISS-063）
    # 提前拿到的声音离播放位置近 / 等字幕时：照常按规则切，这一串这么久没有新声音才把不满一段的尾巴切下（PLAN-025-v4-S3 修订 4）
    audio_ahead_quiet_flush_s: float = 0.5
    # Opus 码率（一级 Plan Q10：先试 24 kbps，字错率差超过 1 个百分点就用 32 kbps）。2026-11-07 真实对照：24 kbps 时 OpenAI whisper-1
    # 的 TED 样本差 1.01 个百分点（同一 WAV 识别两次结果完全相同，差别来自压缩），32 kbps 时 −0.2 / −0.38，Groq 两种都达标（docs/m8/ISS-181/S3/real/）
    audio_opus_bitrate: int = 32_000
    # 各服务的同时数量与每分钟次数（服务商公布值或默认值，S2c 按实测更新；0 = 不限，以限流响应为准）
    groq_asr_concurrency: int = 2
    groq_asr_rpm: int = 20
    asr_concurrency: int = 3
    whisperx_concurrency: int = 1  # 用户自建 WhisperX（如 Colab 单块显卡）：一次只送一段
    asr_rpm: int = 0
    translate_concurrency: int = 2
    translate_rpm: int = 0

    @field_validator("extension_ids", "google_issuers", "model_endpoint_allowlist", "mail_host_allowlist", mode="before")
    @classmethod
    def _split(cls, v):
        if isinstance(v, str):
            return [x.strip() for x in v.split(",") if x.strip()]
        return v

    @model_validator(mode="after")
    def _check(self):
        if self.env == "production":
            if self.email_mode == "dev_outbox":
                raise ValueError("dev_outbox 只能用于开发和测试；正式环境用 smtp（真实发信）或 off（不发信）")
            if not self.web_origin.startswith("https://"):
                raise ValueError("生产环境网站地址必须是 https")
            if not self.admin_origin.startswith("https://"):
                raise ValueError("生产环境管理后台地址必须是 https")
            if self.price_pages_base:
                raise ValueError("price_pages_base 只能用于开发和测试")
            # PLAN-015-v1-A4：声音文件夹两边（后端服务、处理程序）必须是同一个，正式环境写完整路径（Q3）；初始密码必须改（Q5）
            if not os.path.isabs(self.audio_dir):
                raise ValueError("正式环境的 VCO_AUDIO_DIR 必须是完整路径")
            if self.admin_initial_password == "admin" or len(self.admin_initial_password) < self.admin_password_min_len:
                raise ValueError(f"正式环境必须设 VCO_ADMIN_INITIAL_PASSWORD（不能是 admin，至少 {self.admin_password_min_len} 位）")
        elif self.web_origin.startswith("https://") or self.admin_origin.startswith("https://"):
            raise ValueError("网站或管理后台地址是 https，看起来是正式部署，但没有设 VCO_ENV=production")  # PLAN-015-v1-A4 Q4
        if not self.token_secret or len(self.token_secret) < 32:
            raise ValueError("VCO_TOKEN_SECRET 至少 32 个字符")
        if not self.master_key_map():
            raise ValueError("VCO_MASTER_KEYS 未配置")
        if self.current_key_version not in self.master_key_map():
            raise ValueError("VCO_CURRENT_KEY_VERSION 对应的主密钥不存在")
        return self

    def master_key_map(self) -> dict[int, bytes]:
        out: dict[int, bytes] = {}
        for part in self.master_keys.split(","):
            part = part.strip()
            if not part:
                continue
            ver, _, b64 = part.partition(":")
            key = base64.b64decode(b64)
            if len(key) != 32:
                raise ValueError("主密钥必须是 32 字节")
            out[int(ver)] = key
        return out

    @property
    def secure_cookies(self) -> bool:
        return self.web_origin.startswith("https://")

    @property
    def google_configured(self) -> bool:
        return bool(self.google_client_id and self.google_client_secret)

    @property
    def extension_origins(self) -> list[str]:
        return [f"chrome-extension://{i}" for i in self.extension_ids]


def fake_model_provider(settings: Settings) -> bool:
    """是否使用模拟模型服务（仅开发/测试；生产环境由代码强制关闭）。API 与处理程序都按这里判断。"""
    return settings.env != "production" and os.environ.get("VCO_FAKE_MODEL_PROVIDER") == "1"


def fake_model_load(settings: Settings) -> tuple[str, str] | None:
    """模拟模型的压测模式（ISS-181 S0，PLAN-025-v3-S0 D1）：（参数文件，调用记录文件；空 = 不记）。
    只有模拟模式也开着时才生效，生产环境因此同样禁止。"""
    path = os.environ.get("VCO_FAKE_MODEL_LOAD")
    if not path or not fake_model_provider(settings):
        return None
    return path, os.environ.get("VCO_FAKE_MODEL_LOAD_LOG", "")


@lru_cache
def get_settings() -> Settings:
    return Settings()
