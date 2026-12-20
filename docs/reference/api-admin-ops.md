# 技术说明书 · 网络接口（管理后台 · 运营）

写法与维护规则见 [README](README.md)。这是 [api.md](api.md) 的续篇：api.md 写到第六节，本文件接着写第七节（api.md 写到约 3000 行时按 PLAN-028-v2 第三节第 5 条拆出，修订 9）。按当时的实际代码补写（PLAN-028-v2 R8）；与代码不一致时以代码为准，并登记问题。

| 部分 | 接口 | 状态 |
| --- | --- | --- |
| 七、管理后台 · 运营 | `admin` 下的 `content` 6 个、`models` 5 个、`usage` 1 个、`prices` 7 个、`config/mail` 4 个、`ops` 2 个、`release` 5 个、`dashboard` 2 个，共 32 个 | 已写（2026-11-16，R8；独立审查有条件通过，已处置，记录 [reviews/R8.md](reviews/R8.md)；2026-11-16 用户验收） |

地址都省略前缀 `/api/v1`。字段的类型、是否必填以 `packages/contracts/openapi.json`（由后端代码生成）为准，这里只写含义和规则。示例全部取自示例库 [`examples/admin.json`](examples/admin.json)（模拟环境，后端测试实际跑出来的；密码、令牌、密钥一律是 `<占位>`，邮箱和编号是固定替换值）。通用约定见 [api.md](api.md) 第一节；管理后台的来源检查、后台登录、权限写法、“后台登录类”错误、操作记录见 api.md 6.3。

## 七、管理后台 · 运营

代码位置：路由 `services/backend/vco/api/admin.py`（“内容管理”“模型管理”“用量与费用”“配置管理”“运行状态”“发布管理”“数据看板”七段）；内容管理 `vco/app/admin_content.py`；模型管理 `vco/app/admin_models.py`、规则 `vco/domain/models_catalog.py`；用量报表 `vco/app/admin_usage.py`（费用分类 `vco/app/usage.py`）；价格表 `vco/app/prices.py`、`vco/adapters/price_pages.py`（价格规则 `vco/domain/pricing.py` 见 [modules.md](modules.md) 1.11）；发信设置 `vco/app/mail_settings.py`、`vco/domain/mail.py`（发信 `vco/app/mailer.py` 见 modules.md 1.13）；运行状态 `vco/app/ops.py`（记录与计算规则 `vco/domain/ops.py` 见 modules.md 1.12）；发布管理 `vco/app/releases.py`、`vco/domain/release.py`；数据看板 `vco/app/dashboard.py`、`vco/domain/metrics.py`（看板数据记录 `vco/app/stats.py`）。管理后台网站 `apps/admin/src`。

### 7.1 一览

| 接口 | 用途 | 调用方（管理后台网站） | 权限 |
| --- | --- | --- | --- |
| `GET /admin/content/videos` | 所有用户的字幕按视频列出 | 内容管理页 `pages/Content.tsx` | 菜单 `content` |
| `GET /admin/content/public-stats` | 平台公共字幕的 4 个数 | 同上（“平台公共字幕”页签） | 菜单 `content` |
| `GET /admin/content/videos/{video_id}` | 一个视频的每一份字幕 | 同上（视频页） | 菜单 `content` |
| `GET /admin/content/versions/{version_id}` | 一份字幕的信息（记一条操作记录） | 同上（字幕页） | 菜单 `content` |
| `GET /admin/content/versions/{version_id}/lines` | 一份字幕的原文与译文，分批读 | 同上（字幕页） | 菜单 `content` |
| `POST /admin/content/delete` | 真的删除几份字幕 | 同上 | 菜单 `content` |
| `GET /admin/models` | 用户设置页可选模型清单（全部，含停用的） | 模型管理页 `pages/Models.tsx` | 菜单 `models` |
| `POST /admin/models` | 新增一个模型 | 同上 | 菜单 `models`；填服务地址只有超级管理员 |
| `PUT /admin/models/{option_id}` | 编辑一个模型 | 同上 | 菜单 `models`；改服务地址只有超级管理员 |
| `POST /admin/models/{option_id}/enabled` | 停用 / 启用（在用户设置页显示不显示） | 同上 | 菜单 `models` |
| `POST /admin/models/{option_id}/move` | 上移 / 下移一位 | 同上 | 菜单 `models` |
| `GET /admin/usage/report` | 最近 7 / 30 / 90 天的用量与参考费用，按天 / 按用户 / 按模型 | 用量与费用页 `pages/Usage.tsx` | 菜单 `usage` |
| `GET /admin/prices` | 参考价格表 | 同上（价格表） | 菜单 `usage` |
| `PUT /admin/prices/rates` | 改汇率 | 同上 | 菜单 `usage` |
| `POST /admin/prices/fetch` | 读各家官网的价格，和现在的对比（不保存） | 同上 | 菜单 `usage` |
| `POST /admin/prices/apply` | 把对比结果里勾选的几项存为官网价格 | 同上 | 菜单 `usage` |
| `POST /admin/prices` | 新增一个模型的价格 | 同上 | 菜单 `usage` |
| `PUT /admin/prices/{price_id}` | 编辑一个价格（从今天起生效） | 同上 | 菜单 `usage` |
| `DELETE /admin/prices/{price_id}` | 删除一个价格 | 同上 | 菜单 `usage` |
| `GET /admin/config/mail` | 发信设置（含告警邮件收件人） | 配置管理页 `pages/Config.tsx` | 菜单 `config` |
| `PUT /admin/config/mail` | 保存发信设置 | 同上 | 菜单 `config` |
| `DELETE /admin/config/mail` | 改回用服务器配置文件里的发信设置 | 同上 | 菜单 `config` |
| `POST /admin/config/mail/test` | 用页面上填的设置发一封测试信 | 同上 | 菜单 `config` |
| `GET /admin/ops` | 运行状态页的全部数据 | 运行状态页 `pages/Ops.tsx`（每 15 秒自动刷新） | 菜单 `ops` |
| `GET /admin/ops/alerts` | 还没恢复的告警（页面顶部提示条） | 每个后台页面的顶部（`ops.tsx`，每 15 秒） | 菜单 `ops`；没有这个菜单的管理员网站不调用 |
| `GET /admin/release` | 插件的当前版本与发布历史 | 发布管理页 `pages/Release.tsx` | 菜单 `release` |
| `POST /admin/release/upload` | 上传安装包并检查（不发布） | 同上 | 菜单 `release` |
| `POST /admin/release/uploads/{upload_id}/publish` | 发布这次上传的安装包 | 同上 | 菜单 `release` |
| `DELETE /admin/release/uploads/{upload_id}` | 取消这次上传 | 同上 | 菜单 `release` |
| `POST /admin/release/versions/{target}/rollback` | 退回到以前发布过的某个版本 | 同上 | 菜单 `release` |
| `GET /admin/dashboard` | 数据看板首页 | 数据看板页 `pages/Dashboard.tsx` | 菜单 `dashboard` |
| `GET /admin/dashboard/metric/{metric_id}` | 一个指标的详情页 | 指标详情页 `pages/DashboardMetric.tsx` | 菜单 `dashboard` |

- 权限的写法、“后台登录类”错误、排队以外的通用规则见 api.md 6.3。本节接口都不调用模型、不建任务。
- 管理后台网站调接口用 `apps/admin/src/api.ts`（api.md 6.1 末尾）：页面里写的地址不带 `/admin`。

### 7.2 本节用到的设置与固定数字

| 设置 / 数字 | 值 | 用在哪里 |
| --- | --- | --- |
| `admin_content_delete_max`（设置） | 200 | 内容管理一次最多删几份字幕（7.3） |
| `admin_content_cues_page`（设置） | 200 | 内容管理查看一份字幕时每次读几行（7.3） |
| `stats_timezone`（设置） | `Asia/Shanghai` | 内容管理“本周”“本月”按这里分（7.3） |
| 每页最多（`AUDIT_PAGE_MAX`，`vco/app/admin.py`） | 100 | 内容管理视频列表、视频页的 `page_size` 上限 |
| `web_origin`（设置） | `http://127.0.0.1:8710` | 模型管理页“在用户设置页查看效果”的地址（7.4） |
| 模型名称（`MODEL_RE`、`MODEL_MAX`，`vco/domain/models_catalog.py`） | 英文字母、数字、点、下划线、冒号、减号，1–80 个字 | 模型管理（7.4） |
| 提示文字（`HINT_MAX`） | 每种语言最多 300 个字 | 模型管理（7.4） |
| 服务类型（`PROTOCOLS`） | 翻译 `openai_compatible`、`gemini`、`anthropic`；识别 `openai_compatible`、`whisperx`（按这个顺序显示） | 模型管理（7.4）；用户设置页（api.md 5.5 `GET /model-options`） |
| 官方地址（`OFFICIAL_ENDPOINTS`） | `openai_compatible` `https://api.openai.com/v1`、`gemini` `https://generativelanguage.googleapis.com`、`anthropic` `https://api.anthropic.com`、`whisperx` 空 | 同上 |
| 用量报表的范围（`RANGES`，`vco/app/admin_usage.py`） | 7、30、90 天 | 用量报表（7.5） |
| 用量报表按用户时每页（`USER_PAGE_SIZE`） | 15 | 用量报表（7.5） |
| 一个价格最多（`PRICE_MAX`，`vco/domain/pricing.py`） | 100000 美元 | 价格、汇率（7.6） |
| 识别“每次最少按几秒”最多（`MIN_SECONDS_MAX`） | 3600 秒 | 价格（7.6） |
| 官网价格“变化异常”（`ODD_RATIO`） | 官网为 0、现在的价格为 0，或两者相差超过 10 倍（现在没有这一项时只看官网） | 从官网获取（7.6） |
| 价格比较的位数（`SIG_DIGITS`，`vco/app/prices.py`） | 6 位有效数字 | 从官网获取、编辑已排定的新价格时判断“有没有变化”（与后台网站 `rules.ts` 显示的位数相同） |
| `price_fetch_timeout_s`（设置） | 15 秒 | 读一家官网页面（含跳转）总共最多等多久 |
| `price_fetch_max_bytes`（设置） | 5000000 字节 | 一家官网页面最大多少，超过算没读到 |
| `price_fetch_token_ttl_s`（设置） | 900 秒（15 分钟） | 从官网获取的对比结果多久内能保存 |
| `price_pages_base`（设置） | 空 | 只用于开发和测试：读官网改读本机假页面（`{地址}/{服务商名称小写}`）；正式环境必须为空，否则后端启动报错 |
| 发信设置的规则（`vco/domain/mail.py`） | 方式 `smtp` / `off`；加密 `starttls` / `ssl` / `none`；服务器地址最多 255 字、账号 255、密码 255、发件人 320；端口 1–65535 | 发信设置（7.7）；后台网站读 `rules` 做即时提示 |
| `ops_alert_to_max`（设置） | 10 | 告警邮件收件人最多几个（7.7） |
| `mail_test_per_admin_hour`（设置） | 20 | 每个管理员每小时最多发几封测试信（7.7） |
| `smtp_timeout_s`（设置） | 15 秒 | 连接发信服务器、每一步最多等多久 |
| `public_instance`（设置） / `mail_host_allowlist`（设置） | `true` / 空 | 公共实例上后台填的发信服务器只能是公网地址，放行名单里的服务器名除外（7.7） |
| `ops_window_s`（设置） | 300 秒 | 运行状态“此刻”和告警看最近多久（整分钟，7.8） |
| `ops_min_samples`（设置） | 20 | 用时类样本少于这么多不判断告警 |
| `ops_queue95_s` / `ops_queue99_s`（设置） | 0.25 / 0.5 秒；1 / 2 秒 | 排队等待 95%、99% 的预警线 / 报警线 |
| `ops_api95_s` / `ops_push95_s`（设置） | 0.15 / 0.3 秒；0.25 / 0.5 秒 | 接口回答用时 95%、字幕推送延迟 95% 的预警线 / 报警线 |
| `ops_inflight_warn_pct`（设置） | 80 | 同时在等模型回复达到上限的百分之几预警；满了（100%）报警 |
| `worker_max_inflight`（设置） | 500 | 每个处理程序同时在等模型回复的上限（在途上限 = 它 × 在报到的处理程序数） |
| `worker_heartbeat_s` / `worker_dead_s`（设置） | 5 秒 / 30 秒 | 处理程序报到间隔；超过多久没报到算异常（同 api.md 5.7） |
| `ops_record_miss_min` / `ops_record_lookback_min`（设置） | 2 分钟 / 10 分钟 | 某个进程连续几分钟没写进运行记录就预警；只看最近多久内写过的进程 |
| `ops_mail_gap_s`（设置） | 1800 秒 | 同一项报警多久内最多发一封开始的邮件 |
| `ops_mail_stuck_s`（设置） | 600 秒 | 报警邮件“正在发”超过多久按没发出记 |
| `ops_refresh_s`（设置） | 15 秒 | 运行状态页、顶部提示条多久自动刷新一次 |
| `ops_slow_top_n` / `ops_endpoint_keep_min`（设置） | 5 / 60 分钟 | 列出最慢的几个接口；每个接口的记录保存多久 |
| `ops_rollup_min` / `ops_rollup_settle_s`（设置） | 15 分钟 / 120 秒 | 24 小时、7 天趋势图读的汇总每段几分钟；一段结束后过多久再汇总 |
| `ops_retention_days`（设置） | 7 | 运行记录、告警记录保存多久 |
| `ops_egress_usd_per_gb`（设置） | 0.114 | 运行状态页估算声音流量费用的单价（美元 / GB） |
| `ops_queue_sample_n`（设置） | 10 | 排队等待按编号固定抽 1/10 记（1 = 全部记） |
| `ops_sample_s`（设置） | 5 秒 | 处理程序多久取一次“同时在等模型回复”的数 |
| `ops_judge_delay_s`（设置） | 15 秒 | 每分钟开始后过多久再判断告警（等各进程写完上一分钟） |
| `release_upload_max_mb`（设置） | 20 | 上传的安装包最大多少 MB（Q7；这个接口的请求体上限也按它，其余接口 8 MB） |
| `release_pending_hours`（设置） | 24 | 上传了没发布的保留多久，到期由处理程序的维护清理删除 |
| `release_dir`（设置） | `var/releases`（相对 `services/backend`） | 安装包文件放在哪里 |
| 更新说明（`NOTES_MAX`、`NOTES_REQUIRED`，`vco/domain/release.py`） | 每种语言最多 500 字；中文、英文必填，日文可不填 | 发布（7.9） |
| `dashboard_ranges` / `dashboard_detail_presets`（设置） | 7、30、90 天 / 7、30、90、180 天 | 看板首页的时间范围；详情页的预设范围（7.10） |
| `dashboard_max_span_days`（设置） | 366 | 详情页自选日期最长几天（Q17） |
| `dashboard_small_n` / `dashboard_top_n`（设置） | 20 / 20 | 分母少于这么多人 / 次显示“样本少”；按维度拆开最多列几项，其余合成“其他” |
| `dashboard_prebuild_top_n`（设置） | 20 | 每天定时多算首页常用画面时，地区 / 语言对 / 平台各取数据最多的前几个值 |
| `dashboard_build_at` / `dashboard_build_check_s` / `dashboard_build_lease_s`（设置） | `01:00`（统计时区）/ 60 秒 / 1800 秒 | 每天几点定时算看板；处理程序多久看一次该不该算；一台算的时候占用多久 |
| `dashboard_aha_s` / `dashboard_north_s`（设置） | 180 / 60 秒 | Aha（注册后 7 天内在同一个视频上累计看双语字幕的秒数）；北极星（近 7 天看双语字幕累计秒数） |
| `dashboard_m9_bins_h` / `dashboard_m25_bins_s`（设置） | 1、24、72 小时 / 3、10、30 秒 | M9 首次翻译用时、M25 首条字幕等待的区间分界（Q21） |

### 7.3 内容管理

