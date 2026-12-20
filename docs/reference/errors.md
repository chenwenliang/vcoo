# 技术说明书 · 错误码

写法与维护规则见 [README](README.md)。本文件按 2026-11-13 的实际代码写成（PLAN-028-v2 R2）；与代码不一致时以代码为准，并登记问题。

- 错误码的唯一定义处：后端 `services/backend/vco/errors.py`（`ERROR_CODES` 普通 57 个、`ADMIN_ERROR_CODES` 管理后台 27 个）和 `services/backend/vco/domain/jobs.py`（`JOB_ERROR_CODES` 任务错误码 17 个）。
- `packages/contracts/src/error-codes.json` 是从这两处导出的清单，供前端和测试读取，不手改。
- 界面文字不在后端：用户网站和插件按 `error.<码>`、`job_error.<码>` 从 `packages/i18n` 的三种语言包取；管理后台按 `error.<码>` 从 `apps/admin/src/i18n` 的中英语言包取。
- 新增错误码时要同步语言包：后端测试 `tests/test_contracts.py::test_error_codes_exported_and_translated` 检查导出清单与代码一致、普通和任务错误码三种语言都有文字、管理后台错误码（加上后台用到的通用错误码）中英都有文字。

## 一、接口出错时的回答格式

所有登记过的错误都用同一种格式回答（HTTP 状态码见下面各表）：

```json
{"code": "auth.login_locked", "message": "auth.login_locked", "retryable": true, "request_id": "5d161d5078884342", "details": {"minutes": 15, "retry_after_s": 899}}
```

（模拟环境；来自测试 `tests/test_auth_password.py::test_concurrent_wrong_passwords_respect_lock`，接口 `POST /auth/login`，状态码 429；示例库 [`examples/auth.json`](examples/auth.json)。）

| 字段 | 含义 |
| --- | --- |
| `code` | 错误码。调用方只按它判断，不按 `message` 判断 |
| `message` | 只给日志看的说明；没有专门写说明时与 `code` 相同。不给用户看，也不含模型服务商的原始回答 |
| `retryable` | 稍后原样重试有没有可能成功。每个错误码固定，见下表 |
| `request_id` | 这次请求的编号。请求头带了 `x-request-id` 就用它，否则后端生成 16 位。以回答体里的为准；多数回答的 `x-request-id` 头里也有，但报了大小就被拒绝的 413 头里没有，500 `internal` 头里也没有（独立审查用与后端相同的中间件顺序做最小模拟确认；未在完整应用上实测） |
| `details` | 补充信息，没有时为 `{}`。各错误码带什么见下表 |

- `details` 里有 `retry_after_s`（并且不为 0）时，回答同时带 `Retry-After` 头，值相同（秒）。
- 请求的字段格式不对（缺字段、类型不对、超出长度等，由接口定义自动检查）时回答 `request.invalid`，`details.fields` 是出问题的字段名列表；业务代码自己检查出来的 `request.invalid` 有的带 `details.field`（单个字段名），有的不带。
- 程序出了没有预料到的错误：回答 500 `internal`，`message` 固定为“内部错误”，不带任何内部信息；详情只写进后端日志（按 `request_id` 查）。
- 后端新建错误时，错误码不在登记表里会直接报程序错误（`AppError` 的检查），所以接口不会回答没登记的错误码。

**不按这个格式回答的情况**（按实际代码）：

- 地址不存在、请求方法不对：由框架直接回答 `404 {"detail": "Not Found"}`、`405 {"detail": "Method Not Allowed"}`，没有 `code`。正式环境里 `/dev/…` 两个开发用接口不登记，访问它们就是这种回答（示例库 [`examples/dev.json`](examples/dev.json)）。
- Google 登录的两个地址 `GET /auth/google/start`、`GET /auth/google/callback`：出错时不回答 JSON，而是跳转回网站，把错误码放在地址里（`…?error=<码>`）；只有错误码，`details` 拿不到。`start` 实际只会出 `auth.google_not_configured`。
- 推送连接 `GET /jobs/{job_id}/events` 已经开始发送之后：不能再回答错误，改为发一条 `stream.closed` 或保持连接，见 [events.md](events.md)。

## 二、调用方通用处理

共用的请求工具 `packages/contracts/src/client.ts`（`createClient`）把出错的回答变成 `ApiError(code, status, retryable, details)`：

| 情况 | 得到的 `ApiError` |
| --- | --- |
| 回答是上面的统一格式 | `code`、`retryable`、`details` 取自回答；`status` 是 HTTP 状态码 |
| 请求没发出去或没收到回答（断网、连不上） | `code = "network"`，`status = 0`，`retryable = true`。`network` 是前端自己的码，不在后端登记表里 |
| 回答不是 JSON，状态码 ≥ 500 | `code = "service.unavailable"`，`retryable = true` |
| 回答不是 JSON，状态码 4xx | `code = "internal"`，`retryable = false` |
| 回答是 JSON 但没有 `code`（如上面框架的 404） | `code = "internal"`，`retryable = false` |

建议的处理顺序：

1. 先看有没有针对这个错误码的专门处理（下表“调用方该怎么处理”）。
2. 没有就按错误码显示语言包里的文字。
3. `retryable = true` 时可以稍后重试；有 `details.retry_after_s` 时至少等这么多秒。`retryable = false` 时原样重试没有用，要先改正请求或由用户处理。

## 三、普通错误码（57 个）

出现在用户网站、插件用的接口；其中 `request.*`、`auth.captcha_*`、`auth.rate_limited`、`not_found`、`service.unavailable`、`internal` 管理后台接口也会回答。