规则（`vco/app/admin_content.py`，F18.3，PLAN-010-v1-F18.3）：

- **类别**（`kind`）：`public` 平台公共（所有者是平台系统账户 `usr_platform`，api.md 4.9 第 4 步）；`shared` 已共享（用户的、开着共享）；`private` 私人（用户的、没开共享）。
- **更新时间**（`updated_at`）：这份字幕的字幕行、改译文记录的最后修改时间和 `content_updated_at` 三者中最晚的；都没有时用建立时间（与资料库同一取法）。
- **被加载次数**（`loads`）：看字幕记录 `daily_loads` 里别人加载的次数（种类 `shared`、`public`；所有者自己加载 `own` 不算；每人每天每份只算一次，F18.1b，用户 2026-10-21 选 A）。`loads_since` 是看字幕记录 `daily_loads` 最早的一天（含所有者自己加载的；F18.1b 上线那天起才有；还没有任何记录为 `null`），网站用它说明“从哪天开始统计”。
- **管理员查看不算加载**：本节接口都不写 `daily_loads`，也不写用户的安全记录；打开一份字幕时记一条操作记录（Q10）。
- **视频**（`ContentVideo`，各接口回答里的 `video`）：`id`、`platform`、`canonical_url`、`title`（没人留下过标题时为空字符串，网站显示视频编号）、`cover_url`、`duration_ms`（视频记录里没有时用资料库各项记下的最大值；都没有为 `null`）。
- **一份字幕**（`ContentVersion`，视频页的每一项、字幕页的 `version`）：

| 字段 | 含义 |
| --- | --- |
| `id`、`video_id` | 字幕编号（`sub_` 开头）、视频编号 |
| `source_language`、`detected_source_language`、`target_language` | 同 api.md 4.4（`detected_source_language` 只在 `source_language` 为 `und` 时有） |
| `owner_id`、`owner_email` | 所有者；平台公共的两项都为 `null` |
| `kind` | 类别，见上 |
| `status` | 字幕状态：`in_progress` 生成中 / `complete` 完整 / `partial` 部分（同 api.md 3.5） |
| `percent` | 完整的为 100；否则同 api.md 4.4 覆盖情况的 `percent`（最多 99；视频时长不知道为 `null`） |
| `loads` | 被加载次数，见上 |
| `updated_at`、`created_at` | 更新时间（见上）、建立时间 |
| `public_at` | 转为平台公共的时间；不是平台公共的为 `null` |

**操作记录**（只记成功的）：

| 动作 | 什么时候 | 对象 | 结果 |
| --- | --- | --- | --- |
| `content_view` | 打开一份字幕（`GET /admin/content/versions/{version_id}`） | `subtitle`：字幕编号；名称“标题（原文语言 → 目标语言）· 所有者邮箱”，没有标题用视频编号，原文语言是 `und` 时用认出的语言（认不出写 `auto`），平台公共的所有者写 `VCO` | `ok` |
| `content_delete` | 删掉一份（一次删几份就记几条） | 同上（删除前的名称） | `ok` |

#### `GET /admin/content/videos` 字幕按视频列出

- **调用方与权限**：内容管理页的“全部字幕”“平台公共字幕”两个页签（每页 15 个视频；搜索框停止输入一会儿后才查；从用户管理详情“查看他的字幕”进来时带 `owner`，用“全部字幕”页签、不带搜索）。菜单 `content`。
- **输入**（查询参数，都可不填）：
  - `tab`：`all`（默认）/ `public`（只看平台公共，这时 `kind` 不起作用）。
  - `q`：搜索词（最多 100 个字；去掉首尾空白后为空就不筛）：视频标题、视频编号、视频地址、平台上的视频编号，或者某份字幕的正文（原文、已定稿的译文、用户改的整句）里含它就算；不分大小写，`%`、`_`、`\` 按普通字符。按正文找到时，这个视频下符合其余条件的各份都算进来，不只是含这个词的那份。
  - `kind`：`private` / `shared` / `public`。
  - `done`：`complete`（至少有一份完整）/ `partial`（一份完整的都没有）。按符合其余条件的各份判断。
  - `owner`：用户编号（最多 40 字），只看他的字幕。
  - `page`（从 1 起，默认 1，没有上限，大到约 10^18 时回答 `internal`，同 api.md 6.11 第 7 条）、`page_size`（1–100，默认 15）。
- **输出**：
  - `items`：这一页的视频。“全部字幕”按更新时间从新到旧；“平台公共字幕”按最晚的转入时间从新到旧（没有的排后面），再按更新时间；都一样时按视频编号。每项：`video`（见上）、`versions`（这个视频下符合条件的有几份）、`version_ids`（这几份的编号，排好序；批量删除时网站发这些，只删页面上看到的）、`complete`（这几份里至少一份完整）、`updated_at`（这几份中最晚的更新时间）、`public_at`（这几份中最晚的转入时间，没有为 `null`）。
  - `total`：符合条件的视频数；`page`、`page_size`：原样带回。
  - `owner_email`：带了 `owner` 时他的邮箱（这个编号的用户不存在为 `null`）；没带为 `null`。
  - `delete_max`：一次最多删几份（设置 `admin_content_delete_max`）；网站勾选超过时先提示，不发请求。
- **影响**：无。
- **错误**：`request.invalid`（参数格式、范围，`details.fields`）、后台登录类。
- **规则出处**：F18.3（PLAN-010-v1-F18.3；原型 PROTO-002-v4 内容管理）；Q3（本周 / 本月）、Q4（被加载次数）。
- **示例**（模拟环境，`tests/test_admin_content.py::test_paging_and_bad_params`）：查询 `?page=3&page_size=2` → 200 `{"delete_max": 200, "items": [{"complete": false, "public_at": null, "updated_at": "2026-11-15T01:41:13.129518+09:00", "version_ids": ["sub_示例2"], "versions": 1, "video": {"canonical_url": "https://www.youtube.com/watch?v=lnbjhsvyz53", "cover_url": null, "duration_ms": 600000, "id": "vid_示例1", "platform": "youtube", "title": ""}}], "owner_email": null, "page": 3, "page_size": 2, "total": 5}`；错误示例（`admin.forbidden`、`admin.session_expired`、`request.invalid`：`q` 超过 100 字）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）。

#### `GET /admin/content/public-stats` 平台公共字幕的 4 个数

- **调用方与权限**：内容管理页“平台公共字幕”页签顶部（与列表同时读）。菜单 `content`。
- **输入**：无。
- **输出**：`total`（平台公共字幕的份数）、`videos`（涉及几个视频）、`week`（本周转入的份数：统计时区里本周一 0 点起）、`month`（本月转入的份数：统计时区里本月 1 日 0 点起）、`loads`（这些字幕被别人加载的次数合计，见 7.3 开头）、`loads_since`（见 7.3 开头）、`stats_timezone`（本周、本月按哪个时区，设置 `stats_timezone`）。
- **影响**：无。
- **错误**：后台登录类。
- **规则出处**：F18.3 Q3、Q4。
- **示例**（模拟环境，`tests/test_admin_cross.py::test_combined_roles_and_two_roles_at_once`）：→ 200 `{"loads": 0, "loads_since": null, "month": 0, "stats_timezone": "Asia/Shanghai", "total": 0, "videos": 0, "week": 0}`；错误示例（`admin.forbidden`、`admin.session_expired`）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）。

#### `GET /admin/content/videos/{video_id}` 一个视频的每一份字幕

- **调用方与权限**：内容管理的视频页（每页 15 份）；回答 `not_found` 时网站回到列表。菜单 `content`。
- **输入**：地址里的 `video_id`；查询参数 `page`（从 1 起，默认 1，没有上限，同上）、`page_size`（1–100，默认 15）。
- **输出**：`video`（见 7.3 开头）；`versions`：这个视频的每一份字幕（不分类别、不管有没有人共享，全部列出），按更新时间从新到旧（相同时按编号倒序），每项见 7.3 开头；`total`：一共几份；`page`、`page_size`：原样带回；`loads_since`。
- **影响**：无。
- **错误**：`not_found`（视频不存在、编号超过 40 字，或这个视频已经没有任何字幕）、`request.invalid`（分页参数）、后台登录类。
- **规则出处**：F18.3。
- **示例**（模拟环境，`tests/test_iss149.py::test_admin_sees_vco_not_former_owner[参数化]`）：→ 200 `{"loads_since": null, "page": 1, "page_size": 15, "total": 1, "versions": [{"created_at": "2026-11-15T01:59:14.403523+09:00", "detected_source_language": null, "id": "sub_示例2", "kind": "public", "loads": 0, "owner_email": null, "owner_id": null, "percent": 100, "public_at": "2026-11-15T01:59:14.471377+09:00", "source_language": "en", "status": "complete", "target_language": "zh-Hans", "updated_at": "2026-11-15T01:59:14.436188+09:00", "video_id": "vid_示例1"}], "video": {"canonical_url": "https://www.youtube.com/watch?v=<视频编号>", "cover_url": null, "duration_ms": 600000, "id": "vid_示例1", "platform": "youtube", "title": ""}}`；错误示例（`admin.forbidden`、`admin.session_expired`、`not_found`）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）。2026-11-23 示例地址里测试随机生成的视频编号改写成 `<视频编号>`（示例复核收窄“不比值”的范围后，全是字母的随机编号认不出；PLAN-028-v2 R10 独立审查低-4）。

#### `GET /admin/content/versions/{version_id}` 一份字幕的信息

- **调用方与权限**：内容管理的字幕页（同时用下一个接口读原文与译文）；回答 `not_found` 时网站回到列表。菜单 `content`。
- **输入**：地址里的 `version_id`。
- **输出**：`video`（见 7.3 开头）、`version`（一份字幕，见 7.3 开头）、`lines`（一共几行：有原文轨道的数原文行，没有原文轨道的旧字幕数译文行）、`loads_since`。
- **影响**：每次成功打开都记一条操作记录 `content_view`（7.3 开头；随请求一起提交）。不算加载、不写用户的安全记录。
- **错误**：`not_found`（不存在或编号超过 40 字）、后台登录类。
- **规则出处**：F18.3 Q10（打开一份字幕的原文与译文要留记录）。
- **示例**（模拟环境，`tests/test_admin_content.py::test_view_logs_once_and_does_not_count_as_load`）：→ 200 `{"lines": 3, "loads_since": null, "version": {"created_at": "2026-11-15T01:41:15.524929+09:00", "detected_source_language": null, "id": "sub_示例1", "kind": "private", "loads": 0, "owner_email": "user1@example.com", "owner_id": "usr_示例3", "percent": 0, "public_at": null, "source_language": "en", "status": "partial", "target_language": "zh-Hans", "updated_at": "2026-11-15T01:41:15.524929+09:00", "video_id": "vid_示例2"}, "video": {"canonical_url": "https://www.youtube.com/watch?v=aoxv7wea7fw", "cover_url": null, "duration_ms": 600000, "id": "vid_示例2", "platform": "youtube", "title": "Viewed"}}`；错误示例（`admin.forbidden`、`admin.session_expired`、`not_found`）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）。

#### `GET /admin/content/versions/{version_id}/lines` 原文与译文，分批读

- **调用方与权限**：内容管理的字幕页（先读 `offset=0`，往下滚动再读下一批）。菜单 `content`。
- **输入**：地址里的 `version_id`；查询参数 `offset`（从第几行开始，从 0 起，默认 0，没有上限）。
- **输出**：`lines`：从 `offset` 起最多 `admin_content_cues_page`（200）行，按开始时间排；每行 `start_ms`、`end_ms`、`source_text`、`target_text`。有原文轨道的按原文行列出，配上这份字幕同一行的译文；没有原文轨道的旧字幕按译文表列出。译文只给已定稿的（与资料库、导出一致），没有或没定稿的为空字符串。不是按句合并的，是原始的字幕行（与 api.md 4.4 的时间线不同）。`offset`：原样带回；`total`：一共几行（同上一个接口的 `lines`）。
- **影响**：无（不另记操作记录）。
- **错误**：`not_found`（不存在或编号超过 40 字）、`request.invalid`（`offset` 小于 0 或不是整数）、后台登录类。
- **规则出处**：F18.3 Q11（每次读多少行）。
- **示例**（模拟环境，`tests/test_admin_content.py::test_view_logs_once_and_does_not_count_as_load`）：查询 `?offset=2` → 200 `{"lines": [{"end_ms": 11000, "source_text": "no translation yet", "start_ms": 9000, "target_text": ""}], "offset": 2, "total": 3}`；错误示例（`admin.forbidden`、`admin.session_expired`、`not_found`）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）。

#### `POST /admin/content/delete` 真的删除几份字幕

- **调用方与权限**：视频页每一份旁边和字幕页的“删除”（一份）；“平台公共字幕”页签勾选几个视频批量删除（发勾选时看到的那几份平台公共字幕的编号）；都先弹确认框。菜单 `content`。
- **输入**：`ids`：字幕编号，1–1000 个，每个最多 40 字（格式不对回答 `request.invalid`，`details.fields`）；去掉空字符串和重复后，一个都没有或超过 `admin_content_delete_max`（200）份 → `request.invalid`，`details.field` 为 `ids`。
- **输出**：`deleted`：删掉了几份；`missing`：请求里有、但已经不存在的份数（跳过，不算错，Q6）。
- **影响**（整个请求一次数据库操作：要么全部完成，要么什么都不变；D10）：
  - **真的删除，不转平台公共**（与用户自己删除不同，api.md 4.9 第 4 步）：按编号顺序逐份处理：
    1. 先停这份字幕进行中的任务、删掉它的全部任务：与 api.md 4.9 第 1–3 步相同（转为 `cancelled`，发 `job.state`、`job.cancelled`；临时声音在提交成功后删）。
    2. 删掉这份字幕：字幕行、改译文记录、术语表、识别段、所有者和拿到共享的人的资料库各项、共享授权随之删除。被删的是别人共享给某人的字幕时，那人资料库里的这一项也没有了。
    3. 记一条操作记录 `content_delete`（7.3 开头）。
  - 全部处理完以后，这几份用的原文轨道没有别的字幕在用就一起删掉（与用户删除同一处 `drop_unused_tracks`，api.md 4.9 第 5 步；ISS-210、PLAN-031-v1 Q2）。
  - 不写任何用户的安全记录、不发邮件。用量记录保留在账户上（同 api.md 4.9 第 3 步）。
  - 锁的顺序（`delete_versions`）：先锁所有者自己资料库里指向这几份的各项（按编号，与用户删除相同），再逐份锁任务、锁字幕，锁住字幕后才锁拿到共享的人的资料库各项和授权（与整理共享同一方向）。等锁期间这份已被别处删掉的跳过、算进 `missing`。与 api.md 4.9 不同，这里遇到数据库互等**不自动重做**，回答 `internal`（7.11 第 5 条）。
- **重复调用**：第二次全部已不存在 → `not_found`；部分已不存在 → 照常删其余的，`missing` 是已不存在的份数。
- **错误**：`request.invalid`（见输入）、`not_found`（请求里的都已不存在，什么都没改）、后台登录类。
- **规则出处**：F18.3 D10（真正删除）、Q5（原文没人用就删）、Q6（部分不存在照常删）；ISS-210（PLAN-031-v1）。
- **示例**（模拟环境，`tests/test_admin_content.py::test_admin_and_owner_delete_at_once`）：请求 `{"ids": ["sub_示例1"]}` → 200 `{"deleted": 1, "missing": 0}`；错误示例（`admin.forbidden`、`admin.session_expired`、`not_found`、`request.csrf_failed`：带用户网站的 Cookie、`request.invalid`：`ids` 为空）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）；2026-12-12 7.11 第 5 条按实测改正（ISS-233，PLAN-035-v1）。

### 7.4 模型管理

管理的是“用户设置页的模型下拉里列什么”（`model_options` 表；F18.4，PLAN-010-v1-F18.4）。用户网站从 `GET /model-options`（api.md 5.5）读显示中的。规则（`vco/app/admin_models.py`、`vco/domain/models_catalog.py`）：

- **只决定下拉里列什么**：用户保存模型配置时不检查名称在不在清单里；停用的模型，已经配置了的人照常能用。
- **分组**：按用途（`translation` 翻译 / `asr` 识别）和服务类型分组，组内按 `position` 排。一组最多一个默认（设新默认时取消这一组原来的默认；数据库另有唯一索引兜底，万一撞上回答 `admin.model_taken`，不回答 `internal`）。
- **能加模型的服务类型**（`addable`）：这个用途列出的服务类型里去掉 `whisperx`。新增一种服务类型要先写调用代码（Q1），后台加不了。
- **WhisperX（自建）那一行**（`locked` 为 `true`）：只用来让“WhisperX（自建）”出现在识别的服务类型里，不能编辑、不能停用（`admin.model_locked`，Q7），也不能再加一行 `whisperx`。
- **一个模型**（`ModelOptionOut`，各接口的回答）：`id`（`mop_` 开头）、`purpose`、`protocol`、`model`、`endpoint`（为 `null` 时用户选它就用这个服务类型的官方地址）、`tag`（`recommended` 推荐 / `usable` 可用 / `null`）、`hint_zh`、`hint_en`、`hint_ja`（各语言的提示，没填为 `null`）、`position`、`is_default`、`enabled`（在用户设置页显示）、`locked`、`version`（每次改动 +1）、`updated_at`。
- **输入的检查**（新增、编辑相同，`details.field` 写哪一项不对，都是 `request.invalid`）：
  - `protocol`：必须是这个用途能加模型的服务类型 → 否则 `field` 为 `protocol`。
  - `model`：去掉首尾空白后 1–80 个字，只能用英文字母、数字和 `.`、`_`、`:`、`-` → `model`。
  - `endpoint`：不填或只有空白 → 存为 `null`；填了先整理成规范写法（与用户保存配置时同一个函数 `normalize_endpoint`，api.md 5.3：协议和主机小写，去掉默认端口、末尾斜杠；只认 http / https，不能带账号密码、查询参数和 `#` 后面的部分），并且必须是 `https://` → 否则 `endpoint`。只整理写法，不查域名、不查是不是公网地址（用户选了它保存配置时才查，api.md 5.4 第 2 步）。
  - `hint_zh` / `hint_en` / `hint_ja`：去掉首尾空白后最多 300 个字 → 对应的那一项；空的存为 `null`。
  - `is_default` 为 `true`、`enabled` 为 `false`，并且这一行原来不是这一组的默认 → `is_default`（不显示的模型不能新设为默认，否则会悄悄取消原来显示中的默认；用户 2026-10-22 决定）。原来就是默认的照常能保存。
  - 接口定义本身的上限（`protocol` 最多 32 字、`model` 最多 200 字、`endpoint` 1024 字、提示 2000 字）先于上面检查，超了回答 `details.fields`。
- **服务地址只有超级管理员能填或改**（PLAN-015-v1-C2 Q7：用户在设置页选这个模型时地址自动填入，他的密钥会发往那里）：其他管理员新建时地址只能留空，编辑时地址不能变（库里原有的地址按整理后的写法比较，原样带回不算改）。违反时撤回、只提交一条操作记录 `model_save`（结果 `denied_super`，对象名称“服务类型 / 模型名”）后回答 `admin.super_only`（做法同 api.md 6.3 的被拒绝记录）。
- **排队与版本号**：所有修改先拿同一把数据库锁（`pg_advisory_xact_lock`），一个一个做；编辑、停用 / 启用、调顺序还要带上看到的 `version`，和数据库里的不一样 → `admin.conflict`（不悄悄覆盖）。
- **同名**：同一用途、同一服务类型下已有这个模型名（不分大小写）→ `admin.model_taken`；不同服务类型可以同名。

**操作记录**（成功时；对象 `model`：编号，名称“服务类型 / 模型名”）：

| 动作 | 什么时候 | 结果 |
| --- | --- | --- |
| `model_save` | 新增、编辑、启用 | `ok`；填改服务地址被拒绝时 `denied_super` |
| `model_disable` | 停用；编辑时把“在用户设置页显示”取消（按实际效果记，用户 2026-10-22 决定） | `ok` |
| `model_move` | 上移 / 下移 | `ok` |

#### `GET /admin/models` 可选模型清单

- **调用方与权限**：模型管理页。菜单 `models`。
- **输入**：无。
- **输出**：
  - `items`：全部模型（含停用的），按用途、服务类型、`position`、编号排；每项见上。
  - `protocols`：每个用途能选的服务类型（顺序即用户设置页的顺序，7.2）；`endpoints`：各服务类型的官方地址（7.2）；`addable`：每个用途能加模型的服务类型。
  - `model_pattern`（模型名格式，正则）、`model_max_len`（80）、`hint_max_len`（300）：网站做即时提示用，与后端同一处定义。
  - `user_settings_url`：用户网站设置页的地址（`web_origin` + `/settings/translation`），网站“查看效果”链接用。
- **影响**：无。
- **错误**：后台登录类。
- **规则出处**：F18.4（PLAN-010-v1-F18.4）。
- **示例**（模拟环境，`tests/test_admin_models.py::test_admin_list_has_rules_for_the_page`）：→ 200 `{"addable": {"asr": ["openai_compatible"], "translation": ["openai_compatible", "gemini", …]}, "endpoints": {"anthropic": "https://api.anthropic.com", "gemini": "https://generativelanguage.googleapis.com", "openai_compatible": "https://api.openai.com/v1", "whisperx": ""}, "hint_max_len": 300, "items": [{"enabled": true, "endpoint": null, "hint_zh": "实测可用于字幕，每段约 1–2 秒，比推荐的慢一些；使用 OpenAI 的 API Key。", "id": "mop_seed31", "is_default": true, "locked": false, "model": "whisper-1", "position": 0, "protocol": "openai_compatible", "purpose": "asr", "tag": "usable", "version": 1, …}, …], "model_max_len": 80, "model_pattern": "^[A-Za-z0-9._:-]+$", "protocols": {"asr": ["openai_compatible", "whisperx"], …}, …}`；错误示例见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）。

#### `POST /admin/models` 新增一个模型

- **调用方与权限**：模型管理页“新增模型”。菜单 `models`；带服务地址的只有超级管理员。
- **输入**：`purpose`（`translation` / `asr`）、`protocol`、`model`、`endpoint`（可不填）、`tag`（可不填）、`hint_zh` / `hint_en` / `hint_ja`（可不填）、`is_default`（默认 `false`）、`enabled`（默认 `true`）。检查见 7.4 开头。
- **输出**：新增的这一个模型（7.4 开头）。
- **影响**：排在这一组最后；`is_default` 为 `true` 时取消这一组原来的默认；记一条操作记录 `model_save`。用户设置页下一次读清单就能看到（显示中的）。
- **检查先后**：输入格式 → 7.4 开头的各项检查 → 服务地址的权限（拒绝时记录）→ 排队 → 同名。
- **错误**：`request.invalid`、`admin.super_only`、`admin.model_taken`、后台登录类。
- **规则出处**：F18.4；PLAN-015-v1-C2 Q7（服务地址只有超级管理员）。
- **示例**（模拟环境，`tests/test_admin_models.py::test_duplicate_in_same_type_ignores_case_but_other_type_is_allowed`）：请求 `{"enabled": true, "endpoint": "", "hint_en": "", "hint_ja": "", "hint_zh": "", "is_default": false, "model": "gpt-4o", "protocol": "gemini", "purpose": "translation", "tag": null}` → 200 `{"enabled": true, "endpoint": null, "hint_en": null, "hint_ja": null, "hint_zh": null, "id": "mop_示例1", "is_default": false, "locked": false, "model": "gpt-4o", "position": 3, "protocol": "gemini", "purpose": "translation", "tag": null, "updated_at": "2026-11-15T01:41:47.237281+09:00", "version": 1}`；错误示例（`admin.forbidden`、`admin.model_taken`：同一服务类型已有 `gpt-4o` 时加 `GPT-4O`、`admin.session_expired` 等）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）；2026-12-16 7.4“接口定义本身的上限”补上 `protocol` 32 字（ISS-247，PLAN-044-v1）。

#### `PUT /admin/models/{option_id}` 编辑一个模型

- **调用方与权限**：模型管理页的编辑框。菜单 `models`；改服务地址的只有超级管理员。
- **输入**：地址里的 `option_id`；请求体同新增，另加 `version`（看到的版本号）。`purpose` 必须照填，但不起作用：用途不能改，以原来的为准。
- **输出**：改后的这一个模型。
- **影响**：
  - 改名称、服务地址、标签、提示、默认、显示；`version` +1，`updated_at` 更新。
  - 换到别的服务类型时排到那一组最后；没换的位置不变。
  - `is_default` 为 `true` 时取消目标那一组原来的默认。
  - 操作记录：原来显示、这次改成不显示的记 `model_disable`，其余记 `model_save`。
- **检查先后**：输入格式 → 排队，找这一行（没有 → `not_found`）、核对版本号（`admin.conflict`）→ WhisperX 那一行 → 7.4 开头的各项检查 → 服务地址的权限（拒绝时记录）→ 默认与显示 → 同名。
- **错误**：`request.invalid`、`not_found`、`admin.conflict`、`admin.model_locked`、`admin.super_only`、`admin.model_taken`、后台登录类。
- **规则出处**：F18.4；PLAN-015-v1-C2 Q7。
- **示例**（模拟环境，`tests/test_admin_models.py::test_edit_moving_to_other_type_goes_to_end_and_keeps_purpose`）：地址 `/admin/models/mop_seed08`，请求 `{"enabled": true, "endpoint": "", "hint_en": "", "hint_ja": "", "hint_zh": "", "is_default": false, "model": "gpt-5", "protocol": "gemini", "purpose": "asr", "tag": null, "version": 1}` → 200 `{"enabled": true, "endpoint": null, "id": "mop_seed08", "is_default": false, "locked": false, "model": "gpt-5", "position": 3, "protocol": "gemini", "purpose": "translation", "tag": null, "version": 2, …}`（`purpose` 仍是原来的 `translation`）；错误示例（`admin.conflict`、`admin.forbidden`、`admin.model_locked` 等）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）；2026-12-16 7.4“接口定义本身的上限”补上 `protocol` 32 字（ISS-247，PLAN-044-v1）。

#### `POST /admin/models/{option_id}/enabled` 停用 / 启用

- **调用方与权限**：模型管理页每一行的开关。菜单 `models`。
- **输入**：地址里的 `option_id`；`enabled`（`true` 启用 / `false` 停用）、`version`。
- **输出**：改后的这一个模型。
- **影响**：改 `enabled`，`version` +1；记 `model_save`（启用）或 `model_disable`（停用）。和原来一样也照样 +1、照样记录。停用默认的那一行不取消它的默认：用户设置页只列显示中的，这一组就没有默认了；整组都停用时用户设置页这一组没有模型可选。
- **错误**：`request.invalid`、`not_found`、`admin.conflict`、`admin.model_locked`、后台登录类。
- **规则出处**：F18.4（Q7：WhisperX 那一行不能停用）。
- **示例**（模拟环境，`tests/test_admin_models.py::test_whole_group_disabled_leaves_group_empty_for_users`）：地址 `/admin/models/mop_seed15/enabled`，请求 `{"enabled": false, "version": 1}` → 200 `{"enabled": false, "id": "mop_seed15", "is_default": true, "model": "gemini-3.8-flash", "protocol": "gemini", "purpose": "translation", "version": 2, …}`；错误示例（`admin.conflict`、`admin.forbidden`、`admin.model_locked`、`admin.session_expired`、`not_found`、`request.invalid`）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）。

#### `POST /admin/models/{option_id}/move` 上移 / 下移一位

- **调用方与权限**：模型管理页每一行的上移、下移按钮。菜单 `models`。
- **输入**：地址里的 `option_id`；`direction`（`-1` 上移 / `1` 下移）、`version`（这一行看到的版本号）、`neighbor_id` 和 `neighbor_version`（页面上它要换位置的那个邻居及其版本号）。
- **输出**：`items`：这一组（同一用途、同一服务类型）调整后的全部模型，按新顺序。
- **影响**：与同一组里相邻的一行交换位置；顺带把这一组的位置号整理成 0、1、2…（以前有并列的也能换）；这一行和那个邻居的 `version` 各 +1（组里其余行只改位置号，版本号不变）；记一条 `model_move`（对象是这一行）。
- **检查先后**：输入格式 → 排队，找这一行、核对版本号 → 已经在最上面还上移、在最下面还下移 → `request.invalid`（`details.field` 为 `direction`）→ 邻居不是页面上看到的那个或版本号变了（别人先调过顺序）→ `admin.conflict`。WhisperX 那一行也能调顺序。
- **错误**：`request.invalid`、`not_found`、`admin.conflict`、后台登录类。
- **规则出处**：F18.4（Q4：调顺序也记操作记录）。
- **示例**（模拟环境，`tests/test_admin_models.py::test_move_swaps_with_neighbor_and_users_see_new_order`）：地址 `/admin/models/mop_seed03/move`，请求 `{"direction": -1, "neighbor_id": "mop_seed02", "neighbor_version": 1, "version": 1}` → 200 `{"items": [{"id": "mop_seed01", "model": "gpt-4", "position": 0, "version": 1, …}, {"id": "mop_seed03", "model": "gpt-4o", "position": 1, "version": 2, …}, …]}`（`items` 共 14 项）；错误示例（`admin.conflict`：邻居已变、`admin.forbidden` 等）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）。

### 7.5 用量与费用

**三类费用**（`vco/app/usage.py` 的 `kind_of`，DEC-011 ②，PLAN-015-v1-A3b；只在这里定义，字幕详情“用了多少”（api.md 4.5）、后台用户管理（api.md 6.10）、本节用量报表、数据看板都用它）。每次调用翻译或识别都记一条用量记录，结果 `outcome` 有三种：

| 类 | 哪些调用 | 怎么算 |
| --- | --- | --- |
| 已确认收费 | 结果 `ok`（含自建服务成功的） | 进次数、用量（token、声音时长）和参考费用 |
| 可能收费 | 结果 `unknown`（请求已发给服务商、没拿到完整回答），并且不是自建服务 | 不进参考费用；单独给次数、能算出的约数金额，以及算不出金额的次数（没记下用量 `no_usage`、没有参考价格 `no_price`） |
| 确认未收费 | 结果 `error`，或自建服务结果 `unknown` | 只给次数 |

- 只算用量记录里用途是 `translate`、`asr` 的；测试连接不算。
- **参考费用**（美元）逐条按调用当天（UTC 日期）那一段价格算再加总（价格表见 7.6；算法在 `vco/domain/pricing.py`，见 [modules.md](modules.md) 1.11）：翻译按输入、输出每百万 token 的价格；识别按每分钟的价格，每次不足“最少几秒”的按最少几秒算。只认官方地址：调用的地址域名不是价格表里这个服务商的地址，就没有参考价格（同名模型经别的地址调用也一样，F10.9 Q3）。自建服务（WhisperX）算 0 元，不算“没有价格”（ISS-158，PLAN-015-v1-C3 Q7）。
- 费用每次查看时按**当时的价格表**算：改价格只影响今天起的调用（以前的段保留）；但新增一个价格时以前的调用也按它算，删除一个价格后以前的调用也变成没有价格（7.6）。汇率没有历史，改了以后所有换算都按新汇率。
- 删除账户时这个人的用量记录随账户删除，不在任何汇总里。

#### `GET /admin/usage/report` 用量与参考费用