“示例”一列是示例库里的位置（模拟环境，脚本采集；写法 `文件 · 接口`）；“—”表示示例库里没有这个错误码的示例。

### 3.1 请求本身的问题

| 错误码 | HTTP | 可重试 | 什么情况下出现 | `details` | 调用方该怎么处理 | 示例 |
| --- | --- | --- | --- | --- | --- | --- |
| `request.invalid` | 422 | 否 | 请求内容不符合要求：字段缺失、类型或长度不对（自动检查）；或业务检查不通过（如密码不符合规则、时间点不合理、声音格式不对、游标无效、查询条件不对） | 自动检查：`fields`（字段名列表）；业务检查：有的带 `field`，个别带 `reason`、`max`、`value` | 改正后再发；有 `field` / `fields` 时在对应输入框旁提示 | `admin.json` · `DELETE /admin/config/mail` |
| `request.csrf_failed` | 403 | 否 | ① 请求带 `Origin` 头，但不是本站网站或已登记的插件；② 用网站登录（Cookie）发修改类请求（POST / PATCH / PUT / DELETE）时，`x-vco-csrf` 头没带或不对；③ 管理后台：来源不是管理后台网站，或 `x-vco-csrf` 头没带或不对 | 无 | 刷新页面重新取得页面凭证后再试 | `admin.json` · `GET /admin/me` |
| `request.too_large` | 413 | 否 | 请求体超过上限：普通接口 8 MB；上传插件安装包接口按设置 `release_upload_max_mb` 另算。报了大小的请求直接拒绝，不报大小（分块发送）的边收边数、超了就拒绝 | 无 | 减小内容后再发 | `admin.json` · `POST /admin/release/upload` |
| `not_found` | 404 | 否 | 要操作的对象不存在，或不属于当前账户（越权和不存在回答相同，不透露对象是否存在）；也包括请求里引用的对象（如 `video_id`、模型配置、句子）不存在 | 引用的对象不存在时多数带 `field`（上报观看位置时引用的视频或资料库条目不存在，不带） | 提示“找不到或没有权限”；插件收到任务的 `not_found` 时把这个任务从本地记录里去掉 | `admin.json` · `DELETE /admin/prices/{price_id}` |
| `service.unavailable` | 503 | 是 | ① 后端太忙：等数据库名额超时（任何接口都可能）；② 插件安装包信息读不到，或安装包文件不见了、被改动（查询最新版本、下载安装包）；③ 测试连接：同时在等模型回答的太多（每个后端进程 `profile_test_concurrent` 个），或调用完拿回数据库名额超时（这次结果和费用不写，api.md 5.4）。发信失败在后端内部也用这个码，但都被调用它的程序接住、只记日志（注册照常完成、找回密码的链接作废；后台发测试信回答 200 并在结果里写 `ok: false`），不会回答给接口调用方 | 无 | 稍后重试 | `extension.json` · `GET /extension/download` |
| `internal` | 500 | 是 | 程序出了没预料到的错误 | 无 | 稍后重试；仍然不行时凭 `request_id` 查后端日志 | `admin.json` · `POST /admin/admins/{admin_id}/reset-password` |

### 3.2 登录与账户