- **调用方与权限**：用量与费用页的“用量”部分（选 7 / 30 / 90 天和按天 / 按用户 / 按模型；按用户时翻页）。菜单 `usage`。
- **输入**（查询参数，都可不填）：`days`（只能是 7、30、90，默认 30；其他数回答 `request.invalid`，`details.field` 为 `days`）、`by`（`day` 默认 / `user` / `model`）、`page`（从 1 起，默认 1；小于 1 的不论按什么汇总都回答 `request.invalid`，`details.fields`；只在按用户时翻页，超过总页数时按最后一页回答）。
- **范围**：统计时区（`stats_timezone`）里最近 `days` 天，含今天：从第一天 0 点起的全部调用。
- **输出**：
  - `days`、`by`：原样带回；`first_day`、`last_day`：范围的第一天、今天（统计时区的日期）；`stats_timezone`。
  - `usd_to_cny`：价格表里的人民币汇率（没有为 0，网站显示人民币参考）；`rates_date`：汇率日期。
  - `total`：合计。`calls`（已确认收费的次数）、`tokens_in`、`tokens_out`、`audio_ms`（只算已确认收费的）、`usd`（其中有参考价格的部分合计；一个都没有为 `null`；自建服务算 0）、`has_unpriced`（有已确认收费的调用没有参考价格，不计入 `usd`）、`maybe`（可能收费：`calls`、`usd`、`no_usage`、`no_price`，同 api.md 6.10 的 `month_maybe`）、`free`（确认未收费的次数）。
  - `rows`：每一行的字段同 `total`，再加：`key`、`label`、`purpose`、`model`、`provider`、`host`、`self_hosted`。
    - 按天：范围内每一天一行，新的在前，没有调用的天也列出（全是 0）；`key`、`label` 都是日期；后几项为 `null` / `false`。
    - 按用户：每个有调用的用户一行；`key` 是用户编号，`label` 是邮箱（找不到用编号）；每页 15 行。
    - 按模型：按“用途 + 地址域名 + 模型名（不分大小写）+ 是不是自建”分行；`label` 和 `model` 是记下的模型名（没记下时 `label` 为 `""`、`model` 为 `null`），`purpose`（`translate` / `asr`）、`host`（调用的地址域名，同名模型走不同地址时能分清）、`provider`（有参考价格时是服务商名称，否则 `null`）、`self_hosted`。全部列出，不分页。
    - 按用户、按模型的排序：已确认收费的次数多的在前；都是 0 的（只有可能收费或未收费的）排后面，按这两类次数合计多的在前；再按 `key`（A3b 用户决定）。
  - `page`、`pages`：实际回答的页和总页数（按天、按模型总是 1、1）；`row_count`：一共几行（按天是天数）。
- **影响**：无。不调用模型，不联网。
- **错误**：`request.invalid`、后台登录类。
- **规则出处**：F18.5（PLAN-010-v1-F18.5，原型 A8）；PLAN-015-v1-A3b（三类费用）；F18.2 T1（统计时区）。
- **示例**（模拟环境，`tests/test_admin_usage.py::test_c3_self_hosted_costs_zero_not_unpriced`）：查询 `?by=user&days=30&page=1` → 200 `{"by": "user", "days": 30, "first_day": "2026-09-23", "last_day": "2026-10-22", "page": 1, "pages": 1, "rates_date": "2026-10-14", "row_count": 1, "rows": [{"audio_ms": 60000, "calls": 1, "free": 0, "has_unpriced": false, "host": null, "key": "usr_示例1", "label": "user1@example.com", "maybe": {"calls": 0, "no_price": 0, "no_usage": 0, "usd": null}, "model": null, "provider": null, "purpose": null, "self_hosted": false, "tokens_in": 0, "tokens_out": 0, "usd": 0}], "stats_timezone": "Asia/Shanghai", "total": {…同一行的合计…}, "usd_to_cny": 6.6927}`（自建服务的识别算 0 元）；错误示例（`admin.forbidden`、`admin.session_expired`、`request.csrf_failed`、`request.invalid`）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）；2026-12-20 按代码改准：`page` 小于 1 时不论按什么汇总都回答 `request.invalid`；按模型没记下模型名时 `label` 为 `""`、`model` 为 `null`（ISS-260，PLAN-052-v1）。

### 7.6 价格表

参考价格表存在数据库（`price_providers` 服务商、`prices` 每个模型的价格、`price_periods` 各段价格、`pricing_settings` 汇率与版本号；F18.5 起，迁移 `a3c5e7f9b1d4` 原样导入改动前的 `pricing.json`）。算费用的地方每次都从数据库读（`vco/app/prices.py` 的 `table`），后台改了马上生效。规则：

- **服务商**：只能在已有的服务商下加价格（Q6），后台不能加服务商。每个服务商记着它认的地址域名（查价按“用途 + 地址域名 + 模型名”，回答里不给）和官网价格页。有读法的（OpenAI、Google、Anthropic、Groq，`vco/adapters/price_pages.py` 的 `READERS`）能从官网获取，其余只能手填。
- **分段**：每个价格有一段或几段，每段有起始日期（UTC 日期）；最早一段没有起始日期。“现在”是今天在用的那一段，“已排定”是起始日期在今天以后的第一段（官网写了“某日起”的新价格时才有，Q5）。
- **改价格从今天（UTC 日期）起生效**，以前的调用仍按旧价（Q1）：今天已有一段就改这一段，否则加一段“今天起”。“每次最少按几秒”不给就沿用现在这一段的。
- **来源**：每段记 `official`（从官网获取后保存的）或 `manual`（手动编辑、新增的）。
- **排队与版本号**：所有修改先拿同一把数据库锁，再核对整张价格表的版本号 `version`（回答里有），和数据库里的不一样 → `admin.conflict`；成功后版本号 +1。从官网获取不改版本号。
- **填的价格**：不小于 0、不超过 100000 的数字；翻译要输入、输出两个价格（`usd_in`、`usd_out`，每百万 token），识别要每分钟价格（`usd_minute`），另一种的几项不看。识别的“每次最少按几秒”（`min_seconds`）0–3600；翻译没有这一项（给了也不看）。不对时回答 `request.invalid`，`details.field` 是那一项（已排定新价格的几项前面加 `next_`）。

**价格表的回答**（`PriceTable`；改汇率、保存所选、新增、编辑、删除都回答改后的整张表）：
- `version`：价格表的版本号。
- `rates`：`usd_to`（1 美元 = 多少，只给 `CNY`、`JPY`）、`date`（汇率日期）、`source`（汇率来源网址；后台手动改过为 `null`）。
- `providers`：服务商，按后台排的顺序、名称。每个 `id`、`name`、`source_url`（官网价格页）、`fetchable`（能不能从官网获取）、`prices`（这个服务商的价格，按后台排的顺序、加入先后、模型名；没有任何一段的不列出）。每个价格 `id`（`prc_` 开头）、`purpose`（`translate` / `asr`）、`model`、`current`（现在这一段：`usd_in`、`usd_out`、`usd_minute`、`min_seconds`、`start`（最早一段为 `null`）、`source`、`updated_at`）、`next`（已排定的一段：`usd_in`、`usd_out`、`usd_minute`、`start`；没有为 `null`）。

**操作记录**（成功时；对象 `price`：价格编号，名称“服务商 / 模型名”）：

| 动作 | 什么时候 |
| --- | --- |
| `price_save` | 编辑 |
| `price_add`、`price_delete` | 新增、删除（Q3） |
| `rate_save` | 改汇率（Q2；对象类型 `pricing`，没有编号，名称如 `CNY 7.1 · JPY 150.5`） |
| `price_fetch` | 保存从官网获取的价格，每个模型一条（审查低-4，用户 2026-10-22 决定） |

#### `GET /admin/prices` 价格表

- **调用方与权限**：用量与费用页的“价格表”部分。菜单 `usage`。
- **输入**：无。
- **输出**：价格表（见上），再加网站做即时提示用的 `model_pattern`、`model_max_len`（模型名规则，与模型管理同一处，7.2）、`price_max`（100000）、`min_seconds_max`（3600）。
- **影响**：无。
- **错误**：后台登录类。
- **规则出处**：F18.5。
- **示例**（模拟环境，`tests/test_admin_cross.py::test_single_menu_admins`）：→ 200 `{"min_seconds_max": 3600, "model_max_len": 80, "model_pattern": "^[A-Za-z0-9._:-]+$", "price_max": 100000, "providers": [{"fetchable": true, "id": "ppr_openai", "name": "OpenAI", "prices": [{"current": {"min_seconds": 0, "source": "official", "start": null, "updated_at": "2026-10-18T09:00:00+09:00", "usd_in": 30, "usd_minute": null, "usd_out": 60}, "id": "prc_seed01", "model": "gpt-4", "next": null, "purpose": "translate"}, …], "source_url": "https://developers.openai.com/api/docs/pricing"}, …], "rates": {…}, "version": 1}`（`providers` 共 4 项）；错误示例（`admin.forbidden`、`admin.session_expired`）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）。

#### `PUT /admin/prices/rates` 改汇率

- **调用方与权限**：价格表的“改汇率”。菜单 `usage`。
- **输入**：`cny`、`jpy`（1 美元 = 多少，都要大于 0、不超过 100000；不对时 `details.field` 为 `rate_CNY` / `rate_JPY`，和输入的名字不同，网站按这两个名字对应输入框）、`date`（汇率日期，不能晚于今天（UTC 日期），否则 `details.field` 为 `rates_date`）、`version`。
- **输出**：改后的价格表。
- **影响**：改人民币、日元汇率和汇率日期，来源改为手动（`rates.source` 为 `null`）；版本号 +1；记 `rate_save`。之后所有显示人民币、日元的地方（字幕详情的参考花费、后台用户管理和用量报表的人民币参考）都按新汇率，包括以前的调用。
- **检查先后**：输入格式 → 汇率、日期 → 排队、版本号。
- **错误**：`request.invalid`、`admin.conflict`、后台登录类。
- **规则出处**：F18.5 Q2。
- **示例**（模拟环境，`tests/test_admin_usage.py::test_save_rates_used_everywhere`）：请求 `{"cny": 7.1, "date": "2026-10-21", "jpy": 150.5, "version": 1}` → 200 改后的价格表（同 `GET /admin/prices` 的价格表部分）；错误示例（`admin.conflict`、`admin.forbidden`、`admin.session_expired`、`request.invalid`：缺 `version`、`cny`）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）。

#### `POST /admin/prices/fetch` 从官网获取并对比（不保存）

- **调用方与权限**：价格表的“从官网更新”（之后弹出对比结果，勾选后调 `/admin/prices/apply`）。菜单 `usage`。
- **输入**：无（请求体为空）。
- **做什么**：先读出价格表，结束数据库事务（读官网的过程中不占着数据库连接），再同时读每个有读法、有价格的服务商的官网价格页（`price_pages.fetch`：从开始到读完含跳转最多 `price_fetch_timeout_s` 秒；只跟随同一网站、同样协议的跳转，最多 3 次；超过 `price_fetch_max_bytes` 不读完；开发和测试可改读本机假页面，见 7.2），按各家固定的读法（不用模型猜）找出每个模型的价格，和现在的比较（6 位有效数字）。
- **输出**：
  - `rows`：**只列有变化的**模型。每项 `price_id`、`provider`、`purpose`、`model`、`now`（现在这一段的 `usd_in`、`usd_out`、`usd_minute`）、`official`（官网上的）、`next_now`（已排定的一段，没有为 `null`）、`next_official`（翻译价格：官网写了“某日起”的新价格、日期在今天以后，并且和已排定的那段不一样时才有）、`odd`（官网为 0、现在的价格为 0，或两者相差超过 10 倍：不能勾选，要到官网核对后手动编辑）。
  - `unchanged`：没变化的模型数；`not_found`：这一家读到了、要找的模型找到了一部分时，没找到的那几个（`provider`、`model`，Q4）；`failed`：没读到的服务商名称（打不开、超时、太大、跳到别的网站，或要找的模型一个都没找到，多半是改版了；这时那些模型不列进 `not_found`）；`all_failed`：要读的服务商全部没读到。
  - `version`：读出时的价格表版本号；`token`：保存所选时原样带回的凭证（对比结果加签名，`price_fetch_token_ttl_s` 内有效；内容只是编码没有加密，里面是版本号、到期时间和每个有变化的模型的官网价格）。
- **影响**：不改数据库、不记操作记录。会访问外部网站（各家官网价格页，带 `user-agent: Mozilla/5.0 (compatible; VCO-price-check/1.0)`）。读官网期间这个请求一直占着一个数据库名额（api.md 1.1，每个后端进程 `api_db_slots` 个），最长约 `price_fetch_timeout_s`（不像测试连接那样暂时还回，7.11 第 1 条）。
- **重复调用**：每次重新读官网；以前拿到的 `token` 到期前仍能用。
- **错误**：后台登录类。读官网失败不报错，记在 `failed`（例外：页面里的数据结构变得读法认不出时可能回答 `internal`，7.11 第 10 条）。
- **规则出处**：F18.5（D6：读出的只是“官网上写的”，存不存由管理员勾选；Q4、Q5；PLAN-010-v1 第四节：变化过大不能直接保存）。
- **示例**（模拟环境，`tests/test_admin_usage.py::test_partial_failure_and_not_found`）：→ 200 `{"all_failed": false, "failed": ["Groq"], "not_found": [{"model": "claude-opus-4-7", "provider": "Anthropic"}], "rows": [], "token": "<占位>", "unchanged": 31, "version": 1}`；错误示例（`admin.forbidden`、`admin.session_expired`）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）；2026-12-20 按代码改准：现在的价格为 0 也算 `odd`（连同 7.2 表）；要找的模型一个都没找到时整家进 `failed`、不进 `not_found`（ISS-260，PLAN-052-v1）。

#### `POST /admin/prices/apply` 保存勾选的官网价格

- **调用方与权限**：从官网获取的对比结果里勾选后点“保存所选”。菜单 `usage`。
- **输入**：`token`（`/admin/prices/fetch` 回答的，最多 200000 字）、`price_ids`（勾选的价格编号，最多 500 个）、`version`（价格表版本号）。只认凭证里的数：页面只回传勾了哪几个，防止被改成别的数却记成“官网”。
- **输出**：改后的价格表。
- **影响**：对每个勾选的模型：凭证里有“某日起”的新价格时，那一天已有一段就改，否则加一段（来源 `official`，“每次最少按几秒”沿用那天在用的一段）；现在的价格和凭证里的不一样时，按“从今天起生效”改（来源 `official`，“每次最少按几秒”不变）。版本号 +1；每个模型记一条 `price_fetch`。
- **检查先后**：输入格式 → 凭证的签名、能否解开、是否过期（`admin.price_fetch_expired`）→ `price_ids` 不能为空、不能重复（`request.invalid`，`details.field` 为 `price_ids`）→ 按勾选的先后逐个检查：不在凭证的对比结果里（`request.invalid`，`details.field` 为 `price_ids`）、标了 `odd`（`admin.price_odd`），先碰到哪个回答哪个 → 排队；请求里的版本号、凭证里的版本号都要等于现在的（获取后价格表被人改过 → `admin.conflict`）。
- **错误**：`request.invalid`、`admin.price_fetch_expired`、`admin.price_odd`、`admin.conflict`、后台登录类。
- **规则出处**：F18.5（D6；Plan 第三节：保存所选只认签名里的数）。
- **示例**（模拟环境，`tests/test_admin_usage.py::test_fetch_lists_changes_and_apply_saves_only_selected_as_official`）：请求 `{"price_ids": ["prc_seed12", "prc_seed33"], "token": "<占位>", "version": 1}` → 200 改后的价格表；错误示例（`admin.conflict`、`admin.price_fetch_expired`：改过的凭证、`admin.price_odd`、`request.invalid`：`price_ids` 重复，等）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）。

#### `POST /admin/prices` 新增一个模型的价格

- **调用方与权限**：价格表某个服务商下的“新增”。菜单 `usage`。
- **输入**：`provider_id`（服务商编号，最多 40 字）、`purpose`（`translate` / `asr`）、`model`（与模型管理同一规则：去掉首尾空白后 1–80 个字，英文字母、数字和 `.`、`_`、`:`、`-`；不对时 `details.field` 为 `model`；超过 200 字时接口定义先挡，回答 `details.fields`）、价格（见 7.6 开头）、`min_seconds`（识别，可不填，默认 0）、`version`。`provider_id` 超过 40 字、`purpose` 不是这两个值时，接口定义先挡，回答 `details.fields`。
- **输出**：改后的价格表。
- **影响**：在这个服务商下加一个价格，排在最后；只有一段，没有起始日期，来源 `manual`。所以**这个模型以前的调用也按这个价格算**。版本号 +1；记 `price_add`。
- **检查先后**：输入格式 → 模型名、价格、最少秒数 → 排队、版本号 → 服务商存在（否则 `request.invalid`，`details.field` 为 `provider_id`）→ 这个服务商下同一用途已有这个模型名（不分大小写）→ `admin.price_taken`。
- **错误**：`request.invalid`、`admin.conflict`、`admin.price_taken`、后台登录类。
- **规则出处**：F18.5 Q3（新增、删除）、Q6（只能在已有服务商下）。
- **示例**（模拟环境，`tests/test_admin_usage.py::test_add_price_prices_that_model_including_earlier_calls`）：请求 `{"model": " deepseek-chat ", "provider_id": "ppr_openai", "purpose": "translate", "usd_in": 0.5, "usd_out": 1, "version": 1}` → 200 改后的价格表（OpenAI 下多了 `deepseek-chat`）；错误示例（`admin.conflict`、`admin.price_taken`：已有 `gpt-5.4-mini` 时加 `GPT-5.4-MINI`、`request.invalid`：`model` 为空，等）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）；2026-12-20 补上 `provider_id`、`model` 的长度上限，以及这两项超长和 `purpose` 不对时由接口定义先挡、回答 `details.fields`（ISS-260，PLAN-052-v1）。

#### `PUT /admin/prices/{price_id}` 编辑一个价格

- **调用方与权限**：价格表每一行的“编辑”。菜单 `usage`。
- **输入**：地址里的 `price_id`；价格（见 7.6 开头）、`min_seconds`（识别；不填沿用现在的；网站在框里清空时发 0）、`next`（有已排定新价格时一起改它的价格，日期不改；它的 `min_seconds` 不看）、`version`。
- **输出**：改后的价格表。
- **影响**：
  - 现在的价格按“从今天起生效”改，来源 `manual`。**值没变也照样改**：今天还没有一段时会新加一段“今天起”、来源记为手动，“价格抄录日期”变成今天；网站编辑框预填的是 6 位有效数字，原来精度更高的价格点一次“保存”就会按取整后的数写回（7.11 第 2 条）。
  - 带了 `next`：已排定的那段价格和填的不一样（6 位有效数字）时才改，来源 `manual`；一样的不动（来源不改成手动；审查低-5）。
  - 版本号 +1；记 `price_save`。
- **检查先后**：输入格式 → 排队、版本号 → 价格存在（`not_found`）→ 价格、最少秒数 → 带了 `next` 但没有已排定的一段（`request.invalid`，`details.field` 为 `next`）→ `next` 的价格。
- **错误**：`request.invalid`、`admin.conflict`、`not_found`、后台登录类。
- **规则出处**：F18.5 Q1（从今天起生效）；审查低-8（识别的“每次最少按几秒”，用户 2026-10-22 决定加上）。
- **示例**（模拟环境，`tests/test_admin_usage.py::test_apply_after_someone_else_changed_prices_is_conflict`）：请求 `{"usd_minute": 0.007, "version": 1}` → 200 改后的价格表；错误示例（`admin.conflict`、`not_found`、`request.invalid`：缺 `version`，等）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）。

#### `DELETE /admin/prices/{price_id}` 删除一个价格

- **调用方与权限**：价格表每一行的“删除”（先弹确认框）。菜单 `usage`。
- **输入**：地址里的 `price_id`；查询参数 `version`（必填）。
- **输出**：改后的价格表。
- **影响**：删掉这个价格和它的各段价格。之后这个模型的调用（**包括以前的**）都没有参考价格，费用显示“没有价格”。版本号 +1；记 `price_delete`。
- **检查先后**：输入格式 → 排队、版本号 → 价格存在。
- **重复调用**：第二次版本号已变 → `admin.conflict`；带新版本号 → `not_found`。
- **错误**：`request.invalid`（没带 `version`）、`admin.conflict`、`not_found`、后台登录类。
- **规则出处**：F18.5 Q3。
- **示例**（模拟环境，`tests/test_admin_usage.py::test_delete_price_makes_calls_unpriced`）：查询 `?version=1` → 200 改后的价格表；错误示例（`admin.conflict`、`not_found`、`request.invalid`：没带 `version`，等）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）。

### 7.7 发信设置

发信设置决定注册成功通知信、找回密码邮件（api.md 第二节）和运行状态报警邮件（7.8）用哪个发信服务器（F18.6，PLAN-010-v1-F18.6）。规则（`vco/app/mail_settings.py`、`vco/domain/mail.py`；真正发信 `vco/app/mailer.py`，见 [modules.md](modules.md) 1.13）：

- **两个来源**：后台保存过就用后台的（`mail_settings` 表那一行，`source` 为 `admin`）；没保存过或改回了，就用服务器配置文件里的（`email_mode`、`smtp_host` 等设置，`source` 为 `env`；配置文件里没有加密方式这一项，按 STARTTLS）。每次发信都重新读，改了不用重启。
- **能不能发信**（`ready`，F04.9、F04.10、F18.6 共用）：方式是 `smtp`，并且服务器地址、端口、发件人都填了；后台保存的密码解不开（主密钥换了）也算不能发。服务器配置文件还可以是 `dev_outbox`（开发、测试用的本机收件箱，信写进数据库 `dev_outbox` 表；正式环境不允许，按 `off`）。
- **密码**：只存加密内容和掩码，接口从不返回原文；服务器配置文件里的密码不显示、不复制到后台。**改了服务器地址（不分大小写）、端口、加密方式或账号，就必须重新填密码**（Q2），保存和测试信都是。
- **告警邮件收件人**（`alert_to`，ISS-181 S4 修订 3）：只在后台设置（服务器配置文件里没有）；改回用服务器配置文件时保留。
- **排队与版本号**：保存、改回先拿同一把数据库锁，再核对版本号 `version`（新装后为 1：建表时就有这一行；只有这一行不存在时——测试清空数据后——按 0，保存时补建），不一样 → `admin.conflict`；成功后 +1。发测试信只记“上次测试”，不改版本号。
- **公共实例上的发信服务器检查**（PLAN-015-v1-C2 Q8）：设置 `public_instance` 为 `true` 时，后台填的服务器地址（保存、发测试信时）解析出的地址只要有一个是内网或本机（与模型服务地址同一判断），就回答 `admin.mail_host_blocked`，不连接；放行名单 `mail_host_allowlist` 里的服务器名、服务器配置文件里的设置不检查。**这一步会在请求里查域名**；域名现在查不到时不拦（发信时还会再查，查不到按“找不到服务器”）。

**发信设置的回答**（`MailSettingsOut`；查看、保存、改回都回答它）：

| 字段 | 含义 |
| --- | --- |
| `source` | `admin` 后台设置 / `env` 服务器配置文件 |
| `status` | `ok` 能发信 / `off` 不发信 / `incomplete` 选了 SMTP 但没填全 / `dev_outbox` 本机测试收件箱 / `password_unreadable` 后台保存的密码解不开 |
| `mode` | `smtp` / `off`；服务器配置文件是本机测试收件箱时为 `null`（两种都不选中，Q4） |
| `host`、`port`、`security`、`username`、`from_addr`、`register_notice` | 现在用的那一份设置（来源见 `source`）。`register_notice`：注册成功后发不发通知信 |
| `password_mask` | 后台保存的密码的掩码；没保存、或来源是服务器配置文件时为 `null` |
| `alert_to` | 告警邮件收件人（小写） |
| `last_test` | 上次测试信：`ok`、`at`；没发过为 `null`。改回用服务器配置文件时保留 |
| `version` | 版本号 |
| `rules` | 网站做即时提示用（与后端同一处定义，7.2）：`modes`、`securities`、`host_max`、`user_max`、`password_max`、`from_max`、`port_min`、`port_max`、`alert_to_max` |

**输入的检查**（保存和测试信相同，`request.invalid`，`details.field` 写哪一项）：
- `mode`：`smtp` / `off`。
- `host`：去掉首尾空白；选 SMTP 或填了时，必须是域名或 IP（不能有空格、`/`、`?`、`#`、`@`，最多 255 字，域名每一段 1–63 个字、能转成国际化域名编码）。选 `off` 时可以空着。
- `port`：1–65535（默认 587）。`security`：`starttls`（默认）/ `ssl` / `none`。
- `username`：去掉首尾空白，最多 255 字，只能是英文字母、数字和键盘符号（不能有空格；SMTP 登录按 ASCII 发送）。
- `password`：可不填（不改，沿用已保存的）；填了最多 255 字，只能是英文字母、数字、键盘符号和空格。
- `from_addr`：去掉首尾空白，最多 320 字；选 SMTP 或填了时，要能读出一个合法的邮箱地址（`VCO <no-reply@example.com>` 或直接写地址），不能有换行等控制字符。
- `alert_to`（只有保存时起作用；不带 = 不改）：最多 100 项、每项最多 1024 字（接口定义）；去掉首尾空白、改成小写，空的跳过，重复的只留一个（保持先后）；每个都要是合法的邮箱地址（最多 320 字），不对时 `details` 另带 `value`（是哪一个）；超过 `ops_alert_to_max`（10）个时 `details` 为 `{"field": "alert_to", "reason": "too_many", "max": 10}`。
- 接口定义先挡、回答 `details.fields`（列表）的：`mode`、`security` 不是列出的值，`port` 不是整数，各项文字超过 1024 字，`alert_to` 超过 100 项。所以上面 `mode`、`security` 两项从接口走不到（7.11 第 7 条）；`port` 不在 1–65535 时是 `details.field` 为 `port`。

**用哪个密码**（`_password_for`）：填了就用填的；没填时，只有后台已经保存过密码，并且服务器地址、端口、加密方式、账号都和已保存的一样（地址不分大小写），而且能解开，才沿用。拿不到而又需要（方式 `smtp` 并且填了账号）→ `admin.mail_password_required`，`details` 为 `{"field": "password", "reason": "changed"}`（改了上面几项）或 `"missing"`（还没保存过密码，或已保存的密码解不开）。

**操作记录**（不写密码）：

| 动作 | 什么时候 | 对象 | 结果 |
| --- | --- | --- | --- |
| `config_save` | 保存 | 类型 `mail`，编号 `off`（不发信）/ `smtp_pw`（SMTP，这次填了密码）/ `smtp`（SMTP，没填密码），名称“服务器:端口”（不发信时为空） | `ok` |
| `config_reset` | 改回用服务器配置文件 | 类型 `mail`，编号 `reset` | `ok` |
| `config_test` | 发测试信（发出去或没发出去都记） | 类型 `mail_test`，名称是收件邮箱 | `ok` / `failed` |

后台网站的操作记录页按语言包写这几条的对象（api.md 6.9）。

#### `GET /admin/config/mail` 发信设置

- **调用方与权限**：配置管理页。菜单 `config`。
- **输入**：无。
- **输出**：发信设置（见上）。
- **影响**：无。会试着解开后台保存的密码（只为判断 `password_unreadable`，原文不留）。
- **错误**：后台登录类。
- **规则出处**：F18.6（Q4：本机测试收件箱时两种方式都不选中）；ISS-181 S4 修订 3（告警邮件收件人）。
- **示例**（模拟环境，`tests/test_iss181_s4_ops.py::test_mail_alert_to_rules`）：→ 200 `{"alert_to": ["user1@example.com", "user2@example.com"], "from_addr": "", "host": "", "last_test": null, "mode": "off", "password_mask": null, "port": 587, "register_notice": true, "rules": {"alert_to_max": 10, "from_max": 320, "host_max": 255, "modes": ["smtp", "off"], "password_max": 255, "port_max": 65535, "port_min": 1, "securities": ["starttls", "ssl", …], "user_max": 255}, "security": "starttls", "source": "admin", "status": "off", "username": "", "version": 1}`；错误示例（`admin.forbidden`、`admin.session_expired`）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）；2026-12-20 7.7 开头改准版本号：新装后为 1，不是 0（ISS-259，PLAN-052-v1）。

#### `PUT /admin/config/mail` 保存发信设置

- **调用方与权限**：配置管理页“保存”。菜单 `config`。
- **输入**：`mode`、`host`、`port`、`security`、`username`、`password`、`from_addr`、`register_notice`（默认 `true`）、`alert_to`（不带 = 不改）、`version`。检查见 7.7 开头。
- **输出**：保存后的发信设置。
- **影响**：
  - 以后发信都用后台的这一份（`source` 变为 `admin`）。
  - 密码：这次填了的，加密保存并更新掩码，方式 `off` 时也保存；但方式 `smtp` 而账号为空（不登录）时，填了的不保存，并清掉已保存的。没填时：服务器地址（不分大小写）、端口、加密方式、账号都和已保存的一样，并且已保存的能解开，就沿用、不动（方式 `smtp` 而账号为空时也一样）；否则，需要密码的（方式 `smtp` 并填了账号）回答 `admin.mail_password_required`（见上面“用哪个密码”），不需要的就清掉已保存的密码（改过这几项，或已保存的解不开）。
  - 带了 `alert_to` 就换成整理后的那几个。
  - 版本号 +1，记下改的时间和管理员账号；记 `config_save`。
- **检查先后**：输入格式 → 7.7 开头的各项检查 → 告警邮件收件人 → 公共实例上的发信服务器检查（会查域名）→ 排队、版本号 → 用哪个密码（`admin.mail_password_required`）。
- **错误**：`request.invalid`、`admin.mail_host_blocked`、`admin.conflict`、`admin.mail_password_required`、后台登录类。
- **规则出处**：F18.6（Q2 重新填密码）；PLAN-015-v1-C2 Q8（内网地址）；ISS-181 S4 修订 3。
- **示例**（模拟环境，`tests/test_iss181_s4_ops.py::test_mail_alert_to_rules`）：请求 `{"alert_to": ["user1@example.com", " user1@example.com ", …], "mode": "off", "register_notice": true, "version": 0}`（`alert_to` 共 4 项）→ 200 `{"alert_to": ["user1@example.com", "user2@example.com"], "mode": "off", "source": "admin", "status": "off", "version": 1, …}`（测试清空了数据、还没有这一行，所以带 0；新装的实例第一次保存要带 `GET` 读出的版本号，一般是 1）；错误示例（`admin.conflict`、`admin.mail_host_blocked`：`10.1.2.3`、`admin.mail_password_required`：`reason` 为 `missing`、`request.invalid`：选 SMTP 而服务器地址为空，等）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）；2026-12-20 按代码改准：版本号新装后为 1，示例里的 0 加了说明（ISS-259）；`mode`、`security`、`port` 格式不对由接口定义先挡、回答 `details.fields`；密码什么时候保存、沿用、清掉（ISS-260）（PLAN-052-v1）。

#### `DELETE /admin/config/mail` 改回用服务器配置文件

- **调用方与权限**：配置管理页“改回用服务器配置文件”（先弹确认框）。菜单 `config`。
- **输入**：查询参数 `version`（必填）。
- **输出**：改回后的发信设置（`source` 为 `env`）。
- **影响**：后台保存的发信设置和密码一并删除（那一行留着，标为“未在后台设置”）；告警邮件收件人、上次测试保留；版本号 +1；记 `config_reset`。之后发信用服务器配置文件里的设置。
- **重复调用**：第二次版本号已变 → `admin.conflict`；带新版本号照常再做一次（版本号 +1、再记一条）。
- **错误**：`request.invalid`（没带 `version`）、`admin.conflict`、后台登录类。
- **规则出处**：F18.6 Q3。
- **示例**（模拟环境，`tests/test_iss181_s4_ops.py::test_mail_alert_to_rules`）：查询 `?version=2` → 200 `{"alert_to": ["user1@example.com", "user2@example.com"], "from_addr": "", "host": "", "last_test": null, "mode": null, "password_mask": null, "port": 587, "source": "env", "status": "dev_outbox", "version": 3, …}`（测试环境的服务器配置文件是本机测试收件箱）；错误示例（`admin.conflict`、`admin.forbidden`、`admin.session_expired`、`request.invalid`：没带 `version`）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）；2026-12-20 7.7 开头改准版本号：新装后为 1，不是 0（ISS-259，PLAN-052-v1）。