| 错误码 | HTTP | 可重试 | 什么情况下出现 | `details` | 调用方该怎么处理 | 示例 |
| --- | --- | --- | --- | --- | --- | --- |
| `auth.required` | 401 | 否 | ① 需要登录的接口没带登录凭证；② 只允许网站登录调用的接口，用插件令牌调用；③ 登录有效但账户已不存在 | 无 | 引导登录；插件按登录已失效处理 | `auth.json` · `POST /auth/extension/code` |
| `auth.session_expired` | 401 | 否 | 带了登录凭证（插件令牌或网站 Cookie），但已过期、已作废或不认识；“必须先改密码”的会话在改密码时已被作废 | 无 | 按登录已失效处理：插件清掉本地登录、请用户重新登录（插件平时在令牌到期前 60 秒主动换新，不是收到这个码才换；只有推送被 401 拒绝时先用 `GET /me` 确认一次）；网站回到登录页 | `jobs.json` · `POST /jobs/{job_id}/audio-segments` |
| `auth.password_change_required` | 403 | 否 | 管理员重置了这个用户的密码，用户还没改密码：除了看自己的信息、改密码和退出，其他接口一律拒绝 | 无 | 带用户去改密码页 | `auth.json` · `POST /auth/extension/code` |
| `auth.captcha_invalid` | 400 | 否 | 图形校验码答错了，或这张校验码不存在、已用过。每张只能用一次，错了也作废 | 无 | 换一张校验码请用户重新输入 | `admin.json` · `POST /admin/auth/login` |
| `auth.captcha_expired` | 400 | 否 | 图形校验码已过期（这张同时作废） | 无 | 同上 | `auth.json` · `POST /auth/password-reset` |
| `auth.bad_credentials` | 400 | 否 | 用户登录：邮箱不存在或密码不对（两种情况回答相同、同样计数） | 无 | 提示“邮箱或密码不正确”，换一张校验码 | `auth.json` · `POST /auth/login` |
| `auth.login_locked` | 429 | 是 | 用户登录：同一邮箱从同一来源连续输错到上限（设置 `login_max_failures`，默认 5 次），这个来源被锁定（`login_lock_s`，默认 15 分钟）；锁定期间再登录直接回答这个码，不核对密码 | `retry_after_s`（还要等几秒）、`minutes`（向上取整的分钟数） | 提示“请 N 分钟后再试” | `auth.json` · `POST /auth/login` |
| `auth.rate_limited` | 429 | 是 | 按来源或按人的次数限制到了上限（每小时一个时间段）：取校验码、登录失败次数（用户登录和管理后台登录各自计）、插件上报安装、每人点“测试连接”的次数；另外同一份模型配置正在测试时再点“测试连接”也回答这个码。申请找回密码的次数超限**不**回答这个码：接口照常回答“已发送”，只是不发信、记一条记录 | `retry_after_s` | 提示“操作太频繁”，至少等 `retry_after_s` 秒 | `admin.json` · `POST /admin/auth/login` |
| `auth.register_limited` | 429 | 是 | 同一来源一小时内注册次数到上限（`register_per_ip_hour`） | `retry_after_s` | 提示稍后再试 | `auth.json` · `POST /auth/register` |
| `auth.email_taken` | 409 | 否 | 注册：这个邮箱已注册（含两个请求同时注册同一邮箱时的后一个）。校验码已作废 | 无 | 提示“已注册”，引导登录或找回密码 | `auth.json` · `POST /auth/register` |
| `auth.account_disabled` | 403 | 否 | 账户已被管理后台停用：密码登录时密码正确才说明；Google 登录时对应的账户已停用（这时只出现在跳转的地址里） | 无 | 提示“这个账号已停用” | `auth.json` · `POST /auth/login` |
| `auth.reset_unavailable` | 503 | 否 | 申请找回密码时，当前没有可用的发信方式 | 无 | 提示“当前还不支持找回密码” | `auth.json` · `POST /auth/password-reset` |
| `auth.reset_invalid` | 400 | 否 | 找回密码的链接不能用：不存在、已用过、已被新链接取代、已过期，或账户不存在、已停用（令牌没带或超过 128 字时由接口定义先挡住，回答 `request.invalid`） | 无 | 提示“链接已失效”，引导重新申请 | `auth.json` · `POST /auth/password-reset/check` |
| `auth.google_not_configured` | 503 | 否 | 这个服务没有配置 Google 登录。发起登录、回调时只出现在跳转的地址里；只有绑定接口 `POST /me/identities/google` 按统一格式回答 503 | 无 | 提示改用邮箱和密码 | — |
| `auth.google_failed` | 400 | 否 | Google 登录没有完成：不是这个浏览器发起的、登录请求已过期或已用过、向 Google 换取身份失败、身份校验不通过、Google 邮箱未验证，或绑定请求里没有对应的账户 | 无 | 只出现在回调跳转的地址里（`?error=`）；提示重试或改用邮箱 | — |
| `auth.google_cancelled` | 400 | 否 | 用户在 Google 页面取消。**不会作为接口的错误回答出现**：回调直接跳转到 `/login?error=auth.google_cancelled` | — | 登录页按地址里的码显示提示 | — |
| `auth.account_uses_other_method` | 409 | 否 | Google 登录：这个邮箱已经用邮箱密码注册过，不自动合并 | `method: "email"`（因为是跳转，调用方拿不到） | 只出现在回调跳转的地址里；提示用原来的方式登录后再到设置里绑定 | — |
| `auth.identity_in_use` | 409 | 否 | 绑定 Google：这个 Google 账户已绑定到别的账户，或当前账户已经绑定了一个 Google 账户 | 无 | 只出现在回调跳转的地址里；提示已被绑定 | — |
| `auth.last_identity` | 409 | 否 | 解除登录方式：只剩最后一种，不能解除 | 无 | 提示至少保留一种 | `me.json` · `DELETE /me/identities/{identity_id}` |
| `auth.exchange_invalid` | 400 | 否 | 插件用一次性登录码换令牌失败：登录码不存在、已用过、已过期；校验值对不上；账户不存在、已停用或必须先改密码；发出登录码的那份网站登录已失效。除了登录码本身不存在、已用过、已过期这几种，其余失败都会同时把登录码作废（只能用一次，防止反复猜） | 无 | 插件提示重新点“登录 / 注册” | `auth.json` · `POST /auth/extension/exchange` |
| `auth.refresh_invalid` | 401 | 否 | 插件刷新令牌失败：令牌不认识；会话已作废或已过期；账户不存在或已停用；这个刷新令牌已经用过（重复使用，可能被窃取：这一份插件登录同时整个作废） | 无 | 插件按登录失效处理，请用户重新登录 | `auth.json` · `POST /auth/refresh` |
| `terms.version_outdated` | 409 | 否 | 注册或同意协议时，提交的协议版本不是当前版本 | `current_version` | 重新显示新版协议，请用户阅读后再同意 | `auth.json` · `POST /auth/register` |

### 3.3 模型配置

| 错误码 | HTTP | 可重试 | 什么情况下出现 | `details` | 调用方该怎么处理 | 示例 |
| --- | --- | --- | --- | --- | --- | --- |
| `profile.endpoint_invalid` | 422 | 否 | 服务地址不合格：读不出地址（如方括号不配对）、不是完整的 http / https 地址、地址里带账号密码、带查询参数或 `#…` 片段（提示文字都写“查询参数”）、端口写错（不是数字或超过 65535）；或者过了下一行的 https、端口检查之后，域名格式不对（如连续两个点、某一段超过 63 个字，ISS-216）、域名无法解析。`http://` 开头、又不在放行名单里的地址先回答 `profile.endpoint_blocked`，不会走到域名格式这一步 | 无 | 请用户填完整有效的地址 | `model-profiles.json` · `POST /model-profiles` |
| `profile.endpoint_blocked` | 422 | 否 | 地址限制：不是 https、端口不在允许范围、主机直接写成内网或保留地址的 IP、域名解析到内网或保留地址、域名解析不出任何地址。公共实例上所有地址都受限；非公共实例上只有放行名单（设置 `model_endpoint_allowlist`）里的地址不受限 | 无 | 提示只接受能访问的 HTTPS 地址 | `model-profiles.json` · `POST /model-profiles` |
| `profile.key_required` | 422 | 否 | 保存配置时没填密钥，而以前没存过密钥、或服务地址 / 协议改了（旧密钥不能用在新服务上）；测试连接时这份配置没有密钥 | 无 | 请用户重新输入密钥 | `model-profiles.json` · `POST /model-profiles` |
| `profile.model_duplicate` | 422 | 否 | 翻译和语音识别两份配置填了相同的模型名称（不分大小写） | `field: "model"` | 在模型名称旁提示 | `model-profiles.json` · `POST /model-profiles` |
| `profile.changed_during_test` | 409 | 否 | “测试连接”期间这份配置被改了或密钥被删了：这次结果不采用（费用照记） | 无 | 提示重新测试 | `model-profiles.json` · `POST /model-profiles/{profile_id}/test` |

### 3.4 模型服务出错（`model.*`，12 个）

**这一组不会作为接口的错误回答出现**（后端没有任何地方把它们当接口错误抛出，表里的 HTTP 状态实际用不到）。它们出现在三个地方：

- 模型配置的 `test_error_code` 字段：“测试连接”接口回答 200，结果失败时把原因写在这个字段里；
- 任务的 `error_code`：只有下面标了“任务”的 5 个，见第五节；
- 推送事件 `job.warning` 的 `code`：只有 `model.rate_limited`，见 [events.md](events.md)。

| 错误码 | 登记的 HTTP / 可重试 | 什么情况下出现 | 出现在 |
| --- | --- | --- | --- |
| `model.auth_failed` | 400 / 否 | 模型服务回答 401、403，或 Gemini 用 400 说明密钥无效 | 测试结果、任务 |
| `model.quota_exceeded` | 400 / 否 | 余额或额度不足：402；429 且是服务商的余额类错误码；400 且说明余额过低或未开通计费 | 测试结果、任务 |
| `model.rate_limited` | 429 / 是 | 服务商限流（429，非余额类）。服务商给了等待时间时一并记下 | 测试结果（另带 `retry_after_s`）、任务、`job.warning` |
| `model.not_found` | 400 / 否 | 模型服务回答 404（模型名或地址不对） | 测试结果、任务 |
| `model.unexpected_redirect` | 502 / 否 | 模型服务回答跳转（3xx）；VCO 不跟随跳转。任务处理时，配置的服务地址已不符合地址规则、连接那一刻地址指向内网、或域名不存在，也记这个码 | 测试结果、任务 |
| `model.timeout` | 504 / 是 | 等模型服务回答超时（结果未知，可能已收费） | 测试结果 |
| `model.network_error` | 502 / 是 | 连不上模型服务（连接失败、连接超时），请求发出后连接半路断开，或回答 530（隧道后面的服务已停） | 测试结果 |
| `model.provider_error` | 502 / 是 | 模型服务回答 5xx | 测试结果 |
| `model.invalid_response` | 502 / 否 | 模型服务的回答读不懂（不是预期的格式），或其他没归类的状态码 | 测试结果 |
| `model.echo_mismatch` | 422 / 否 | 测试翻译模型：能连上，但没有照原样抄回原文 | 测试结果 |
| `model.not_for_subtitles` | 422 / 否 | 测试连接：实时转写类模型（名称以 `gpt-realtime`、`gpt-live-transcribe` 开头）不返回每句时间，不能用于字幕。不发请求、不收费 | 测试结果 |
| `model.free_tier_too_limited` | 422 / 否 | 测试连接：名称以 `gemini-3.5-transcribe` 开头的专用转写模型，不对接。不发请求、不收费 | 测试结果 |

测试连接时地址检查有两种结果：发请求之前的检查不通过，接口直接回答 422 `profile.endpoint_blocked` / `profile.endpoint_invalid`；连接那一刻才发现地址指向内网或域名不存在，接口回答 200，`test_error_code` 写这两个码（与保存时相同的说明）。

另有一个码 `model.refused`（模型拒答）**不登记，不在上表里**（ISS-232，用户 2026-11-24 决定）：它只在用量记录里出现。Anthropic 协议的翻译调用中，模型服务回答 200、`stop_reason` 为 `refusal` 时产生；这次调用按服务给的 token 记用量，用量记录的 `error_code` 写这个码（翻译任务和测试连接都会写）。它不作为接口的错误回答，也不进任务的 `error_code`：任务继续，这一批句子记为没翻译成功，被拒句数记在 `refused_cues`。测试连接对外改报 `model.invalid_response`。用量接口不回答 `error_code`；看板把这条算作失败，原因归“其他”。说明书检查把它列为“已知未登记”，每次提醒（[README](README.md)“说明书检查”）。

### 3.5 翻译任务、声音、字幕