#### `POST /admin/config/mail/test` 发一封测试信

- **调用方与权限**：配置管理页“发测试信”。用页面上填的设置，没保存的也算；设置本身不保存。菜单 `config`。
- **输入**：同保存（不要 `version`；`alert_to` 不起作用），另加 `to`（收件邮箱，要是合法的邮箱地址，否则 `details.field` 为 `to`；超过 320 字时接口定义先挡，回答 `details.fields`）、`lang`（测试信的语言 `zh` 默认 / `en`，后台网站按管理员的界面语言）。方式必须是 `smtp`（否则 `details.field` 为 `mode`）。
- **输出**：`ok`（发出去了）；`reason`（没发出去的分类，`vco/domain/mail.py` 的 `REASONS`：`host_not_found` 找不到服务器、`refused` 拒绝连接、`timeout` 超时、`tls_failed` 加密连接失败（含证书无法验证）、`tls_unsupported` 服务器不支持 STARTTLS、`tls_required` 选了不加密而服务器要求先加密、`auth_failed` 账号或密码不对、`auth_required` 服务器要求登录、`sender_refused` 发件人被拒、`recipient_refused` 收件人被拒、`server_error` 服务器回答错误、`other` 其他；发出去了为 `null`；不转述服务器原文、不含密码）；`code`（SMTP 状态码，有的话）；`last_test`（这次的结果和时间）。
- **影响**：
  - 计一次测试信（按 UTC 整点分段：每个整点小时重新计，不是“过去 60 分钟”；`rate_limits` 表，键 `mail_test:<管理员编号>`，单独提交，失败的也算）；超过 `mail_test_per_admin_hour`（20）→ `admin.mail_test_limited`，`details.retry_after_s` 是离下一个整点还有几秒（Q5）。
  - 发信前先提交数据库事务（不占数据库连接），按填的设置连接发信服务器发一封（检查服务器证书；公共实例上、服务器名不在放行名单时，只连检查过的地址），每一步最多等 `smtp_timeout_s`（15 秒）。这期间这个请求仍占着一个数据库名额（api.md 1.1，7.11 第 1 条）。会访问外部的发信服务器。
  - 发完（不管成不成）再排队写“上次测试”（不改版本号），记一条 `config_test`（结果 `ok` / `failed`，名称是收件邮箱），随请求一起提交。
- **检查先后**：输入格式 → `to` → 7.7 开头的各项检查 → 方式必须是 `smtp` → 公共实例上的发信服务器检查（会查域名）→ 用哪个密码（`admin.mail_password_required`）→ 每小时次数。
- **错误**：`request.invalid`、`admin.mail_host_blocked`、`admin.mail_password_required`、`admin.mail_test_limited`、后台登录类。没发出去不算错误，回答 200、`ok` 为 `false`。
- **规则出处**：F18.6（Q1 检查证书、Q5 测试信上限）；PLAN-015-v1-C2 Q8；审查低-4（`tls_required`，用户 2026-10-23 选“加一种”）。
- **示例**（模拟环境，`tests/test_admin_config.py::test_certificate_checked_q1`）：请求 `{"from_addr": "VCO <user1@example.com>", "host": "localhost", "lang": "zh", "mode": "smtp", "password": "<占位>", "port": 18901, "register_notice": true, "security": "starttls", "to": "user2@example.com", "username": "vco-test"}` → 200 `{"code": null, "last_test": {"at": "2026-11-14T16:40:57.716039Z", "ok": true}, "ok": true, "reason": null}`；错误示例（`admin.mail_host_blocked`、`admin.mail_password_required`：`reason` 为 `changed`、`admin.mail_test_limited`：`retry_after_s` 1140、`request.invalid`：`to` 不对，等）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）；2026-12-20 按代码改准：`to` 超过 320 字、`mode` / `security` 格式不对由接口定义先挡、回答 `details.fields`；测试信按 UTC 整点计数；只在公共实例、服务器名不在放行名单时固定连检查过的地址（ISS-260，PLAN-052-v1）。

### 7.8 运行状态

运行状态页和顶部提示条读的是后端服务、处理程序每分钟写的运行记录（`ops_minutes`）和告警记录（`ops_alerts`）（ISS-181 S4，PLAN-025-v4-S4）。怎么记、分档和百分位怎么算在 `vco/domain/ops.py`、`vco/api/ops_record.py`（见 [modules.md](modules.md) 1.12）；本节只写接口回答的含义。

- **记了哪些**（各进程在内存里累计，每分钟写一次；写入失败只记一次日志、丢掉这些分钟，不重试、不阻塞）：排队等待（处理程序里一项工作从可以开始到真正开始调用模型的时间，扣掉用户自己的模型同时数量已满的时段；按编号抽样记，设置 `ops_queue_sample_n`；按种类 `caption` 有字幕视频的翻译 / `asr` 没字幕视频的识别 / `translate` 没字幕视频的翻译分开记）、接口回答用时（后端服务从收到请求到回答发完，合计和每个接口各一份；推送长连接和 `/admin/ops`、`/admin/ops/alerts` 这两个接口本身不算）、字幕推送延迟（事件写进数据库到发到连接上）、同时在等模型回复的数目（处理程序每 `ops_sample_s` 秒取一次，默认 5）、发给识别服务的声音字节数（Opus / WAV）、每个进程每分钟一行“写过记录”。用时按固定分档计数（0–5 毫秒一档，5 毫秒到 60 秒每档约宽 10%，60 秒以上一档），百分位准确到一个分档的宽度。
- **用时类的数**（`OpsStat`）：`n` 样本数；`p50`、`p95`、`p99`：中位数、95%、99% 的用时（秒）；没有样本为 `null`。
- **告警**：每分钟由一个进程判断一次（处理程序和后端服务都会试，同一分钟只有一个做；判断前先把每 15 分钟的汇总补上）。看最近 `ops_window_s`（300 秒，整分钟，不含正在进行的这一分钟）：

| 代号 | 看什么 | 预警 | 报警 |
| --- | --- | --- | --- |
| `queue95` | 排队等待的 95%（各种类合在一起） | 超过 0.25 秒 | 超过 0.5 秒 |
| `queue99` | 排队等待的 99% | 超过 1 秒 | 超过 2 秒 |
| `api` | 接口回答用时的 95%（合计） | 超过 0.15 秒 | 超过 0.3 秒 |
| `push` | 字幕推送延迟的 95% | 超过 0.25 秒 | 超过 0.5 秒 |
| `inflight` | 最近一分钟各处理程序同时在等模型回复最多时之和 ÷ 在途上限（`worker_max_inflight` × 在报到的处理程序数） | 达到 80% | 达到 100% |
| `worker` | 处理程序有没有在报到（`dashboard.worker_status`，与 api.md 5.7 同一判断） | — | 一个都没有，或有一个超过 30 秒没报到（同一台机器上之后启动了新的算被替换，不算） |
| `record` | 最近 10 分钟内写过记录、没有正常退出的进程，连续 2 分钟没写进记录（不算正在进行的和刚结束、可能还没写完的那一分钟） | 有 | — |

  - 用时类四项样本少于 `ops_min_samples`（20）时不判断：已有的这一项告警保持原状，不恢复、不升级（S4 修订 9：系统卡住时样本也会变少）。
  - 同一项持续超线只算一条告警：开始时建一条，之后每分钟更新当前的级别和数、记下最严重时；不再超线就记下恢复时间。日志开始、恢复各一行（预警 WARNING、报警 ERROR）。
  - **报警邮件**：只有报警发（预警升为报警时补发开始的那封），收件人是发信设置里的告警邮件收件人（7.7），开始一封、恢复一封（开始那封发出或正在发的才发恢复）；同一项 `ops_mail_gap_s`（30 分钟）内已发过开始的邮件就不再发（记为 `limited`）。邮件在单独的线程里发，结果写回告警记录，不重试；“正在发”超过 `ops_mail_stuck_s` 的（发信的进程中途停了）按没发出记。用的是当时有效的发信设置；本机测试收件箱时写进 `dev_outbox`。
- **告警一条**（`OpsAlertOut`）：`id`、`key`（代号）、`level`（现在的级别 `warn` / `alarm`；已恢复的是恢复前最后的级别）、`peak_level`（最严重时）、`started_at`、`ended_at`（还没恢复为 `null`）、`value`（现在的数）、`peak`（最严重时的数）、`mail`（`start`、`end` 两封邮件的情况：`status` 为 `pending` 正在发 / `sent` 已发 / `failed` 没发出 / `none` 没有收件人 / `limited` 30 分钟内发过不再发，`n` 收件人数，`reason`（没发出的分类，同 7.7 测试信，另有 `unavailable` 没有可用的发信设置）、`code`、`at`；没发过邮件为 `{}`）。
  - `value` / `peak` 的写法：用时类 `{"v": 秒, "th": 超过的那条线}`；`inflight` `{"v": 百分比, "n": 在途数, "cap": 上限, "th": 线}`；`worker` `{"state": "none"}` 或 `{"state": "bad", "worker": 处理程序编号, "ago_s": 多久没报到, "n": 几个异常}`；`record` `{"proc": 进程, "n": 几个}`。网站按语言包写成文字。
- **保存**（处理程序的维护清理 `ops.purge`）：运行记录和每 15 分钟的汇总保存 `ops_retention_days`（7 天）；每个接口一行的记录只保存 `ops_endpoint_keep_min`（60 分钟，合计那一行照常 7 天）；已恢复的告警在恢复 7 天后删除，还没恢复的一直留着。

#### `GET /admin/ops` 运行状态页的全部数据

- **调用方与权限**：运行状态页（选 1 小时 / 24 小时 / 7 天的趋势；每 `refresh_s` 秒自动刷新一次，自动刷新带 `x-vco-background: 1`，不算“操作”，api.md 6.3）。菜单 `ops`。
- **输入**：查询参数 `range`：`1h`（默认）/ `24h` / `7d`。
- **输出**：
  - `now`：数据库此刻；`end`：此刻所在分钟的开始（“此刻”的数到这里为止，不含正在进行的这一分钟）；`has_data`：有没有任何运行记录（不算“写过记录”那种）。
  - `window`：最近 `ops_window_s` 的数：`queue`（排队等待，各种类合在一起）、`kinds`（`caption`、`asr`、`translate` 各一份）、`api`（接口回答用时合计）、`push`（字幕推送延迟），都是 `OpsStat`；`slow`：最慢的几个接口（按 95% 从慢到快，最多 `ops_slow_top_n` 个），每项 `ep`（“方法 接口路径”，路径按路由模板写，没对上接口的请求合成一项）加 `OpsStat`。
  - `inflight`：`n` 最近一分钟各处理程序最后一次取样之和；`max` 这一分钟各处理程序最多时之和（几台时是偏大的估计）；`cap` 在途上限。
  - `workers`：处理程序（`worker_status`，同 api.md 5.7）：`state`（`ok` / `bad` / `none`）、`ago_s`（正常时是最近一次报到距今；异常时是没报到最久的那个）、`every_s`、`dead_s`、`workers`（每个：`id`、`host`、`ago_s`、`state`（`ok` / `bad` / `replaced`）、`inflight`（最近一分钟它的 `n`、`cap`，没有记录为 `null`））。
  - `levels`：此刻按上面的线算出的各项级别（只列超线的，`{代号: "warn" | "alarm"}`）。这是打开页面时现算的；`alerts` 是每分钟判断后存下的，两者可能差一分钟。
  - `alerts`：还没恢复的告警（报警在前，同级别按处理程序 → 排队 95% → 排队 99% → 在途 → 接口 → 推送 → 记录）；`history`：最近 7 天开始的和还没恢复的告警，新的在前，最多 200 条。
  - `recipients`：告警邮件收件人有几个。
  - `series`：趋势图，各项都是同样长度的列表：`labels`（每一点的终点时刻）、`q95`、`q99`（排队等待）、`api`、`push`（95%）、`inflight`（各处理程序最多时之和）、`cap`（上限之和）、`audio`（声音字节数）。`1h`：60 点，每分钟一点，每点都按以它为终点的最近 `ops_window_s` 算（最后一点就是 `window` 的数），在途和声音取这一分钟。`24h`：96 点，每点 15 分钟；`7d`：84 点，每点 2 小时；这两种只读每 15 分钟的汇总（`ops_rollups`，不在打开页面时现算），最后一点最多晚约 15 分钟加 2 分钟；在途取这一点里最多的一段。没有数据的点为 `null`（`audio` 为 0）。
  - `audio_days`：最近 7 天（统计时区，含今天）每天发给识别服务的声音：`day`、`opus`、`wav`（字节）。网站按 `usd_per_gb` 估算流量费用。
  - `rules`：页面显示用的线和设置：`window_s`、`min_samples`、`queue95`、`queue99`、`api95`、`push95`（各是 `[预警线, 报警线]`，秒）、`inflight_warn_pct`、`record_miss_min`、`mail_gap_s`、`every_s`、`dead_s`、`per_worker`（`worker_max_inflight`）、`usd_per_gb`、`refresh_s`、`timezone`（统计时区）、`slow_top_n`。
- **影响**：无（只读，不记操作记录，与看板一致）。
- **错误**：`request.invalid`（`range` 不对）、后台登录类。
- **规则出处**：ISS-181 S4（PLAN-025-v4-S4 D1 记录、D3 告警、D4 通知、D6 页面；修订 1、3、4、8、9）；Q2（保存 7 天）、Q4（邮件间隔）、Q6（最慢的几个接口）。
- **示例**（模拟环境，`tests/test_iss181_s4_ops.py::test_ops_page_and_banner`）：查询 `?range=1h` → 200 `{"alerts": [], "audio_days": [{"day": "2026-11-09", "opus": 0, "wav": 0}, …], "end": "2026-11-15T02:04:00+09:00", "has_data": true, "history": [], "inflight": {"cap": 500, "max": 0, "n": 0}, "levels": {}, "now": "2026-11-15T02:04:30.344625+09:00", "recipients": 0, "rules": {"api95": [0.15, 0.3], "dead_s": 30, "every_s": 5, "inflight_warn_pct": 80, "mail_gap_s": 1800, "min_samples": 20, "per_worker": 500, "push95": [0.25, 0.5], "queue95": [0.25, 0.5], "queue99": [1, 2], "record_miss_min": 2, "refresh_s": 15, "slow_top_n": 5, "timezone": "Asia/Shanghai", "usd_per_gb": 0.114, "window_s": 300}, "series": {"api": [0.05, …], "labels": ["2026-11-15T01:05:00+09:00", …], …}, "window": {"api": {"n": 25, "p50": 0.05, "p95": 0.05, "p99": 0.05}, "kinds": {"asr": {"n": 25, "p50": 0.1, "p95": 0.1, "p99": 0.1}, "caption": {"n": 0, "p50": null, "p95": null, "p99": null}, …}, "push": {"n": 0, …}, "queue": {"n": 25, …}, "slow": [{"ep": "GET /api/v1/x", "n": 25, …}]}, "workers": {…}}`（`series` 各项共 60 个）；错误示例（`admin.forbidden`、`admin.session_expired`、`request.invalid`：`range` 不对）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）。

#### `GET /admin/ops/alerts` 还没恢复的告警