| 错误码 | HTTP | 可重试 | 什么情况下出现 | `details` | 调用方该怎么处理 | 示例 |
| --- | --- | --- | --- | --- | --- | --- |
| `job.idempotency_conflict` | 409 | 否 | 建任务：同一个 `Idempotency-Key` 以前用过，但请求内容不同（含两个请求同时到达时的冲突） | 无 | 换一个新的 `Idempotency-Key` 重新发 | `jobs.json` · `POST /jobs` |
| `job.active_exists` | 409 | 否 | 建任务：这个账户已有一个进行中的任务（每人同时只能有一个） | `active_job_id` | 插件按 `active_job_id` 处理已有的任务（先停止或接着看） | `jobs.json` · `POST /jobs` |
| `job.invalid_transition` | 409 | 否 | 任务当前状态不允许这个操作：状态转换不在规则表里；“恢复”时任务不在“需要处理”；上传字幕时任务不是字幕路径，或状态不在可上传的范围（`to` 为 `source_track`）；上传字幕时任务在“需要配置”、内容又不合格（不能直接转为失败：`from` 为 `blocked_configuration`、`to` 为 `failed`） | `from`（当前状态）、`to` | 重新读任务状态后再决定；插件遇到上传字幕的 `blocked_configuration` → `failed` 时停止任务、显示“这份字幕无法使用”（api.md 3.9，ISS-208） | `jobs.json` · `POST /jobs/{job_id}/resume` |
| `job.source_exists` | 409 | 否 | 上传字幕：这个任务已经有字幕，而且这次上传的内容和原来的不同（内容相同按重复上传处理，回答 200）。“接着做”的任务第一次上传、内容与原来不同时不回答这个码：任务结束（`source.changed`），接口回答 200、`accepted: false` | 无 | 不用再传 | `jobs.json` · `POST /jobs/{job_id}/source-track` |
| `version.not_continuable` | 409 | 否 | 这一份字幕不能接着做。接着做自己的：不存在、不是本人的、不是“部分字幕”、真实模式下是模拟生成的，或与这次请求对不上（视频、目标语言、领域、源语言、来源）。补上别人共享的字幕缺的部分：不存在、其实是本人的、已不再共享（且以前没拿到过）、已完整、是模拟生成的、一句定稿字幕都没有，或与这次请求对不上 | 无 | 提示不能接着生成，可重新生成一份 | `jobs.json` · `POST /jobs` |
| `audio.chunk_conflict` | 409 | 否 | 上传声音：同一段以前传过，但这次的校验值、格式或起止位置不同 | 无 | 插件停止上传 | `jobs.json` · `POST /jobs/{job_id}/audio-segments` |
| `audio.not_accepting` | 409 | 否 | 任务现在不收声音：不是录音路径、状态不在接收范围或采集已结束；这个任务的声音总长超过上限（3 小时）；旧版插件用已停用的接口 `POST /jobs/{job_id}/audio-chunks` 上传 | `status`（任务状态）；`reason`：`too_long` 超过总长、`client_outdated` 旧接口 | 看 `status`：是 `blocked_configuration`（任务在“需要处理”）时暂停上传、不停止录音，任务恢复后换一段继续；其余情况停止录音和上传 | `jobs.json` · `POST /jobs/{job_id}/audio-chunks` |
| `audio.rate_limited` | 429 | 是 | 上传声音太快：最近一分钟收到的声音超过上限（正常播放的声音 150 秒；提前拿到的声音 300 秒） | `retry_after_s: 5` | 等 `retry_after_s` 秒后重传同一段。插件：录音页面按 `retry_after_s` 等（不足 1 秒按 1 秒；没给、不是有效正数或大到算不出时按 5 秒；不设上限，后端给多大就等多久，PLAN-029-v1 修订 1），其他可重试的失败仍 1 秒；停止录音后最后 3 秒内照旧每 1 秒重试；关页时的最后一段由插件后台隔 0.3 秒、最多传 3 次（含第一次；关页后最多等它 1.5 秒），不按 `retry_after_s`（PLAN-029-v1 Q1、Q2、修订 1） | `jobs.json` · `POST /jobs/{job_id}/audio-segments` |
| `events.cursor_expired` | 410 | 否 | 订阅推送时给的位置之后的事件已被清理（事件保留 24 小时，设置 `event_retention_hours`） | `last_event_seq`（任务最新的事件序号） | 先读快照 `GET /jobs/{job_id}/snapshot`，再从快照的 `last_event_seq` 起订阅 | `jobs.json` · `GET /jobs/{job_id}/events` |
| `video.invalid` | 422 | 否 | 识别视频：视频编号（或 X 的帖子、媒体编号）格式不对；探测结果里的字幕语言代码无效 | 无 | 提示无法识别这个视频 | `videos.json` · `POST /videos/resolve` |
| `library.nothing_to_export` | 409 | 否 | 导出：这一份一句可导出的内容都没有 | 无 | 提示还没有可导出的内容 | `library.json` · `GET /library/{item_id}/export` |
| `library.not_shareable` | 409 | 否 | 开启或撤销共享被拒绝（来自共享的一项撤销时也回答它） | `reason`：`not_owner` 这一项来自别人的共享；`simulated` 模拟生成的；`no_content` 没有译文；`below_threshold` 部分字幕还不到共享门槛 | 按 `reason` 提示 | `library.json` · `PUT /library/{item_id}/sharing` |

## 四、管理后台错误码（27 个）

只出现在 `/admin/…` 接口。文字在管理后台的中英语言包里。

| 错误码 | HTTP | 可重试 | 什么情况下出现 | `details` | 调用方该怎么处理 | 示例（都在 `admin.json`） |
| --- | --- | --- | --- | --- | --- | --- |
| `admin.bad_credentials` | 400 | 否 | 后台登录：账号不存在或密码不对（回答相同、同样计数） | 无 | 提示“账号或密码不正确”，换校验码 | `POST /admin/auth/login` |
| `admin.login_locked` | 429 | 是 | 后台登录：同一账号从同一来源连续输错到上限（`admin_login_max_failures`，默认 5 次），这个来源锁定（`admin_login_lock_s`，默认 15 分钟） | `retry_after_s`、`minutes` | 提示稍后再试 | `POST /admin/auth/login` |
| `admin.disabled` | 403 | 否 | 后台登录：这个管理员已停用（密码正确时才说明） | 无 | 提示账号已停用 | `POST /admin/auth/login` |
| `admin.session_expired` | 401 | 否 | 后台登录已失效：没带登录凭证；会话不存在或已作废；超过 `admin_idle_s`（默认 30 分钟）没有操作；从登录起超过 `admin_session_max_s`（默认 12 小时）；管理员已不存在或已停用（含操作排队期间被停用、被重置密码） | 太久没操作时 `reason: "idle"` | 回到后台登录页 | `DELETE /admin/config/mail` |
| `admin.password_change_required` | 403 | 否 | 这个管理员必须先改密码（默认管理员首次登录、新建的管理员首次登录、被重置密码后）：其他后台接口一律拒绝 | 无 | 带去改密码页 | `GET /admin/admins` |
| `admin.forbidden` | 403 | 否 | 管理员没有这个接口所属菜单的权限。每次拒绝都记一条操作记录 | `menu`（菜单名） | 提示没有权限 | `DELETE /admin/config/mail` |
| `admin.conflict` | 409 | 否 | 提交时带的版本号和数据库里的不一样（别人先改过了）：管理员、角色、模型选项（含上移下移时相邻那一行变了）、发信设置、价格、发布状态；退回版本时目标就是当前版本 | 无 | 提示“已被别人修改”，刷新后重新改；用户填的内容没有保存 | `DELETE /admin/config/mail` |
| `admin.last_super` | 409 | 否 | 这次修改会让系统里没有可用的超级管理员 | 无 | 提示不能这样改 | — |
| `admin.self_disable` | 409 | 否 | 停用自己 | 无 | 提示不能停用自己 | `POST /admin/admins/{admin_id}/disable` |
| `admin.self_reset` | 409 | 否 | 在管理员列表里重置自己的密码 | 无 | 提示改用“修改密码” | `POST /admin/admins/{admin_id}/reset-password` |
| `admin.self_super` | 409 | 否 | 去掉自己的超级管理员角色。记一条操作记录 | 无 | 提示不能这样改 | `PUT /admin/admins/{admin_id}/roles` |
| `admin.account_taken` | 409 | 否 | 新建管理员：账号已存在 | 无 | 在账号旁提示 | `POST /admin/admins` |
| `admin.role_taken` | 409 | 否 | 新建或修改角色：已有同名角色 | 无 | 在名称旁提示 | `POST /admin/roles` |
| `admin.role_in_use` | 409 | 否 | 删除角色：还有管理员在用 | `admins`（在用的管理员账号列表） | 提示先改掉这些管理员的角色 | `DELETE /admin/roles/{role_id}` |
| `admin.role_locked` | 409 | 否 | 修改或删除超级管理员角色 | 无 | 提示不能修改或删除 | `DELETE /admin/roles/{role_id}` |
| `admin.super_only` | 403 | 否 | 只有超级管理员能做的操作由其他管理员发起（如修改有人在用的角色、修改模型的服务地址等）。记一条操作记录 | 无 | 提示只有超级管理员能做 | `POST /admin/admins` |
| `admin.out_of_scope` | 403 | 否 | 非超级管理员的操作涉及自己没有的菜单权限。记一条操作记录 | 无 | 提示不能这样改 | `DELETE /admin/roles/{role_id}` |
| `admin.model_taken` | 409 | 否 | 模型管理：同一服务类型下已有这个模型（不分大小写） | 无 | 在模型名旁提示 | `POST /admin/models` |
| `admin.model_locked` | 409 | 否 | 模型管理：修改或停用“WhisperX（自建）”那一行 | 无 | 提示这一行不能改 | `POST /admin/models/{option_id}/enabled` |
| `admin.price_taken` | 409 | 否 | 价格：这个服务商下已有这个模型的价格 | 无 | 提示已存在 | `POST /admin/prices` |
| `admin.price_fetch_expired` | 409 | 否 | 采用官网价格：这次价格对比的凭据不对、被改过或已过期 | 无 | 提示重新获取 | `POST /admin/prices/apply` |
| `admin.price_odd` | 409 | 否 | 采用官网价格：这一条官网价格被标为异常，不能直接保存 | 无 | 提示到官网核对后手动填 | `POST /admin/prices/apply` |
| `admin.mail_password_required` | 409 | 否 | 发信设置：需要重新填发信密码 | `field: "password"`；`reason`：`changed` 改了服务器 / 端口 / 加密方式 / 账号，`missing` 还没保存过密码或已保存的密码解不开 | 在密码框旁提示 | `POST /admin/config/mail/test` |
| `admin.mail_test_limited` | 429 | 是 | 发测试信：这个管理员在同一个 UTC 整点小时内发的次数到上限（`mail_test_per_admin_hour`） | `retry_after_s` | 提示稍后再试 | `POST /admin/config/mail/test` |
| `admin.mail_host_blocked` | 422 | 否 | 公共实例上，发信服务器地址解析到了内网或本机 | 无 | 提示不能用内网或本机地址 | `POST /admin/config/mail/test` |
| `admin.release_invalid` | 422 | 否 | 插件安装包检查不通过，或不能发布、不能退回 | `reason`：上传检查 `too_large`、`not_zip`、`unsafe_path`、`no_manifest`、`bad_manifest`、`bad_version`、`not_newer`（不高于当前版本）、`used_before`（不高于发布过的最高版本）、`no_key`、`wrong_origin`、`origin_count`、`dev_build`；发布 `published`（这个版本发布过），以及再查一次的 `not_newer`、`used_before`；退回 `file_missing`（文件不见了或被改动）。另带 `v`、`c`、`m` 等版本号 | 按 `reason` 提示 | `POST /admin/release/upload` |
| `admin.release_store_failed` | 503 | 是 | 安装包保存到文件夹失败（磁盘满、没有权限等） | 无 | 稍后重试 | `POST /admin/release/upload` |

## 五、任务错误码（17 个）