- **调用方与权限**：每个后台页面顶部的提示条（`ops.tsx`；每 `refresh_s` 秒一次，带 `x-vco-background: 1`，不算“操作”；查不到就保持上一次的）。菜单 `ops`；没有这个菜单的管理员网站不调用（调了回答 `admin.forbidden` 并记一条 `access_denied`）。
- **输入**：无。
- **输出**：`alerts`（还没恢复的告警，排序同上）、`refresh_s`、`record_miss_min`（提示条写“连续几分钟没写进”用）。
- **影响**：无。
- **错误**：后台登录类。
- **规则出处**：ISS-181 S4 D4（后台提示条）、修订 4（自动请求不算操作）。
- **示例**（模拟环境，`tests/test_iss181_s4_ops.py::test_ops_page_and_banner`）：→ 200 `{"alerts": [{"ended_at": null, "id": 2, "key": "worker", "level": "alarm", "mail": {}, "peak": {}, "peak_level": "alarm", "started_at": "2026-11-15T02:04:30.505133+09:00", "value": {"state": "none"}}, {"ended_at": null, "id": 1, "key": "api", "level": "warn", "mail": {}, "peak": {"v": 0.2}, "peak_level": "warn", "started_at": "2026-11-15T02:04:30.504354+09:00", "value": {"th": 0.15, "v": 0.2}}], "record_miss_min": 2, "refresh_s": 15}`（测试直接写进的告警记录，所以 `peak` 和 `value` 不一致）；错误示例（`admin.forbidden`、`admin.session_expired`）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）。

### 7.9 发布管理

插件安装包的上传、检查、发布、取消、退回（F18.7，PLAN-010-v1-F18.7）。网站安装页和插件读的“当前版本”、下载安装包见 api.md 5.6。规则（`vco/app/releases.py`、`vco/domain/release.py`）：

- **文件**：放在 `release_dir`（Q1）。上传后待发布的在 `pending/<上传编号>.zip`；发布时复制为 `vco-extension-<版本>.zip`（也是用户下载时的文件名）。写文件都先写临时文件再改名，不会留下写了一半的包。数据库（`extension_releases`）只记信息：版本、大小、校验码（SHA-256）、连接的网站、更新说明、谁上传 / 发布。发布过的包从不自动删除。
- **当前版本**：`release_state` 那一行记着当前版本和版本号 `version`。发布、退回先拿同一把数据库锁，再核对版本号，不一样 → `admin.conflict`；成功后 +1。上传、取消不改版本号。
- **版本号**：Chrome 插件的写法，1–4 段、每段 0–65535 的整数、不能有多余的前导 0；比较时缺的段按 0（`0.3` 和 `0.3.0` 一样高）。新版本必须**高于当前版本**，也必须**高于发布过的最高版本**（退回过的版本号不能再用，Q4）。
- **上传检查**（`check_package`，按顺序，第一个不通过就停，回答 `admin.release_invalid`，`details.reason` 是原因，另带提示文字要用的数）：

| `reason` | 情况 | 另带 |
| --- | --- | --- |
| `too_large` | 超过 `release_upload_max_mb` | — |
| `not_zip` | 打不开的 zip | — |
| `unsafe_path` | 包里有解压时可能写到别处的文件名（绝对路径、盘符、反斜杠、含 `..`） | `f`：那个文件名（最多 200 字） |
| `no_manifest` | 根目录没有 `manifest.json` | — |
| `bad_manifest` | 清单超过 1 MB、不是 UTF-8 的 JSON 对象 | — |
| `bad_version` | 清单里的版本号格式不对 | `v` |
| `not_newer` | 不高于当前版本 | `v`、`c`（当前版本） |
| `used_before` | 高于当前，但不高于发布过的最高版本 | `v`、`m`（发布过的最高版本） |
| `no_key` | 清单里没有固定编号 `key`（用户装上后网站认不出插件） | — |
| `origin_count` | 允许连接的网站（`externally_connectable.matches`）不是正好一个 | `w`（本网站 `web_origin`） |
| `wrong_origin` | 连接的网站不是本网站 | `o`（包里的）、`w` |
| `dev_build` | 带开发版构建编号（清单里有 `version_name`） | — |

  只读清单，不解压整个包。发布、退回另有 `published`、`file_missing`（见各接口）。后台网站按 `release.err.<reason>` 显示中英文字（`not_zip`、`no_manifest`、`not_newer` 三种沿用原型原来的键 `release.errZip`、`release.errManifest`、`release.errVersion`）。
- **操作记录**：`release_publish`（对象类型 `release`，编号是上传编号，名称是版本，如 `0.3.0`）、`release_rollback`（名称如 `0.3.0 → 0.2.0`）。上传和取消不记。
- **维护清理**（处理程序，`releases.purge`）：删掉上传超过 `release_pending_hours` 还没发布的（行和文件），以及 `pending/` 里没有记录对应、超过这个时间的旧文件和写了一半的临时文件。

**发布页的回答**（`ReleasePage`；查看、发布、退回都回答它）：
- `current`：当前版本（没有为 `null`）；`history`：发布过的全部版本，按发布时间从新到旧（含当前）。每个版本 `version`、`date`（发布日期，统计时区）、`size_bytes`、`sha256`、`downloads`（网站下载记录里这一版的次数，F18.1b 起才有）、`notes`（更新说明，`zh`、`en` 必有，`ja` 可没有）、`current`、`published_by`（发布的管理员账号；迁移时导入的那一版为 `null`）。
- `current_file_ok`：当前版本的安装包文件还在、大小和校验码与记录相同（每次查看都把文件整个读出来核对）；不对时网站提示重新发布或退回（Q1）。
- `version`：版本号；`rules`：`max_mb`（`release_upload_max_mb`）、`notes_max`（500）、`pending_hours`（`release_pending_hours`）。

#### `GET /admin/release` 当前版本与发布历史

- **调用方与权限**：发布管理页。菜单 `release`。
- **输入**：无。
- **输出**：发布页（见上）。
- **影响**：无（会读一次当前版本的安装包文件）。
- **错误**：后台登录类。
- **规则出处**：F18.7（Q1：文件不见了时提示）。
- **示例**（模拟环境，`tests/test_admin_cross.py::test_combined_roles_and_two_roles_at_once`）：→ 200 `{"current": {"current": true, "date": "2026-10-19", "downloads": 0, "notes": {"en": "Local test build (connects to the local service at 127.0.0.1:8710)", "ja": "…", "zh": "本机测试版（连接本机服务 127.0.0.1:8710）"}, "published_by": null, "sha256": "664de1430470174afea954b85e8b9a17e31957a61d5a9cbf2f87fcfeee816896", "size_bytes": 239593, "version": "0.2.0"}, "current_file_ok": true, "history": [{…同上…}], "rules": {…}, "version": 1}`；错误示例（`admin.forbidden`、`admin.session_expired`）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）。

#### `POST /admin/release/upload` 上传安装包并检查

- **调用方与权限**：发布管理页选择安装包文件后自动上传（检查通过后显示版本、大小、校验码，再填更新说明发布）。菜单 `release`。
- **输入**：请求体就是 zip 文件的内容（接口定义写的类型是 `application/zip`，后端不看请求头的类型）。请求体上限按 `release_upload_max_mb` 另算（不是 api.md 1.1 的 8 MB）：报了大小（`Content-Length`）而超过“上限 + 1 字节” → 入口直接回答 `request.too_large`（413），不读内容（正好超 1 字节的会进到接口，回答 `admin.release_invalid`（`too_large`））；不报大小（分块发送）的，读到上限多 1 字节就停，回答 `admin.release_invalid`（`too_large`）。
- **输出**：`upload_id`（上传编号，`rel_` 开头）、`version`（清单里的版本）、`size_bytes`、`sha256`、`current_version`（当前版本，没有为 `null`）。
- **影响**：检查通过就把文件存为待发布、加一条记录（状态“待发布”），**不改当前版本**、不改版本号、不记操作记录。`release_upload_max_mb` 以内的内容整个读进内存再检查。待发布的保留 `release_pending_hours`。同一个版本可以传好几次，各得一个上传编号（发布时再查一次）。
- **错误**：`admin.release_invalid`（见 7.9 开头）、`admin.release_store_failed`（存文件失败，磁盘满、没有权限等）、`request.too_large`、后台登录类。
- **规则出处**：F18.7（第三节检查顺序；Q3 不安全的路径、开发版；Q4 版本号；Q7 大小与保留时间）；审查低-6（`origin_count`，用户 2026-10-23 选“另给一句”）；ISS-141（不报大小的请求也按上限拒绝）。
- **示例**（模拟环境，`tests/test_admin_release.py::test_cancel_deletes_row_and_file`）：请求体 984 字节的 zip → 200 `{"current_version": "0.2.0", "sha256": "11d7cbad8fab2cc02356219ff85985efdce4fc4d614c752844887523356d5906", "size_bytes": 984, "upload_id": "rel_示例1", "version": "0.3.0"}`；错误示例（`admin.release_invalid`：`no_key`、`admin.release_store_failed`、`request.too_large` 等）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）。

#### `POST /admin/release/uploads/{upload_id}/publish` 发布

- **调用方与权限**：发布管理页上传检查通过后，填好更新说明点“发布”。菜单 `release`。
- **输入**：地址里的 `upload_id`；`notes`：`zh`、`en`、`ja`（每种最多 2000 字（接口定义）；去掉首尾空白后最多 500 字，中文、英文必填，日文可不填（不填时日语用户看英文），否则 `request.invalid`，`details.field` 为 `notes`）；`version`（版本号）。
- **输出**：发布后的发布页。
- **影响**：把待发布的文件复制为正式文件名，这条记录改为已发布（记下更新说明、发布的管理员、发布时间），设为当前版本；版本号 +1；记 `release_publish`；提交后删掉待发布的那份文件（删不掉的留给维护清理）。之后网站安装页、下载和插件检查更新（api.md 5.6）都是这一版。
- **检查先后**：输入格式 → 更新说明 → 排队、版本号 → 这次上传还在待发布（已取消、已过期被清理、已发布 → `not_found`）→ 这个版本已经发布过（两个人各传了同一个版本，`admin.release_invalid`，`reason` 为 `published`，带 `v`）→ 再查一次不高于当前 / 发布过的最高（`not_newer` / `used_before`）→ 待发布的文件还在、大小和校验码没变（否则 `not_found`，要重新上传）→ 存正式文件（`admin.release_store_failed`，当前版本不变）。
- **错误**：`request.invalid`、`admin.conflict`、`not_found`、`admin.release_invalid`、`admin.release_store_failed`、后台登录类。
- **规则出处**：F18.7（发布前再按版本规则检查一次）。
- **示例**（模拟环境，`tests/test_admin_release.py::test_publish_switches_site_and_plugin`）：请求 `{"notes": {"en": "English", "ja": "", "zh": " 中文说明 "}, "version": 1}` → 200 `{"current": {"current": true, "date": "2026-11-15", "downloads": 0, "notes": {"en": "English", "zh": "中文说明"}, "published_by": "admin", "size_bytes": 984, "version": "0.3.0", …}, "current_file_ok": true, "history": [{…0.3.0…}, {"current": false, "date": "2026-10-19", "version": "0.2.0", …}], …}`；错误示例（`admin.conflict`、`admin.release_invalid`：`published`、`admin.release_store_failed`、`not_found`、`request.invalid`：缺英文说明，等）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）。

#### `DELETE /admin/release/uploads/{upload_id}` 取消这次上传

- **调用方与权限**：发布管理页上传检查后点“取消”，或换一个文件重新上传前。菜单 `release`。
- **输入**：地址里的 `upload_id`。
- **输出**：`{"ok": true}`。
- **影响**：删掉这条待发布记录，提交后删掉文件（删不掉的留给维护清理）。不排队、不改版本号、不记操作记录。
- **重复调用**：第二次 `not_found`。
- **错误**：`not_found`（不存在，或已发布、已过期被清理）、后台登录类。
- **规则出处**：F18.7。
- **示例**（模拟环境，`tests/test_admin_release.py::test_cancel_deletes_row_and_file`）：→ 200 `{"ok": true}`；错误示例（`admin.forbidden`、`admin.session_expired`、`not_found`）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）。

#### `POST /admin/release/versions/{target}/rollback` 退回到以前的版本

- **调用方与权限**：发布管理页发布历史里某一版的“退回到这个版本”（先弹确认框）。菜单 `release`。
- **输入**：地址里的 `target`（要退回到的版本号，如 `0.2.0`）；`version`（版本号）。
- **输出**：退回后的发布页。
- **影响**：当前版本改为这一版（网站下载变回它）；版本号 +1；记 `release_rollback`。已经装了更高版本的用户不受影响（插件只在本机版本低于当前版本时提示更新）。被退掉的版本号以后不能再用（7.9 开头）。
- **检查先后**：输入格式 → 排队、版本号 → 这一版发布过（`not_found`）→ 已经是当前版本（别人刚退回过，`admin.conflict`）→ 它的安装包文件还在、没被改动（否则 `admin.release_invalid`，`reason` 为 `file_missing`，带 `v`）。
- **错误**：`request.invalid`、`admin.conflict`、`not_found`、`admin.release_invalid`、后台登录类。
- **规则出处**：F18.7（Q4 退回过的版本号不能再用）。
- **示例**（模拟环境，`tests/test_admin_release.py::test_rollback_and_used_before`）：请求 `{"version": 3}` → 200 发布页（`current` 为退回到的那一版）；错误示例（`admin.conflict`、`admin.release_invalid`：`file_missing`、`not_found`、`request.invalid`：缺 `version`，等）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）。

### 7.10 数据看板

数据看板首页和每个指标的详情页（F18.8，PLAN-010-v1-F18.8；指标的设计见 [PLAN-010-v1-METRICS](../plans/PLAN-010-v1-METRICS.md) 第四节，每个指标按代码怎么算见 [PLAN-010-v1-F18.8](../plans/PLAN-010-v1-F18.8.md) 第二节；与代码不一致时以 `vco/app/dashboard.py` 的 `DEFS` 和 `m1`…`m32` 为准）。规则（`vco/app/dashboard.py`、`vco/domain/metrics.py`）：

- **只算到昨天**（统计时区的日期，第三之三节）。“上一时段”是紧挨着的同样长的一段。
- **记录开始日**（`rec_start`，Q1）：下载、安装、每天使用、加载、看字幕时长、注册国家与渠道、首条字幕时间、调用失败原因这些新记录从这一天起才有；用到它们的指标（`DEFS` 里标 `rec` 的）在这之前显示“还没开始记录”。
- **按人的指标**只算还在的账户，不算平台系统账户；已删除账户的匿名记录（每天使用、加载、看字幕时长、安装）只算次数与时长（F18.1b 用户决定）。
- **一个数的显示**（`DashCell`，`domain/metrics.py` 的 `cell`；第三之二节）：`st` 为 `none` 还没开始记录 / `zero` 真的是 0 / `na` 算不出比例（分母为 0 等）/ `wait` 还没到时间（如“注册满 7 天”的还没满）/ `small` 人数太少（少于 `dashboard_small_n`，仍给数，不比较升降）/ `ok`；`v` 数值；`delta` 与上一时段比较 `{"dir": "up" | "down" | "flat", "pct": 百分比}`（变化不到 0.5% 为持平；上一时段为 0 时只有这一时段也为 0 才写持平，否则不比；不比较为 `null`）；`has_delta` 这一格要不要显示比较；`notes` 说明（`{"k": 代码, …参数}`：`rec` 记录开始日、`wait_date`、`wait_range`、`small`、`na`、`need_prev`，后台网站按代码翻译）；`r` 分子、分母、人数等原始数。
- **失败原因归类**（Q9，`domain/metrics.py`）：生成失败 `rate_limited` 限流 / `bad_key` 密钥错 / `no_balance` 余额不足 / `timeout` / `network` / `platform_changed` 平台变化 / `config` 配置问题（`configuration.*`、`capture.no_audio`）/ `all_failed` 全部翻译失败 / `other`；模型调用失败同前五种加 `other`、`unrecorded`（记录开始日前没记原因）。
- **筛选的值的格式**（`value_ok`；不符的回答 `request.invalid`，不现算、不保存）：`country` 两位大写字母；`pair` `源语言>目标语言`（各 1–35 位字母、数字、减号）；`platform` `youtube` / `x`；`source` `human` / `xauto` / `asr`；其余（`model`、`channel`、`entry` 等）1–255 个字，不能有控制字符和 `<`、`>`、`"`、`` ` ``、`\`。
- **保存的结果**（`dashboard_cache`，第十二节）：
  - 每天 `dashboard_build_at`（统计时区 1 点）由一台处理程序定时算好：首页 7 / 30 / 90 天（不筛选）、每个指标详情页的默认画面（最近 30 天、不筛选、默认粒度和页签）；另外多算常用画面（C6 Q10）：首页三个范围 × 只选一个条件（地区按账户数、语言对和平台按生成次数，各取最多的前 `dashboard_prebuild_top_n` 个值），每个详情页最近 7 / 90 / 180 天（不筛选）。全部算完才一起保存；程序或看板设置变了（算法版本不同）立刻重算，旧版本的结果不再用。
  - 打开时：定时算的那几页用最近一次算好的（0 点到定时算好之前、处理程序停了时是上一次的，`meta.yesterday` 写明截至哪天）；其余组合只用今天算的，没有就**当场现算并保存**（数据多时要十几秒）。处理程序状态每次现读，不保存。
  - 处理程序的维护清理删掉旧版本的、不是今天算的带筛选结果，定时算的每页只留最近一次。
- **`meta`**（两个接口都有）：`rec_start`、`rec_days`（记录了几天，到昨天）、`yesterday`（数据截至）、`small_n`、`top_n`、`ranges`、`presets`、`max_span`、`timezone`、`build_at`、`usd_to_cny`（与用量与费用同一汇率）、`defs`（每个指标的 `kind` 类型、`up_good`（升是好事）、`filters`、`compose`（构成的维度）、`groups`（分组对比的维度）、`gran`（能用的粒度）、`tabs`、`cat`、`fixed_order`、`ignores`（看板带来的哪些条件对它不起作用，页面写明“这项不按…筛选”）；后台网站照这个显示筛选、页签、粒度，不另写一份）。`options`：各筛选的可选值（只列有数据的）。
- **指标编号**（`DEFS`）：`M1`–`M29`、`M31`、`M32` 和 `CH`（获取渠道）；`M30`（处理程序状态）不在 `DEFS` 里，看板用回答里的 `worker`。类型 `kind`：`count` 数量、`rate` 比例、`dist` 分布、`time` 用时、`retention` 留存。

#### `GET /admin/dashboard` 数据看板首页

- **调用方与权限**：数据看板页（选时间范围和地区、语言对、平台；点格子进详情页时带上这三个条件）。菜单 `dashboard`。
- **输入**（查询参数，都可不填）：`days`（只能是 `dashboard_ranges` 里的 7、30、90，默认 30；不对时 `details.field` 为 `days`）、`country`、`pair`、`platform`（各最多 255 字，格式见上；不对时 `details.field` 是那一项）。
- **输出**：
  - `kind`：`dashboard`；`days`；`cur`、`prev`：这一时段和上一时段的 `[开始, 结束]`；`dates`、`prev_dates`：两段的每一天；`cover_cur`、`cover_prev`：两段在记录开始日之后的情况（`full` 全在 / `part` 一部分 / `none` 都不在）。
  - `tiles`：每个指标一格（`DashCell`）。`M12` 粘性、`M16` 流失用户不随时间范围变（固定最近 30 天，不比较）；`M14` 不在这里（在 `dist.aha`）；`M19`、`M31` 不比较。
  - `series`：活跃趋势 `dau`、`wau`、`mau`、`north`（北极星），各是 `[这一时段每天, 上一时段每天]`；周活 / 月活 / 北极星是截至那天近 7 / 30 / 7 天去重，那几天有早于记录开始日的为 `null`。
  - `funnel`：增长漏斗（只用这一时段里记录开始日之后、已满 14 天的日子）：`[["download", n], ["install", n], ["register", n], ["activate", n], ["aha", n], ["retain", n]]`；没有这样的日子为 `null`。
  - `cohorts`：留存表 8 组（第一次使用在第 9–2 周前的那一周），每组 `start`、`size`、`cells`（第 1–4 周：`st` 为 `ok`（带 `v` 百分比）/ `wait` / `none` / `empty`）。
  - `dist`：各分布卡片的数：注册的人按 `country`、`ui`、`browser`、`channel` 分和 `regs`；`pairs`（语言对的次数和人数）；`stages`（M8 激活卡点）、`matured`；`comp`（M15 活跃构成）、`comp_need_prev`；`active`；`aha`（M14：`yes_n`、`no_n`、`yes`、`no`）；`loads`（M18）；`fail_reasons`（M22 原因）；`waits`（M25 按字幕来源：`n`、`median`、`p90`（少于 10 个为 `null`））；`versions`（M32）、`videos`（M31）；`providers`（M27 按服务商）、`no_price`、`models`（M28 每个翻译模型 `model`、`cost`、`sec`、`per_hour`、`priced`、`n`）；`call_fail`（M29 原因）、`calls`、`gens`。
  - `meta`、`options`（见上）；`worker`：处理程序此刻（同 api.md 5.7 的 `worker_status`，只给 `state`、`ago_s`、`every_s`、`dead_s`）。
- **影响**：只读业务数据；没有保存的结果时现算并写进 `dashboard_cache`（当场提交，在回答之前）。不记操作记录。
- **错误**：`request.invalid`、后台登录类。
- **规则出处**：F18.8（第三节看板、第三之二节五种显示、第三之三节只算到昨天、第十二节保存与定时计算）；PLAN-015-v1-C6 Q10（常用画面多算）。
- **示例**（模拟环境，`tests/test_admin_cross.py::test_combined_roles_and_two_roles_at_once`）：→ 200 `{"cohorts": [{"cells": [{"st": "none"}, …], "size": 0, "start": "2026-09-13"}, …], "cover_cur": "none", "cover_prev": "none", "cur": ["2026-10-16", "2026-11-14"], "dates": ["2026-10-16", …], "days": 30, "dist": {"active": 0, "aha": {"no": null, "no_n": 0, "yes": null, "yes_n": 0}, …}, …}`（`cohorts` 共 8 组、`dates` 共 30 天）；错误示例（`admin.forbidden`、`admin.password_change_required`、`admin.session_expired`、`request.invalid`：`days=x`）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）。

#### `GET /admin/dashboard/metric/{metric_id}` 指标详情页

- **调用方与权限**：指标详情页（从看板格子点进来，带看板的筛选；页面上可改日期、粒度、筛选、构成 / 分组的页签，点选某一项只看它）。菜单 `dashboard`。
- **输入**：地址里的 `metric_id`（`DEFS` 里的编号，否则 `request.invalid`，`details.field` 为 `metric`）；查询参数（都可不填，各最多 255 字）：
  - `from`、`to`：日期（两个都不给 = 最近 30 天；只给一个 → 缺的那个 `details.field`；`to` 最晚昨天，否则 `to`；`from` 不能晚于 `to`，否则 `from`；跨度不超过 `dashboard_max_span_days`（366）天，否则 `span`）。
  - `gran`：`day` / `week` / `month`，要是这个指标能用的（否则 `gran`）；不给时，比例、用时类超过 14 天按周，其余按这个指标的第一种。
  - 筛选 `country`、`pair`、`platform`、`source`、`model`、`channel`、`entry`：格式见上；只接受这个指标页面上有的（`defs.filters`）和看板带来的三个（`country`、`pair`、`platform`），手写的别的条件回答 `request.invalid`（免得数悄悄变了却看不出来）；标为 `ignores` 的不参与计算。
  - `dim`、`val`：点选构成 / 分组里的某一项（`dim` 要是这个指标的构成或分组维度，不能是 `done`，必须带 `val`；`val` 格式同筛选，另可为 `__other`（其他）、`—`（未知））。
  - `tab`：构成 / 分组 / 排名的页签，要是这个指标能用的。
- **输出**（`response_model_exclude_none`：没有的部分不出现）：`kind`（`detail`）、`id`、`type`、`from`、`to`、`gran`；`summary`（这段时间的数，`DashCell`，与看板格子同一算法，所以两边一定相同）；`prev`、`cover_cur`、`cover_prev`；按指标类型另有：`trend` / `trend_prev`（按粒度分格：周是周一到周日、月是自然月；每一格 `label`（这一格的第一天）、`first`、`last`、`incomplete`（首尾不满一整周 / 整月，Q15）、`v`、`num`、`den`、`n`、`small`、`wait`、`p90`、`extra`）、`compose` / `compose_tab` / `spark_gran`（构成：每一项的数和小趋势图；这段和上一段都是 0 的不列）、`groups` / `groups_tab`（分组对比；一个人 / 一次都没有的不列）、`reasons`（失败原因）、`rank` / `rank_tab` / `rank_wait`（分布的排名）、`matrix`（M20 语言对矩阵）、`bins`（M9、M25 的区间分布：`edges` 分界、`counts`（`[0, 第一个分界)`、…、`[最后一个分界, ∞)` 各几个，Q21）、`n`）、`models`（M28）、`cohort`（M13 留存表）、`aha_weekly`（M14）、`loads`（M26 每一格共享被使用的次数）、`m10`（M10 截至结束日的周活、月活）；`meta`、`options`。
- **影响**：同首页（没有保存的结果时现算并保存）。
- **错误**：`request.invalid`（见输入）、后台登录类。
- **规则出处**：F18.8（第十节详情页、第十一节按指标类型显示、第十二节保存；Q15、Q16、Q17、Q21）；第二轮复核低-1（手写的条件拒绝）。
- **示例**（模拟环境，`tests/test_dashboard.py::test_api_params`）：查询 `?channel=<很长的域名>.com` → 200 `{"cover_cur": "full", "cover_prev": "part", "from": "2026-09-22", "gran": "day", "id": "M8", "kind": "detail", "meta": {"build_at": "01:00", "defs": {"CH": {"cat": "channel", "compose": [], "filters": ["country", "entry"], "gran": ["day", "week", …], "ignores": ["pair", "platform"], "kind": "dist", …}, …}, …}, …}`；错误示例（`admin.forbidden`、`admin.session_expired`、`request.invalid`：`to` 不早于今天）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R8）。

### 7.11 对不上的地方与注意事项（R8）

按代码写说明书时发现的，不在本次改代码（PLAN-028-v2 第三节第 4 条）。

| # | 情况 | 影响 | 处理 |
| --- | --- | --- | --- |
| 1 | 几个接口在等外部或算得久时一直占着一个数据库名额（api.md 1.1，每个后端进程 `api_db_slots` 10 个）：`POST /admin/prices/fetch` 读官网（最长约 `price_fetch_timeout_s` 15 秒）；`POST /admin/config/mail/test` 连发信服务器（每一步最多 `smtp_timeout_s` 15 秒，连接、加密、登录、发送几步加起来可能更久）；`POST /admin/release/upload` 接收安装包的过程中（最大 20 MB，取决于管理员的网速）；看板现算（数据多时十几秒）；`PUT /admin/config/mail`、`POST /admin/config/mail/test` 在公共实例上查发信服务器的域名时（这时还占着数据库连接，域名服务器慢时要等几秒；R8 审查建议-1）。测试连接等模型回答时会把名额暂时还回（ISS-214），这几处没有 | 只有管理员会触发，一次占一个名额；几位管理员同时做时，用户的请求能用的名额相应变少 | 只记在这里，不登记问题（2026-11-16 用户选 A） |
| 2 | `PUT /admin/prices/{price_id}` 值没变也照样改：今天还没有一段时新加一段“今天起”、来源记为手动；“价格抄录日期”（字幕详情显示的 `prices_updated`）变成今天。后台网站的编辑框点“保存”时总会发请求；编辑框预填的价格按 6 位有效数字取整（`rules.ts` 的 `priceInput`），所以原来精度更高的价格会被改成取整后的数（开发库里 `whisper-large-v3-turbo` 的现价 `0.0006666666666666666` 会变成 `0.000666667`，来源由 `official` 变成 `manual`；R8 审查低-3） | 价格只按 6 位有效数字取整，费用差别在百万分之一以下；来源显示和抄录日期不准 | 只记在这里，不登记问题（2026-11-16 用户选 A） |
| 3 | `GET /admin/content/videos`、`GET /admin/content/videos/{video_id}` 的 `page` 没有上限，大到约 10^18 时回答 `internal`；`GET /admin/content/versions/{version_id}/lines` 的 `offset` 超过 9223372036854775807 时同样（数据库报“bigint out of range”，按开发库查询核实） | 只有手工乱填才会碰上 | 同 api.md 6.11 第 7 条（用户 2026-11-16 选 A），只记在这里 |
| 4 | 文字参数、请求体文字或地址里的编号带空字符（`%00`、`\u0000`）时回答 `internal`（数据库文本不能含空字符）。R8 审查在模拟环境逐个验证过：内容管理的 `q`、`owner`、`/content/videos/{video_id}`、`/content/versions/{version_id}`、删除的 `ids`；模型管理的提示文字 `hint_*`、`PUT /models/{option_id}`；`PUT /prices/{price_id}`、新增价格的 `provider_id`；发信设置的服务器地址 `host`（选 SMTP、选不发信都会）；`/release/versions/{target}/rollback`、`DELETE /release/uploads/{upload_id}`。看板的筛选、发信设置的账号、密码、发件人、告警收件人会先被格式检查拦下（`request.invalid`） | 正常的网站不会发空字符 | 同 ISS-217 ① 一类（用户 2026-11-15 选 A 不改），只记在这里 |
| 5 | `POST /admin/content/delete` 不像用户删除（api.md 4.9）那样遇到数据库互等自动重做一次，互等时回答 `internal`，什么都没删。会碰上：和处理程序准备识别、要把一段记为缺口时同时进行（api.md 4.9）——ISS-233（PLAN-035-v1）在本机后端测试库用模拟模型、用停点让两边恰好碰上实测过，撤回的是先开始等的那一边：删除先等时撤回删除（回答 `internal`），处理程序先等时撤回处理程序（删除照常完成）；一次删几份又赶上维护清理时按代码推断也可能互等（未实测） | 再点一次就行；数据不乱 | 用户决定不改（2026-12-12，ISS-233） |
| 6 | `PUT /admin/prices/rates` 不对时 `details.field` 是 `rate_CNY`、`rate_JPY`、`rates_date`，和输入的名字 `cny`、`jpy`、`date` 不同 | 没有影响（后台网站按这三个名字对应输入框） | 只记在这里 |
| 7 | 走不到的检查：`admin_models.create_option` 的“用途不对”、`_clean` 的“标签不对”，`prices.add_price` 的“用途不对”、`mail_settings._check` 的“方式不对”“加密方式不对”（保存、测试信）——接口定义已经只允许那几个值，先回答 `details.fields` | 没有影响 | 只记在这里 |
| 8 | `GET /admin/release` 每次都把当前版本的安装包整个读出来算校验码（最大 20 MB） | 只在打开发布管理页时；页面不自动刷新 | 只记在这里 |
| 9 | `POST /admin/prices/apply` 跨 UTC 零点：23 点多获取的对比结果里有“明天起”的新价格，过了零点（凭证 15 分钟内）才保存，而现价也有变化时，同一个价格会被加两段“今天起”，撞上唯一索引，回答 `internal`，什么都没保存（按代码推断，未运行验证；R8 审查建议-2） | 机会很小；重新获取一次就好 | 只记在这里 |
| 10 | `POST /admin/prices/fetch`：官网页面里的数据结构变了（如该是列表的地方是数字），读法可能抛出别的错误，不是“没读到”，整次回答 `internal`，而不是把这一家记进 `failed`（`price_pages.read_openai` 等；按代码推断，未运行验证；R8 审查建议-4） | 只在官网改版时；这次什么都不保存 | 只记在这里 |