任务错误码不是接口的错误回答，而是任务自己的 `error_code` 字段（任务信息、快照、推送事件 `job.state`、`configuration.required` 和结束事件里都有），说明任务为什么进入“需要处理”（`blocked_configuration`）、失败（`failed`）或被自动停止（`cancelled`）。

- 进入“需要处理”时，`details.purpose`（`translation` 或 `asr`）说明是翻译还是语音识别这一边的问题；任务信息里对应 `error_purpose`。删除密钥或配置导致的不带 `purpose`。
- 界面文字：`job_error.<码>`；`model.*` 这 5 个在语音识别一边时用 `job_error.asr.<码>`。
- 用户处理好之后调用“恢复”（`POST /jobs/{job_id}/resume`），任务重新检查配置后继续。

| 错误码 | 任务转为 | 什么情况下出现 | 调用方该怎么处理 |
| --- | --- | --- | --- |
| `configuration.translation_missing` | 需要处理 | 任务没有翻译服务的配置 | 引导用户去配置翻译服务，再恢复 |
| `configuration.asr_missing` | 需要处理 | 录音路径的任务没有语音识别服务的配置 | 引导配置语音识别，再恢复 |
| `configuration.profile_missing` | 需要处理 | 任务用的模型配置已不存在或不属于本人；用户删除配置时，用到它的进行中任务立刻转为这个状态 | 引导重新配置，再恢复（恢复时改用当前的配置） |
| `configuration.key_missing` | 需要处理 | 任务用的配置没有密钥；用户删除密钥时，用到它的进行中任务立刻转为这个状态 | 引导重新填密钥，再恢复 |
| `configuration.capability_unverified` | 需要处理 | 任务用的配置没有通过“测试连接”（翻译或带时间的语音识别能力不是“支持”） | 引导去测试连接，再恢复 |
| `model.auth_failed` | 需要处理 | 处理中模型服务说明密钥无效或没有权限 | 引导更换密钥，再恢复 |
| `model.quota_exceeded` | 需要处理 | 处理中模型服务说明余额或额度不足 | 引导充值，再恢复 |
| `model.not_found` | 需要处理 | 处理中模型服务说明找不到模型或地址 | 引导检查模型名称和地址，再恢复 |
| `model.unexpected_redirect` | 需要处理 | 处理中模型服务回答跳转；或配置的服务地址已不符合地址规则、连接时指向内网、域名不存在 | 引导改成可用的最终地址，再恢复 |
| `model.rate_limited` | 需要处理 | 模型服务连续限流超过 8 次（之前每次限流只发 `job.warning` 并自动等待重试）。代码里有 3 处写这个转换（`vco/worker/engine.py` 的 `_limited` 有识别和翻译两个调用方），其中 `vco/worker/audio.py` 的 `apply_asr` 那一处按调用关系走不到，见第七节第 5 条 | 提示服务商一直在限流，稍后恢复 |
| `source.invalid` | 失败 | 上传的字幕检查不通过（时间或内容异常）；`details.reason` 是具体原因 | 提示这份字幕无法使用 |
| `source.track_missing` | 失败 | 字幕路径的任务进入“等字幕”状态后约 120 秒仍没有收到插件上传的字幕 | 提示没有收到字幕，可重新开始 |
| `source.changed` | 失败（当前状态不能转失败时为已停止） | 接着做时，视频的人工字幕已被作者修改，不能在原来的字幕上接着生成 | 提示可以只看原来的字幕，或重新生成一份 |
| `translation.all_failed` | 失败 | 字幕路径处理完时一句都没有翻译成功 | 提示全部没有翻译成功 |
| `capture.no_audio` | 失败 | 录音路径一点声音都没有收到：等第一包声音时采集已结束，或 5 分钟没有声音也没有心跳；收尾时一段声音都没有 | 提示没有收到声音 |
| `job.blocked_expired` | 已停止 | “需要处理”超过时限（设置 `blocked_expire_h`，默认 24 小时）没有恢复也没有停止，自动停止；已生成的字幕保存为部分字幕 | 提示已自动停止 |
| `job.internal_error` | 失败（“需要处理”中的为已停止） | 处理这个任务时程序连续出错到上限（设置 `worker_job_error_limit`，默认 5 次），自动停止；已生成的字幕保存为部分字幕 | 提示处理时多次出错已停止 |

## 六、规则出处

- 统一错误格式：[产品需求与架构](../product-and-architecture.md) 10.1。
- 登录锁定按“账号 + 来源”：11.1，PLAN-015-v1-C2（Q1 后台、Q2 用户）。
- 注册、密码登录、校验码：F04.9；找回密码 `auth.reset_*`：F04.10。
- 停用账号、重置密码后先改密码（`auth.account_disabled`、`auth.password_change_required`）：F18.2。
- 模型配置：`profile.changed_during_test` PLAN-015-v1-A2 Q3（ISS-135）；`model.echo_mismatch` ISS-133；`profile.model_duplicate` ISS-014；不对接的模型 PLAN-004-v3-S2c（ISS-020、ISS-024）。
- 模型服务出错的归类：PLAN-015-v1-A3（DEC-011、ISS-136、ISS-137）。
- 人工字幕路径的任务错误码：F07.2；录音路径与 `audio.*`：F07.3。
- `version.not_continuable`、`source.changed`：F09.3；`job.blocked_expired`：F09.2（时限为用户 2026-10-12 Q1 决定）；`job.internal_error`：PLAN-015-v1-C1 Q3。
- `library.nothing_to_export`：F10.3；`library.not_shareable`：F11.1。
- 任务状态与“需要处理”：8.4。
- 管理后台：登录与权限 F18.1；权限管理的拒绝与操作记录 `admin.super_only`、`admin.out_of_scope`、`admin.self_super`、`admin.self_reset` PLAN-015-v1-A1；模型管理 F18.4（WhisperX 那一行不能改名、停用为 Q7）；价格 F18.5；发信设置 F18.6（重新填密码 Q2、测试信上限 Q5；内网地址 PLAN-015-v1-C2 Q8）；发布管理 F18.7（上传检查的原因清单在 `vco/domain/release.py` 的 `REASONS`）。

## 七、对不上的地方（R2 核对时发现）

| # | 发现 | 说明书的写法 | 处置 |
| --- | --- | --- | --- |
| 1 | `profile.protocol_unsupported_for_purpose`、`model.not_yet_supported` 登记了、语言包里也有文字，但后端代码里没有任何地方产生 | 已从第三节去掉 | 用户 2026-11-13 决定删除，2026-11-14 确认做法（“同意删除”）。2026-11-14 已删除（ISS-199）：后端登记表、三种语言包及补充文件、导出清单 |
| 2 | `model.*` 12 个登记了 HTTP 状态和“可重试”，但它们从不作为接口错误回答，这些状态实际用不到 | 写明出现在测试结果、任务、提示事件里 | 纯清单类 |
| 3 | 地址不存在、方法不对时回答框架默认的 `{"detail": …}`，不是架构文档 10.1 说的统一格式；前端共用工具把它当成 `internal` | 按代码写在第一节 | ISS-198：用户 2026-11-13 决定保持现状 |
| 4 | `auth.google_cancelled` 登记了 400，但只作为跳转地址里的参数出现，不作为接口回答 | 按代码写 | 纯清单类 |
| 5 | 语音识别被限流的处理在 `vco/worker/engine.py` 的 `_apply_asr` 里已先做完并返回，所以 `vco/worker/audio.py` 的 `apply_asr` 里同样的限流分支（含转“需要处理”和发 `job.warning`）按产品代码的调用关系走不到（全部调用处——含测试——里它只被 `engine.py` 的 `_apply_asr` 调用；按调用关系判断，没有运行验证） | 按实际会走到的写 | 多余代码，不影响行为；用户 2026-11-14 决定不改（“4、不用改”） |
| 6 | 改前：`audio.rate_limited` 带 `retry_after_s: 5`，插件平时 1 秒后重试（`apps/extension/src/capture/capture.ts` 的 `RETRY_MS`），关页时的最后一段每 0.3 秒重试、最多 3 次（`apps/extension/src/sw.ts` 的 `uploadTail`），都没有按 `retry_after_s` 等 | 3.5 节按改后写 | 不影响安全和费用（后端仍会拒绝过快的上传）。用户 2026-11-14 定 5 秒（ISS-200）；2026-11-14 已改（PLAN-029-v1）：录音页面按 `retry_after_s` 等，停止后最后 3 秒与关页最后一段保持原做法（Q1、Q2），见 3.5 节 |

## 八、变更记录

- 2026-11-13 按当时代码补写（PLAN-028-v2 R2）。
- 2026-11-14 删除两个不产生的错误码 `profile.protocol_unsupported_for_purpose`、`model.not_yet_supported`（ISS-199）：普通错误码 59 → 57，其中 `model.*` 13 → 12。
- 2026-11-14 插件收到 `audio.rate_limited` 时按 `retry_after_s` 等（ISS-200，PLAN-029-v1，含修订 1：不足 1 秒按 1 秒）：改 3.5 节该行与第七节第 6 条。
- 2026-11-14 `auth.reset_invalid` 删去“没带或太长”——这两种由接口定义先挡住，实际回答 `request.invalid`（PLAN-028-v2 R3 独立审查中-1，按代码 `vco/api/main.py` 的 `ResetTokenIn` 核实）。
- 2026-11-14 `job.invalid_transition` 补写上传字幕时“需要配置、内容不合格”的 `from` / `to` 组合与插件的做法（PLAN-030-v1，ISS-208；后端不变）。
- 2026-11-15 `library.not_shareable` 含义补上“撤销共享”（来自共享的一项，撤销时也回答它）（PLAN-028-v2 R5 独立审查低-12，按代码 `vco/app/sharing.py` 的 `set_sharing` 核实）。
- 2026-11-16 `admin.mail_password_required` 的 `missing` 补上“已保存的密码解不开”（主密钥换了时同样回答 `missing`）（PLAN-028-v2 R8 独立审查低-5，按代码 `vco/app/mail_settings.py` 的 `_password_for` 核实）。
- 2026-11-23 `profile.endpoint_invalid` 的“示例”一列：按重新采集的示例库（2026-11-23 重写）改为 `model-profiles.json` · `POST /model-profiles`，原来写“—”（PLAN-028-v2 R10）。
- 2026-11-23 `profile.endpoint_invalid`、`profile.endpoint_blocked` 的“什么情况下出现”补全（读不出地址、`#…` 片段、端口写错、内网 IP、解析不出地址，域名格式这一步在 https、端口检查之后）；`audio.rate_limited` 补“插件等待不设上限”（PLAN-028-v2 R10 独立审查低-10、建议-4，按代码 `vco/domain/endpoints.py`、`apps/extension/src/capture/capture.ts` 的 `retryWaitMs` 核实）。
- 2026-12-12 3.4 节写明 `model.refused` 不登记、只在用量记录里出现（ISS-232，用户 2026-11-24 选 B；PLAN-034-v1）。
- 2026-12-20 `admin.mail_test_limited` 写明按 UTC 整点小时计（ISS-260，PLAN-052-v1，按代码 `vco/app/common.py` 的 `rate_limit` 核实）。
