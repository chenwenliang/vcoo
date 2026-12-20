# 技术说明书 · 网络接口

写法与维护规则见 [README](README.md)。按当时的实际代码分段补写（PLAN-028-v2 R3–R7；管理后台运营部分 R8 写在 [api-admin-ops.md](api-admin-ops.md)）；与代码不一致时以代码为准，并登记问题。

| 部分 | 接口 | 状态 |
| --- | --- | --- |
| 一、通用约定 | 全部接口 | 已写（2026-11-14，R3；后面各段补充时再加；2026-11-15 R5 按 R3 审查建议-7 补 1.1 不用数据库的接口；2026-11-16 R7 按审查建议-1 在 1.3 补一句管理后台的登录） |
| 二、登录与账户 | `auth` 14 个、`me` 9 个 | 已写（2026-11-14，R3） |
| 三、翻译任务与字幕 | `jobs` 12 个，`subtitle-versions` 2 个，`videos`、`watch-progress`、`subtitle-matches`、`asr`、`languages`、`domains` 各 1 个，共 20 个 | 已写（2026-11-14，R4；2026-11-14 用户验收） |
| 四、资料库、共享、用量、条款 | `library` 10 个，`usage`、`legal` 各 1 个，共 12 个 | 已写（2026-11-15，R5；2026-11-15 用户验收） |
| 五、模型配置、插件、健康检查、开发用 | `model-profiles` 5 个，`model-options`、`health` 各 1 个，`extension` 4 个，`dev` 2 个，共 13 个 | 已写（2026-11-15，R6；2026-11-15 用户验收） |
| 六、管理后台 · 账户与权限 | `admin` 下的 `rules`、`captcha`、`me` 3 个、`auth` 2 个、`audit` 2 个、`admins` 6 个、`roles` 4 个、`users` 5 个，共 24 个 | 已写（2026-11-16，R7；2026-11-16 用户验收） |
| 七、管理后台 · 运营 | 其余 32 个 | 写在 [api-admin-ops.md](api-admin-ops.md)（2026-11-16，R8，2026-11-16 用户验收；写进本文件会到约 3000 行，按 PLAN-028-v2 第三节第 5 条拆出，修订 9） |

下文的地址都省略前缀 `/api/v1`。字段的类型、是否必填以 `packages/contracts/openapi.json`（由后端代码生成）为准，这里只写含义和规则。示例全部取自示例库 [`examples/`](examples/)（模拟环境，后端测试实际跑出来的；密码、令牌、校验码答案、登录码一律是 `<占位>`，邮箱和编号是固定替换值）。

## 一、通用约定

代码位置：路由 `services/backend/vco/api/main.py`，登录身份判断 `services/backend/vco/api/deps.py`。

### 1.1 回答

- 成功：HTTP 200（另有写明的除外），回答体是 JSON。
- 出错：统一格式 `{code, message, retryable, request_id, details}`，见 [errors.md](errors.md) 第一节；各接口可能出现的错误码写在各接口下面，含义和调用方处理见 errors.md。
- 回答头：`x-request-id`（请求头带了就沿用，否则后端生成 16 位；个别情况没有，见 errors.md 第一节）；没有另行设置时 `cache-control: no-store`。
- 任何接口都可能回答：`service.unavailable`（503，后端太忙，等数据库名额超过设置 `api_db_wait_s`，默认 10 秒；测试连接等模型回答期间把名额暂时还回去，见 5.4；不用数据库的接口 `GET /legal`、`/languages`、`/domains`、`/asr/self-hosted-spec` 和管理后台的 `GET /admin/rules` 不会回答它）、`request.too_large`（413，请求体超过 8 MB）、`internal`（500）；有请求体或参数的接口还可能回答 `request.invalid`（422，字段缺失、类型或长度不对，由接口定义自动检查，`details.fields` 是字段名列表）。下面各接口不再重复列出这几个，只列业务上会出现的（业务检查出来的 `request.invalid` 照列）。

### 1.2 数据库事务

- 每个请求一个数据库事务：处理成功才提交，回答在提交之后发出；出错时整个撤回。
- 例外（各接口写明）：有的步骤**先单独提交**，不随后面的错误撤回，例如图形校验码答错作废、登录输错计数、插件一次性登录码作废、Google 登录请求记为用过。
- 次数限制（`rate_limits` 表，按小时分段计数）在独立的短事务里计数，请求失败也照样算一次。

### 1.3 登录身份

后端认两种登录（管理后台另有自己的一种登录，与这两种完全分开，见 6.3）：

| 登录 | 怎么带 | 有效期 | 谁用 |
| --- | --- | --- | --- |
| 网站登录 | Cookie `vco_session`（网页脚本读不到；路径 `/api`；SameSite=Lax；网站地址是 https 时加 Secure） | 后端记录 30 天（设置 `web_session_ttl_s`），每次使用时距上次记录超过 1 小时就从这次起再顺延 30 天。但两个 Cookie 只在登录时设一次 30 天有效期、之后不再更新，所以**浏览器在登录 30 天后就丢掉登录**，要重新登录（见 2.9 第 3 条） | 网站 |
| 插件登录 | 请求头 `Authorization: Bearer <访问令牌>` | 访问令牌 15 分钟（`access_token_ttl_s`），用刷新令牌换新；插件会话 30 天（`refresh_token_ttl_s`），每次刷新从这次起再顺延 30 天 | 插件 |

- 带了 `Authorization: Bearer …`（不分大小写）时以它为准：令牌无效就回答 `auth.session_expired`，不会退回去看 Cookie。`Authorization` 是别的写法时不理会它，照常看 Cookie。
- 插件访问令牌是签名的令牌（HS256），里面有账户编号、会话编号；每次请求还要到数据库核对这份会话没被作废、没过期、属于同一账户。
- 网站登录发修改类请求（POST、PUT、PATCH、DELETE）时，要带请求头 `x-vco-csrf`，值等于 Cookie `vco_csrf`（网页脚本能读的那个，路径 `/`）；请求带 `Origin` 头时，它必须是本站网站（设置 `web_origin`）或已登记的插件来源。任一不满足回答 `request.csrf_failed`。网站的请求工具（`apps/web/src/app.tsx` 用 `createClient` 的 `csrf` 选项）自动带上。插件登录不做这项检查。
- 网站登录“只能改密码”：管理员重置了这个用户的密码之后，用户用管理员给的密码登录得到的网站登录带这个标记，只能看自己、改密码、退出，改完密码后恢复正常（F18.2）。

**每个接口的权限写法**（`deps.py`；按下表从上到下依次检查）：

| 写法 | 要求 | 不满足时 |
| --- | --- | --- |
| 不用登录 | — | — |
| 已登录（含只能改密码） | 带了网站或插件登录，并且有效；网站登录的修改类请求还要过上面的 `x-vco-csrf` 和来源检查 | 什么都没带：`auth.required`；带了但无效（过期、作废、不认识）：`auth.session_expired`；页面凭证或来源不对：`request.csrf_failed` |
| 已登录 | 同上，并且不是“只能改密码”的登录 | `auth.password_change_required` |
| 仅网站登录 | 同上，并且是网站登录（不是插件令牌） | `auth.required` |

**来源检查**：注册、登录、找回密码三个接口（共 5 个，各接口写明）不需要登录，但另外检查：请求带 `Origin` 头时必须是本站网站或已登记的插件来源，否则 `request.csrf_failed`。不带 `Origin` 的请求（非浏览器）不拦。

**跨源**：只对已登记的插件来源开放（设置 `extension_ids` 里的插件编号，来源是 `chrome-extension://<编号>`）：允许的方法 GET、POST、PATCH、DELETE，允许的请求头 `authorization`、`content-type`、`idempotency-key`、`last-event-id`，不带 Cookie。网站与后端同源（开发时由网站的开发服务转发）。

**“来源”指什么**：次数限制和登录锁定里说的“来源”是连到后端的对方地址（`request.client.host`，取不到时为 `unknown`）。后端服务按 uvicorn 的默认设置启动，只信任本机（`127.0.0.1`、`::1`）转发来的 `X-Forwarded-For`；部署在别的机器上的反向代理后面时，要另行设置（环境变量 `FORWARDED_ALLOW_IPS`），否则所有人的来源都是代理的地址。

### 1.4 安全记录

不少接口会写一条安全记录（表 `audit_log`：账户编号、操作名、对象编号、结果 `ok` / `denied` / `disabled` / `limited`；测试连接 `profile.test` 另有 `error` / `gone` / `changed`，见 5.4）。下面“影响”里写的 `account.create` 这类名字就是操作名。不记密码、令牌、邮箱。

## 二、登录与账户

### 2.1 一览

| 接口 | 用途 | 调用方 | 权限 |
| --- | --- | --- | --- |
| `GET /auth/rules` | 注册、登录的输入规则 | 网站 | 不用登录 |
| `GET /auth/captcha` | 取一张图形校验码 | 网站 | 不用登录 |
| `POST /auth/register` | 邮箱 + 密码注册，同时登录网站 | 网站 | 不用登录；来源检查 |
| `POST /auth/login` | 邮箱 + 密码登录网站 | 网站 | 不用登录；来源检查 |
| `POST /auth/password-reset` | 申请找回密码邮件 | 网站 | 不用登录；来源检查 |
| `POST /auth/password-reset/check` | 打开设置新密码页时检查链接 | 网站 | 不用登录；来源检查 |
| `POST /auth/password-reset/confirm` | 用找回链接设置新密码 | 网站 | 不用登录；来源检查 |
| `GET /auth/google/start` | 发起 Google 登录（跳转） | 浏览器直接打开 | 不用登录 |
| `GET /auth/google/callback` | Google 登录回来（跳转） | Google 跳回 | 不用登录 |
| `POST /auth/extension/code` | 网站给插件发一次性登录码 | 网站 | 仅网站登录 |
| `POST /auth/extension/exchange` | 插件用一次性登录码换令牌 | 插件 | 不用登录（凭登录码） |
| `POST /auth/refresh` | 插件换新令牌 | 插件 | 不用登录（凭刷新令牌） |
| `POST /auth/extension/revoke` | 插件退出 | 插件 | 不用登录（凭刷新令牌） |
| `POST /auth/logout` | 网站退出 | 网站 | 不要求登录有效 |
| `GET /me` | 看自己的账户信息 | 网站、插件 | 已登录（含只能改密码） |
| `POST /me/password` | 管理员重置后先改密码 | 网站 | 已登录（含只能改密码），并且是网站登录 |
| `DELETE /me` | 删除账户 | 网站 | 仅网站登录 |
| `GET /me/preferences` | 看偏好设置 | 插件 | 已登录 |
| `PATCH /me/preferences` | 改偏好设置 | 网站、插件 | 已登录 |
| `POST /me/terms` | 同意注册协议与隐私说明 | 网站 | 已登录 |
| `POST /me/identities/google` | 绑定 Google（返回跳转地址） | 网站 | 仅网站登录 |
| `DELETE /me/identities/{identity_id}` | 解除一种登录方式 | 网站 | 仅网站登录 |
| `GET /me/last-watched` | 上次看到哪个视频的哪里 | 网站 | 已登录 |

### 2.2 本节用到的设置

都在 `services/backend/vco/config.py`，括号里是默认值。

| 设置 | 含义 |
| --- | --- |
| `email_max_len`（100） | 邮箱最长字数（去掉首尾空格后） |
| `password_min_len`、`password_max_len`（6、20） | 密码长度；字符只能是英文字母、数字和键盘符号（ASCII 0x21–0x7E，不含空格），区分大小写 |
| `captcha_ttl_s`（300） | 图形校验码有效秒数 |
| `captcha_per_ip_hour`（120） | 同一来源每小时最多取几张校验码 |
| `register_per_ip_hour`（10） | 同一来源每小时最多注册几次 |
| `login_max_failures`、`login_lock_s`（5、900） | 同一邮箱从同一来源连续输错几次就锁这个来源多少秒 |
| `login_fail_per_ip_hour`（30） | 同一来源每小时最多输错几次（不分邮箱） |
| `password_reset_ttl_s`（900） | 找回密码链接有效秒数 |
| `reset_email_interval_s`、`reset_email_per_hour`（60、3） | 同一账户：两封找回邮件至少隔几秒；每小时最多几封 |
| `reset_per_ip_hour`（10） | 同一来源每小时最多申请几次找回 |
| `web_session_ttl_s`、`access_token_ttl_s`、`refresh_token_ttl_s` | 见 1.3 |
| `smtp_timeout_s`（15） | 发信时连接、每一步最多等几秒 |

代码里写死的：插件一次性登录码 60 秒（`vco/app/auth.py` 的 `EXT_CODE_TTL`）；Google 登录请求 10 分钟（`OAUTH_TTL`）。

### 2.3 共用的回答：账户信息

`GET /me`、`POST /me/password`、`POST /me/terms`、`DELETE /me/identities/{identity_id}` 直接回答它；注册、登录放在 `user` 里。由 `vco/app/account.py` 的 `me_view` 生成。

| 字段 | 含义 |
| --- | --- |
| `id` | 账户编号（`usr_` 开头） |
| `email` | 账户邮箱，保留注册时输入的大小写（只规范化域名）；Google 注册的是小写 |
| `created_at` | 注册时间（带时区的 ISO 时间） |
| `identities` | 登录方式列表，按添加时间排序：`id`（`idn_` 开头）、`provider`（`email` / `google`）、`email` |
| `preferences` | 偏好设置，字段见 2.6 `GET /me/preferences`。**这里没设置的字段是 `null`**（`GET /me/preferences` 里没设置的字段不出现） |
| `terms` | `accepted_version`：已同意的协议版本，从没同意过为 `null`；`current_version`：当前版本（现在是 `1.2`，`vco/domain/legal.py`）。两者不同时网站请用户重新同意 |
| `must_change_password` | 管理员重置过密码、用户还没改：`true` |

### 2.4 注册与密码登录

#### `GET /auth/rules` 注册与登录的输入规则

- **调用方与权限**：网站注册、登录、找回页；不用登录。
- **输入**：无。
- **输出**：`email_max_len`、`password_min_len`、`password_max_len`、`password_pattern`（密码字符的正则，与后端检查用的是同一条）、`mail_available`（现在有没有可用的发信方式：后台“配置管理”保存过发信设置就按后台的，否则按服务器配置文件；开发、测试环境的本机收件箱也算可用）、`reset_link_minutes`（找回链接有效几分钟）、`reset_resend_wait_s`（找回页“重新发送”要等几秒）。
- **影响**：只读。规则只在后端定义，网站据此即时提示，提交时后端再检查一遍。
- **错误**：无业务错误。
- **规则出处**：F04.9、F04.10、F18.6（发信设置）。
- **示例**（模拟环境，`tests/test_admin_config.py::test_migration_row_unconfigured_and_env_used`）：
  `{"email_max_len": 100, "mail_available": true, "password_max_len": 20, "password_min_len": 6, "password_pattern": "^[\\x21-\\x7e]+$", "reset_link_minutes": 15, "reset_resend_wait_s": 60}`
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R3）。

#### `GET /auth/captcha` 取一张图形校验码

- **调用方与权限**：网站的注册、登录、找回密码表单，每次提交都要一张新的（PLAN-009-v1 Q6）；不用登录。管理后台登录另有自己的取校验码接口，生成和核对用的是同一套做法（`vco/app/captcha.py`，见管理后台部分）。
- **输入**：无。
- **输出**：`captcha_id`（`cap_` 开头）；`image`（`data:image/png;base64,…`，140×48 像素）。答案 4 个字符，取自 `23456789ABCDEFGHJKMNPQRSTUVWXYZ`（去掉 0/O、1/I/L 这类容易看错的）；核对时不分大小写、去掉首尾空格。
- **影响**：
  - 新建一条校验码记录，5 分钟有效（`captcha_ttl_s`）；数据库只存答案的带密钥摘要。开发、测试环境另存答案原文，供开发用接口 `GET /dev/captcha-answer` 读取；正式环境不存。
  - 同一来源每小时计数，超过 `captcha_per_ip_hour` 回答 `auth.rate_limited`。
- **重复调用**：每次一张新的；旧的不作废，到期失效。
- **怎么用**：把 `captcha_id` 和用户输入的答案放进注册、登录、找回密码的请求。**每张只能核对一次**：核对时不论对错都作废；答错、过期、已用过、不存在都回答错误（见下面各接口）。答错、过期时作废先单独提交再回答错误；答对时作废随这次请求提交——用到校验码的接口在核对之后出错时都先提交再回答（程序意外出错 500 除外），所以答对的校验码同样不能再用。
- **错误**：`auth.rate_limited`（429，带 `retry_after_s`）。
- **规则出处**：F04.9、PLAN-009-v1 第四节、Q6；架构文档 11.1。
- **示例**（模拟环境，`tests/test_account.py::test_delete_account`）：`{"captcha_id": "cap_示例1", "image": "<省略>"}`；错误示例 `auth.rate_limited` 见 `examples/auth.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R3）。

#### `POST /auth/register` 注册

- **调用方与权限**：网站注册页；不用登录；来源检查（1.3）。
- **输入**：
  - `email`、`password`：规则见 2.2。
  - `captcha_id`、`captcha_answer`：一张新校验码和用户输入的答案。
  - `terms_version`：用户同意的协议版本，必须等于当前版本。
  - `ui_language`：界面语言 `zh` / `en` / `ja`，其他值或不填按 `en`。
  - `signup_via`（`web` / `extension`，注册入口）、`acquisition`（获取渠道：来源域名和 5 个推广参数）：看板统计用（F18.1b），格式不对只是不记，不影响注册。
- **输出**：`user`（账户信息，2.3）；`notice_sent`（这次有没有发出注册成功通知信）。同时设置网站登录的两个 Cookie（1.3），注册完即已登录网站。
- **处理顺序**（前一步出错就不做后面的）：
  1. 邮箱太长、邮箱格式不对、密码不符合规则 → `request.invalid`（带 `details.field`：`email` / `password`）。这一步出错不用掉校验码、不计注册次数。
  2. 协议版本不是当前版本 → `terms.version_outdated`（`details.current_version`）。
  3. 同一来源注册计数（`register_per_ip_hour`），超了 → `auth.register_limited`。从这一步起每次请求都计数，后面出错也算。
  4. 核对校验码 → `auth.captcha_invalid` / `auth.captcha_expired`（校验码作废）。
  5. 邮箱已注册（不分大小写；邮箱登录方式里有，或者某个账户的邮箱就是它）→ `auth.email_taken`（校验码已作废）。两个请求同时注册同一个邮箱时，数据库唯一约束挡住后一个，也回答 `auth.email_taken`。
- **影响**（成功时）：
  - 新建账户（偏好里记界面语言、记下同意的协议版本和时间）和一个邮箱登录方式；密码只存加盐慢哈希（scrypt）。
  - 记注册国家（按来源地址查本机的地址库，查不到为空；地址本身不保存）、注册入口、获取渠道；这一步出错只写日志、撤回这一步，注册照常。
  - 新建一份网站登录。
  - 安全记录 `account.create`、`account.terms_accept`。
  - **先提交，再发注册成功通知信**（ISS-111，F18.6 Q8）：有可用发信并且通知信开关打开才发；回答要等发信结束（连接、加密、登录、发送每一步各最多等 `smtp_timeout_s` 秒，总时间可能更长）。发不出去只写日志，注册照常完成，`notice_sent` 为 `false`。开发、测试环境的“本机收件箱”方式只是把信存进数据库（`GET /dev/outbox` 可看）。提交之前出错（500）时什么都不保存、也不发信。
- **重复调用**：同一邮箱第二次注册回答 `auth.email_taken`。
- **错误**：`request.invalid`、`terms.version_outdated`、`auth.register_limited`、`auth.captcha_invalid`、`auth.captcha_expired`、`auth.email_taken`、`request.csrf_failed`。
- **规则出处**：F04.9、PLAN-009-v1 第四节（Q3 邮箱不分大小写、Q4 密码字符）；F04.8（协议）；F18.1b（注册时记的统计）；ISS-111；架构文档 11.1。
- **示例**（模拟环境，`tests/test_account.py::test_delete_account`）：
  请求 `{"captcha_answer": "<占位>", "captcha_id": "cap_示例1", "email": "user1@example.com", "password": "<占位>", "terms_version": "1.2", "ui_language": "zh"}` → 200 `{"notice_sent": true, "user": {"id": "usr_示例2", "email": "user1@example.com", "identities": [{"id": "idn_示例3", "provider": "email", "email": "user1@example.com"}], "must_change_password": false, "terms": {"accepted_version": "1.2", "current_version": "1.2"}, …}}`。
  错误示例（`auth.captcha_expired`、`auth.captcha_invalid`、`auth.email_taken`、`auth.register_limited`、`internal`、`request.invalid`、`terms.version_outdated`）见 `examples/auth.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R3）；2026-12-16 协议版本升为 1.2，示例按重新采集的示例改正（PLAN-043-v1）。

#### `POST /auth/login` 密码登录

- **调用方与权限**：网站登录页；不用登录；来源检查。
- **输入**：`email`、`password`、`captcha_id`、`captcha_answer`。
- **输出**：`user`（账户信息，2.3）。同时设置网站登录的两个 Cookie。账户处于“必须改密码”时，这份登录是“只能改密码”的（1.3），`user.must_change_password` 为 `true`，网站据此带用户去改密码页。
- **处理顺序**：
  1. 邮箱超过 `email_max_len` → `request.invalid`（不带 `field`）；邮箱格式不对 → `request.invalid`（`field: "email"`）。登录不检查密码规则（只有接口定义的 1–128 字）。
  2. 这个来源本小时输错次数已到 `login_fail_per_ip_hour` → `auth.rate_limited`（带 `retry_after_s`）。这一步只看不计。
  3. 核对校验码 → `auth.captcha_invalid` / `auth.captcha_expired`。校验码错不算输错密码。
  4. 这个邮箱从这个来源正被锁定 → `auth.login_locked`（带 `retry_after_s`、`minutes`），不核对密码。
  5. 核对密码。邮箱不存在、只有 Google 登录方式、还没设过密码、密码不对，都同样处理、同样耗时（没有账户时也做一次同样的计算）：输错计数 +1，这个来源本小时输错次数 +1；连续输错到 `login_max_failures` 次时锁这个来源 `login_lock_s` 秒、计数清零，回答 `auth.login_locked`，否则回答 `auth.bad_credentials`。计数先提交。
  6. 密码正确：清掉这个邮箱在这个来源的输错计数（别的来源的不动）。账户已被后台停用 → `auth.account_disabled`（只有密码正确才这样说，不算输错）。
- **锁定按“邮箱 + 来源”**：同一来源对同一邮箱连续输错才锁，而且只锁这个来源，从别的地方登录不受影响（PLAN-015-v1-C2 Q2；以前只按邮箱锁，任何人都能让别人一直登录不了，R-P2-14）。用户密码登录和管理后台登录用同一套锁定逻辑（`vco/app/login_attempts.py`），各存各的表。
- **影响**：新建一份网站登录；安全记录 `auth.login_password`（结果 `ok` / `denied` / `disabled`）。
- **同时发生时**：同一邮箱、同一来源同时到达的登录排队，一个一个判断锁定和核对密码。登录与后台停用 / 重置这个账户也排队（按账户的锁）：要么这次登录先完成、新登录随后被后台一起作废，要么等后台做完、这里读到最新状态。
- **错误**：`request.invalid`、`auth.rate_limited`、`auth.captcha_invalid`、`auth.captcha_expired`、`auth.login_locked`、`auth.bad_credentials`、`auth.account_disabled`、`request.csrf_failed`。
- **规则出处**：F04.9、PLAN-009-v1 第四节；PLAN-015-v1-C2 Q1、Q2；F18.2（停用、必须改密码；U1 停用只在密码正确时说明）；架构文档 11.1。
- **示例**（模拟环境，`tests/test_admin_users.py::test_change_password_waiting_while_admin_resets_again_is_refused`）：
  请求 `{"captcha_answer": "<占位>", "captcha_id": "cap_示例1", "email": "user1@example.com", "password": "<占位>"}` → 200 `{"user": {"id": "usr_示例2", "email": "user1@example.com", "must_change_password": true, …}}`。
  错误示例（`auth.account_disabled`、`auth.bad_credentials`、`auth.captcha_invalid`、`auth.login_locked`、`auth.rate_limited`、`request.csrf_failed`、`request.invalid`、`request.too_large`）见 `examples/auth.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R3）。

### 2.5 找回密码

#### `POST /auth/password-reset` 申请找回密码邮件

- **调用方与权限**：网站找回密码页；不用登录；来源检查。
- **输入**：`email`、`captcha_id`、`captcha_answer`；`ui_language`（账户偏好里没有界面语言时，邮件用这个语言；都没有用英文）。
- **输出**：总是 `{"sent": true}`——不论邮箱有没有注册、有没有超过次数，都这样回答，不透露邮箱是否存在。
- **处理顺序**：
  1. 当前没有可用的发信方式 → `auth.reset_unavailable`（503）。
  2. 邮箱太长或格式不对 → `request.invalid`（`field: "email"`）。
  3. 核对校验码 → `auth.captcha_invalid` / `auth.captcha_expired`。
  4. 以下情况**照常回答“已发送”，但不发信**：这个来源本小时申请超过 `reset_per_ip_hour`（每次走到这一步都计数）；邮箱没有对应的邮箱登录方式；账户已停用（F18.2 Q3）；同一账户 `reset_email_interval_s` 秒内已经发过，或一小时内已发 `reset_email_per_hour` 封。
  5. 其余情况：之前还能用的找回链接全部作废，新建一条链接（`password_reset_ttl_s` 秒有效，只能用一次；数据库只存令牌的带密钥摘要），**先提交**，回答之后再发信（PLAN-009-v1-F04.10 Q2：链接已保存好才发信）。
- **影响**：
  - 安全记录 `auth.password_reset_request`：新链接建好时记 `ok`（之后发信失败也不改这条），超次数记 `limited`，停用记 `disabled`；邮箱不存在不记。
  - 发信在回答之后进行，用自己的数据库事务，同样先拿数据库名额。邮件里的链接是 `<网站地址>/reset-password?token=<令牌>`，语言按账户偏好。发不出去：这条链接作废（没人收得到），只写日志。发信任务在真正发信之前就失败（例如等数据库名额超时）时，链接不作废，到期自然失效。
- **重复调用**：每次成功发信都让之前的链接作废；60 秒内重复申请不发第二封。
- **错误**：`auth.reset_unavailable`、`request.invalid`、`auth.captcha_invalid`、`auth.captcha_expired`、`request.csrf_failed`。不会回答 `auth.rate_limited`。
- **规则出处**：F04.10、PLAN-009-v1 第四节；F18.2 Q3。
- **示例**（模拟环境，`tests/test_admin_config.py::test_no_open_transaction_while_waiting_for_smtp`）：
  请求 `{"captcha_answer": "<占位>", "captcha_id": "cap_示例1", "email": "user1@example.com", "ui_language": "zh"}` → 200 `{"sent": true}`。
  错误示例（`auth.captcha_expired`、`auth.captcha_invalid`、`auth.reset_unavailable`、`request.csrf_failed`、`request.invalid`）见 `examples/auth.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R3）。

#### `POST /auth/password-reset/check` 检查找回链接

- **调用方与权限**：网站设置新密码页打开时；不用登录；来源检查。
- **输入**：`token`（链接里的令牌；用 POST 提交，不放在接口地址里，免得进服务器访问日志）。
- **输出**：`email`（这条链接对应的账户邮箱；账户没有邮箱时为空字符串）。
- **影响**：只读，不用掉链接。
- **错误**：`auth.reset_invalid`——令牌不存在、已用过、已作废、已过期，或账户不存在、已停用，都回答这一个码。令牌为空或超过 128 字由接口定义先挡住，回答 `request.invalid`（422，`details.fields` 为 `["token"]`）。`request.csrf_failed`。
- **规则出处**：F04.10。
- **示例**（模拟环境，`tests/test_password_reset.py::test_bad_new_password_does_not_consume_link[参数化]`）：请求 `{"token": "<占位>"}` → 200 `{"email": "user1@example.com"}`；错误示例 `auth.reset_invalid`、`request.invalid` 见 `examples/auth.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R3）。

#### `POST /auth/password-reset/confirm` 设置新密码

- **调用方与权限**：网站设置新密码页；不用登录；来源检查。
- **输入**：`token`；`password`（新密码，规则见 2.2）。
- **输出**：`{"ok": true}`。同时清掉本浏览器的网站登录 Cookie。**不会自动登录**，用户要用新密码重新登录。
- **处理顺序**：链接不能用 → `auth.reset_invalid`（同上一个接口）；新密码不符合规则 → `request.invalid`（`field: "password"`），**链接不用掉**，可以改了再交。
- **影响**（同一个数据库事务里一起完成）：
  - 改密码（加盐慢哈希）；清掉“必须改密码”标记。
  - 这条链接记为用过；这个账户其他还能用的链接作废。
  - 清掉这个账户邮箱在所有来源的输错计数（解除锁定，Q1）。
  - 还没换成插件登录的一次性登录码作废（免得改密码后又多出一个插件登录）。
  - **退出这个账户的全部网站和插件登录**（作废原因 `password_reset`）。
  - 安全记录 `auth.password_reset`。
  - 以前没设过密码的老账户（只有邮箱登录方式），也用这个接口设第一次密码。
- **同时发生时**：同一条链接同时提交只成功一次，另一个回答 `auth.reset_invalid`。账户只锁到“改账户内容”这一级，不挡同时进行的登录、插件换码新建登录；处理输错计数和一次性登录码时要等同时进行的那次登录 / 换码做完，最后才作废全部登录，所以它们刚建的登录也一并作废。与删除账户等同时进行、被数据库判定互相等待时，自动重做一次这一步（ISS-079 的做法）；账户已删除时重做的结果是 `auth.reset_invalid`。
- **重复调用**：第二次回答 `auth.reset_invalid`。
- **错误**：`auth.reset_invalid`、`request.invalid`、`request.csrf_failed`。
- **规则出处**：F04.10、PLAN-009-v1 第四节 Q1；F18.2（清掉必须改密码、停用账户不能用）。
- **示例**（模拟环境，`tests/test_password_reset.py::test_old_account_without_password_can_set_one`）：请求 `{"password": "<占位>", "token": "<占位>"}` → 200 `{"ok": true}`；错误示例 `auth.reset_invalid`、`request.invalid` 见 `examples/auth.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R3）。

### 2.6 Google 登录与绑定

**现状**：系统目前暂不支持 Google 登录（2026-11-14 用户说明；开发环境没有配置 Google）。代码已实现，只在测试里用模拟的 Google 跑过，没有用真实 Google 账户实测过。服务器没配置 Google（设置 `google_client_id`、`google_client_secret` 有一个为空）时，三个接口都回答 `auth.google_not_configured`。

流程：浏览器打开 `start`（或网站调用 `POST /me/identities/google` 拿到地址再打开）→ 跳到 Google → Google 跳回 `callback` → 后端跳回网站。这两个 `GET` 接口出错时不回答 JSON，而是**跳转回网站并把错误码放在地址里**（`?error=<码>`），`details` 拿不到。

**绑定在这个浏览器上**（R-P2-13）：发起时后端发一个 Cookie `vco_google_state`（网页脚本读不到，只在 `/api/v1/auth/google` 下发送，10 分钟），回来时必须和 Google 带回的 `state` 一致，即“这次登录是这个浏览器自己发起的”。否则别人把自己发起的回调链接发给你，你点开就登录进了他的账户。

#### `GET /auth/google/start` 发起 Google 登录

- **调用方与权限**：网站登录页的“用 Google 登录”（浏览器直接打开这个地址）；不用登录。
- **输入**（地址参数）：`return_to`（登录后回到网站的哪一页，默认 `/`；只接受站内路径：以 `/` 开头、不以 `//` 开头、不含 `\`，否则按 `/`；最长取 500 字）；`lang`（新建账户时的界面语言，`zh` / `en` / `ja`，其他按 `en`）。
- **输出**：302 跳到 Google 授权页（只要邮箱，带 `state`、`nonce` 和 PKCE 校验值，每次都让用户选账户），同时设置 `vco_google_state` Cookie。没配置 Google：302 到 `/login?error=auth.google_not_configured`。
- **影响**：新建一条 Google 登录请求记录（10 分钟有效，只能用一次）。
- **重复调用**：每次打开都新建一条，并用新的覆盖这个浏览器的 `vco_google_state`：同一浏览器里只有最后发起的那次能完成。
- **错误**：`auth.google_not_configured`（只出现在跳转地址的 `error=` 里）。
- **规则出处**：F04、架构文档 11.1；R-P2-13。
- **示例**（模拟环境，`tests/test_auth_google_extension.py::test_google_bad_token_rejected[参数化]`）：`GET /auth/google/start?lang=ja&return_to=/library` → 302（示例库只记状态码，不记跳转地址）。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R3）。

#### `GET /auth/google/callback` Google 登录回来

- **调用方与权限**：Google 授权后把浏览器跳回这里；不用登录。
- **输入**（地址参数，Google 带回）：`code`、`state`；用户在 Google 页面取消时带 `error`。
- **输出**：都是 302 跳转：
  - 带 `error`（用户取消）：`/login?error=auth.google_cancelled`。**绑定时取消也跳到登录页**，不回到绑定发起的页面。
  - 登录成功：跳到发起时的 `return_to`，同时设置网站登录的两个 Cookie，清掉 `vco_google_state`。
  - 绑定成功：跳到发起时的 `return_to`，地址后面加 `linked=1`，同样清掉 `vco_google_state`；不改变网站登录。
  - 失败：认得出是绑定请求（按 `state` 找到“绑定”用的登录请求，不论是否已用过、过期）时，跳回发起时的 `return_to` 并加 `error=<码>`；其余（登录，或 `state` 找不到）跳到 `/login?error=<码>`。
- **处理顺序**：
  1. 没配置 Google → `auth.google_not_configured`。
  2. `vco_google_state` 没带或和 `state` 不一致 → `auth.google_failed`（这时登录请求**不作废**，发起的那个浏览器照常能完成）。
  3. 登录请求不存在、已用过、已过期 → `auth.google_failed`。
  4. 把登录请求记为用过并**先提交**（只能用一次），再向 Google 换取身份：请求失败、身份令牌校验不通过（签名、受众、签发方、`nonce`）、Google 邮箱未验证 → `auth.google_failed`。
  5. **绑定**：这个 Google 账户已绑在别的账户上，或当前账户已经绑了另一个 Google 账户 → `auth.identity_in_use`；已经绑在当前账户上 → 照常成功。否则新增 Google 登录方式，安全记录 `account.link_google`。
  6. **登录**：这个 Google 账户已绑定 → 登录对应账户（与后台停用 / 重置排队）；账户已停用 → `auth.account_disabled`（安全记录 `auth.login_google` 结果 `disabled`）。没绑定：有账户的邮箱（不分大小写）就是这个 Google 邮箱 → `auth.account_uses_other_method`（不自动合并，架构文档 11.1）；否则新建账户（邮箱小写、界面语言按发起时的 `lang`、**协议未同意**）和 Google 登录方式，安全记录 `account.create`。成功时安全记录 `auth.login_google`，新建一份网站登录（账户“必须改密码”时这份登录是“只能改密码”的）。
  - 失败时，已做的记录（登录请求用过、安全记录）照样提交。
- **影响**：见上面第 4–6 步——登录请求记为用过；绑定时新增 Google 登录方式；登录时可能新建账户和 Google 登录方式，并新建一份网站登录；安全记录 `account.link_google`、`account.create`、`auth.login_google`。
- **错误**：`auth.google_cancelled`、`auth.google_not_configured`、`auth.google_failed`、`auth.identity_in_use`、`auth.account_disabled`、`auth.account_uses_other_method`（都只出现在跳转地址的 `error=` 里）。
- **注意**：Google 新建的账户不记注册国家、注册入口、获取渠道（只有 `POST /auth/register` 记），见 2.9 第 1 条。
- **规则出处**：F04、架构文档 11.1；R-P2-13；F18.2。
- **示例**（模拟环境，`tests/test_auth_google_extension.py::test_google_bad_token_rejected[参数化]`）：`GET /auth/google/callback?code=<占位>&state=<占位>` → 302。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R3）。

#### `POST /me/identities/google` 绑定 Google

- **调用方与权限**：网站账户设置页；仅网站登录（插件令牌回答 `auth.required`；“只能改密码”的登录回答 `auth.password_change_required`）。
- **输入**：`return_to`（绑定完回到哪一页，默认 `/settings/account`，规则同 `start`）；`ui_language`（只存进登录请求，绑定时用不到）。
- **输出**：`redirect_url`（Google 授权页地址，网站拿到后让浏览器打开）；同时设置 `vco_google_state` Cookie。
- **影响**：新建一条“绑定”用的 Google 登录请求（记下当前账户），10 分钟有效。结果在 `callback` 里完成，见上。
- **错误**：`auth.google_not_configured`（503，按统一格式回答）、`auth.required`、`auth.session_expired`、`auth.password_change_required`、`request.csrf_failed`。
- **规则出处**：F04、架构文档 11.1。
- **示例**（模拟环境，`tests/test_auth_google_extension.py::test_link_and_unlink_google`）：请求 `{"return_to": "/settings/account"}` → 200 `{"redirect_url": "<省略>"}`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R3）。

#### `DELETE /me/identities/{identity_id}` 解除一种登录方式

- **调用方与权限**：网站账户设置页；仅网站登录。
- **输入**：地址里的 `identity_id`（`GET /me` 的 `identities[].id`）。
- **输出**：解除后的账户信息（2.3）。
- **影响**：删除这个登录方式；安全记录 `account.unlink_identity`。可以解除邮箱登录方式（只要还有 Google）：解除后不能再用邮箱和密码登录（密码摘要还在账户上，但登录按邮箱登录方式找账户），也不能用找回密码；接口里没有重新加上邮箱登录方式的办法。
- **同时发生时**：锁住这个账户的全部登录方式再数，两个同时解除不会解除到 0 个。
- **错误**：`not_found`（不存在或不是自己的）、`auth.last_identity`（只剩这一个）、`auth.required`、`auth.session_expired`、`auth.password_change_required`、`request.csrf_failed`。
- **规则出处**：F04、架构文档 11.1。
- **示例**（模拟环境，`tests/test_auth_google_extension.py::test_link_and_unlink_google`）：→ 200，回答是账户信息，`identities` 只剩 `[{"id": "idn_示例3", "provider": "email", "email": "user1@example.com"}]`；错误示例 `auth.last_identity`、`not_found` 见 `examples/me.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R3）。

### 2.7 插件登录与退出

网站和插件是两份独立的登录。插件登录由一份网站登录“换来”：后端记下插件会话是哪份网站登录换来的（会话表的 `parent_session_id`），用户主动退出时连带作废这一对（F04.11，架构文档 11.1）。

流程：插件生成一个随机校验串，把它的 SHA-256 散列（base64url，不带 `=`）交给网站 → 网站调用 `POST /auth/extension/code` 拿到一次性登录码交给插件 → 插件调用 `POST /auth/extension/exchange`，带上登录码和原来的校验串，换到访问令牌和刷新令牌（PKCE 做法）。

#### `POST /auth/extension/code` 发一次性登录码

- **调用方与权限**：网站（登录后让插件跟着登录）；仅网站登录。
- **输入**：`code_challenge`（43–128 字）。
- **输出**：`code`（一次性登录码）、`expires_in_s`（60）。
- **影响**：新建一条一次性登录码记录（只存摘要），60 秒有效，记下是哪份网站登录发的。不写安全记录。
- **重复调用**：每次一个新码，旧码到期失效。
- **错误**：`auth.required`（没登录或用的是插件令牌）、`auth.session_expired`、`auth.password_change_required`、`request.csrf_failed`。
- **规则出处**：F04、F04.11；架构文档 11.1。
- **示例**（模拟环境，`tests/test_account.py::test_delete_account`）：请求 `{"code_challenge": "<占位>"}` → 200 `{"code": "<占位>", "expires_in_s": 60}`；错误示例 `auth.password_change_required`、`auth.required` 见 `examples/auth.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R3）。

#### `POST /auth/extension/exchange` 插件换令牌

- **调用方与权限**：插件后台（`apps/extension/src/sw.ts`）；不用登录，凭一次性登录码。
- **输入**：`code`（20–200 字）、`code_verifier`（43–128 字，插件原来的校验串）。
- **输出**：`access_token`（访问令牌）、`access_expires_at`（访问令牌到期时刻，Unix 秒）、`refresh_token`（刷新令牌）、`user_id`。
- **处理顺序**：
  1. 登录码不存在、已用过、已过期 → `auth.exchange_invalid`。
  2. 校验串的散列对不上 → 登录码**作废并提交**（防止反复猜），`auth.exchange_invalid`。
  3. 登录码记为用过。账户不存在、已停用、必须先改密码 → 提交后 `auth.exchange_invalid`。
  4. 发码的那份网站登录已退出、已过期或已作废 → 提交后 `auth.exchange_invalid`（PLAN-015-v1-C2）。
- **影响**（成功时）：新建插件会话（30 天，记下是哪份网站登录换来的）和一个刷新令牌（只存摘要）；签发访问令牌（15 分钟）；安全记录 `auth.extension_login`。
- **同时发生时**：换码时锁住发码的那份网站登录：同时进行的网站退出要等这里做完，再连同这次换出的插件登录一起作废；退出先做完，这里就读到已作废。
- **重复调用**：同一个登录码只能换一次，第二次 `auth.exchange_invalid`。
- **错误**：`auth.exchange_invalid`。
- **规则出处**：F04、F04.11、F18.2、PLAN-015-v1-C2；架构文档 11.1。
- **示例**（模拟环境，`tests/test_account.py::test_delete_account`）：请求 `{"code": "<占位>", "code_verifier": "<占位>"}` → 200 `{"access_expires_at": 1794520573, "access_token": "<占位>", "refresh_token": "<占位>", "user_id": "usr_示例1"}`；错误示例 `auth.exchange_invalid` 见 `examples/auth.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R3）。

#### `POST /auth/refresh` 插件换新令牌

- **调用方与权限**：插件后台（访问令牌快到期时）；不用登录，凭刷新令牌。
- **输入**：`refresh_token`（20–200 字）。
- **输出**：同 `exchange`：新的访问令牌、到期时刻、**新的**刷新令牌、`user_id`。
- **处理顺序**：刷新令牌不认识；会话已作废或已过期；账户不存在或已停用 → `auth.refresh_invalid`。**这个刷新令牌已经用过**（再次出现，可能被窃取）→ 作废这份插件会话（原因 `refresh_reuse`，发它的那份网站登录不动），安全记录 `auth.refresh_reuse`（结果 `denied`），提交后 `auth.refresh_invalid`。
- **影响**（成功时）：旧刷新令牌记为用过（每个只能用一次，轮换）；插件会话从现在起再顺延 30 天；发新刷新令牌、新访问令牌。不写安全记录。
- **重复调用**：同一个刷新令牌第二次用会让整份插件登录作废（见上）。
- **错误**：`auth.refresh_invalid`。
- **规则出处**：F04、F18.2；架构文档 11.1（刷新令牌 30 天并轮换）。
- **示例**（模拟环境，`tests/test_auth_google_extension.py::test_refresh_rotation_and_reuse_detection`）：请求 `{"refresh_token": "<占位>"}` → 200 `{"access_expires_at": 1794520863, "access_token": "<占位>", "refresh_token": "<占位>", "user_id": "usr_示例1"}`；错误示例 `auth.refresh_invalid` 见 `examples/auth.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R3）。

#### `POST /auth/extension/revoke` 插件退出

- **调用方与权限**：插件退出时，包括断网后补做（`apps/extension/src/logout-pending.ts`）；不用登录，凭刷新令牌。
- **输入**：`refresh_token`（20–200 字）。已经用过的旧刷新令牌也认（退出时可能正好在换新）。
- **输出**：总是 `{"ok": true}`。令牌不认识、对应的不是插件会话、早已作废，都按成功回答。**注意**：这份插件会话早已作废（包括因刷新令牌被重复使用而作废的）时，也照样连带退出换出它的网站登录（ISS-116，已登记、待排期）。
- **影响**：作废这份插件会话，以及换出它的那份网站登录、由那份网站登录换出的其他插件会话（原因 `logout`）。只按换出关系找，不按账户找：这个账户在别的浏览器、别的电脑上的登录不受影响。安全记录 `auth.logout`。
- **重复调用**：可以重复调用，结果相同；每次找得到会话时都再写一条安全记录。
- **错误**：无业务错误（只有字段格式不对的 `request.invalid`）。
- **规则出处**：F04.11；架构文档 11.1。
- **示例**（模拟环境，`tests/test_f04_11.py::test_old_sessions_without_pair_record_log_out_alone`）：请求 `{"refresh_token": "<占位>"}` → 200 `{"ok": true}`；错误示例 `request.invalid` 见 `examples/auth.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R3）。

#### `POST /auth/logout` 网站退出

- **调用方与权限**：网站（顶部的退出、改密码页的退出）；不要求登录有效。
- **输入**：无。
- **输出**：总是 `{"ok": true}`，并清掉本浏览器的网站登录 Cookie。
- **影响**：
  - 带着还有效的网站登录：作废它，以及由它换出的插件会话（原因 `logout`）；安全记录 `auth.logout`。这时仍要检查 `x-vco-csrf` 和来源，不对回答 `request.csrf_failed`。
  - 用插件令牌调用（`Authorization`）：作废这份插件会话、换出它的网站登录和那份网站登录换出的其他插件会话；安全记录 `auth.logout`（对象是这份插件会话，只记一条，连带作废的网站登录不另记）。插件实际退出用的是 `POST /auth/extension/revoke`。
  - 登录已失效（作废、过期、Cookie 不认识）或没带登录：不作废任何东西，照样清 Cookie、回答成功（PLAN-015-v1-C2：以前回答“登录已过期”，Cookie 清不掉）。
  - “只能改密码”的登录也能退出。
- **重复调用**：可以重复调用。第二次起登录已失效，按上面“登录已失效”处理，不再写安全记录。
- **错误**：`request.csrf_failed`（只在网站登录还有效时）。
- **规则出处**：F04.11、PLAN-015-v1-C2；架构文档 11.1。
- **示例**（模拟环境，`tests/test_auth_google_extension.py::test_extension_logout_revokes_access`）：→ 200 `{"ok": true}`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R3）。2026-12-12 补写用插件令牌调用时的安全记录、重复调用不再记（代码不变，PLAN-036-v1，ISS-235）。

### 2.8 账户

#### `GET /me` 看自己的账户信息

- **调用方与权限**：网站、插件；已登录（含只能改密码）。插件换到令牌后用它取账户信息，推送连接被 401 拒绝时也用它确认登录是否还有效。
- **输入**：无。
- **输出**：账户信息（2.3）。
- **影响**：只读（网站登录可能顺延有效期，见 1.3）。
- **错误**：`auth.required`、`auth.session_expired`。
- **示例**（模拟环境，`tests/test_legal.py::test_old_account_has_not_accepted`）：→ 200 `{"id": "usr_示例1", "email": "user1@example.com", "created_at": "…", "identities": [{"id": "idn_示例2", "provider": "email", "email": "user1@example.com"}], "preferences": {"ui_language": "zh", "default_target_language": null, "default_domain": null, "default_bilingual": null, "overlay_styles": null, "subtitle_buffering": null}, "terms": {…}, "must_change_password": false}`；错误示例 `auth.required`、`auth.session_expired` 见 `examples/me.json`。
- **规则出处**：F04.5。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R3）。2026-12-12 `preferences.default_target_language` 按统一写法回答，以前存下的非统一写法读出来也是统一写法（库里的值不变，下次保存偏好时统一）（PLAN-037-v1，ISS-237）。

#### `POST /me/password` 管理员重置后先改密码

- **调用方与权限**：网站“请先修改密码”页；已登录（含只能改密码），并且是网站登录（插件令牌回答 `auth.required`）。
- **什么时候能调用**：只在账户处于“必须改密码”（管理员重置过密码）时有用；不在这个状态回答 `request.invalid`（`reason: "not_required"`）。
- **输入**：`password`（新密码，规则见 2.2；不能与管理员给的相同）。
- **输出**：改完后的账户信息（`must_change_password` 为 `false`）。
- **处理顺序**：锁住账户后再看这份登录还在不在——等锁期间管理员可能又重置了一次、作废了全部登录，这时回答 `auth.session_expired`，不能用旧登录改掉新密码；不在“必须改密码”→ `request.invalid`（`reason: "not_required"`）；新密码不符合规则 → `request.invalid`（`field: "password"`）；与管理员给的相同 → `request.invalid`（`reason: "same"`）。
- **影响**：改密码、清掉“必须改密码”；这一份网站登录恢复正常；这个账户的**其他所有**还有效的登录作废（原因 `password_changed`；实际上管理员重置时已作废全部登录，此后只可能有用管理员给的密码登录的“只能改密码”的登录，插件那时也换不出登录）；安全记录 `auth.password_change`。
- **错误**：`auth.required`、`auth.session_expired`、`request.invalid`、`request.csrf_failed`。
- **规则出处**：F18.2 U2。
- **示例**（模拟环境，`tests/test_user_disable.py::test_change_password_then_everything_works_and_extension_logs_in`）：请求 `{"password": "<占位>"}` → 200，账户信息里 `"must_change_password": false`；错误示例 `auth.required`、`auth.session_expired`、`request.invalid` 见 `examples/me.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R3）。

#### `DELETE /me` 删除账户

- **调用方与权限**：网站账户设置页；仅网站登录。
- **输入**：`{"confirm": true}`（必须带，否则 `request.invalid`）。
- **输出**：`{"deleted": true}`，并清掉本浏览器的网站登录 Cookie。
- **影响**（一个数据库事务里完成，要么全部完成，要么什么都不变）：
  1. 作废这个账户的全部网站和插件登录（原因 `account_deleted`）。
  2. 进行中的任务直接改为“已取消”（随后随账户一起删除）。**不发推送事件**（见 [events.md](events.md) 第五节第 9 条）。
  3. 你生成的每份字幕按删除字幕的规则处理（F10.5）：有至少一句译文、并且不是模拟生成的，匿名转为平台公共字幕（所有者改为平台系统账户、默认共享，安全记录 `version.to_public` 不记是谁）；其余真的删除。所有任务的临时声音在提交之后删除（删不掉的留给兜底清理）。
  4. 安全记录 `account.delete`。
  5. 删除账户。随账户一起删除：登录方式、登录、找回链接、插件一次性登录码、模型配置和密钥、字幕和原文（转为公共的除外）、资料库、观看位置、任务、用量记录、临时文件登记、你给出的和你收到的共享授权（已转为公共的字幕上的授权保留，所有者改为平台）、观看时长汇总的去重记录。保留但去掉账户关联的：插件安装记录、每天使用、每天看字幕时长、每天加载明细（看板统计）。安全记录不删，里面还是原来的账户编号。
- 已经导出下载的字幕文件收不回来（网站上已说明）。
- **重复调用**：同一浏览器里 Cookie 已被清掉，再调用回答 `auth.required`；别处还带着旧登录的回答 `auth.session_expired`。
- **同时发生时**：不像删除字幕（4.9）那样遇到数据库互等自动重做一次，互等时回答 `internal`（500），什么都没删，再点一次即可。会碰上的情况：和处理程序准备识别、要把一段记为缺口时同时进行（4.9）——ISS-233 在本机后端测试库用模拟模型、用停点让两边恰好碰上实测过，撤回的是先开始等的那一边：删除先等时撤回删除（回答 `internal`），处理程序先等时撤回处理程序（删除照常完成）；和维护清理同时进行时按代码推断也可能互等（未实测）。用户决定不改（2026-12-12）。
- **错误**：`auth.required`、`auth.session_expired`、`auth.password_change_required`、`request.invalid`、`request.csrf_failed`。
- **规则出处**：F04.5、F10.5 Q4；架构文档 11.4。
- **示例**（模拟环境，`tests/test_account.py::test_delete_account`）：请求 `{"confirm": true}` → 200 `{"deleted": true}`；错误示例 `auth.required`、`request.invalid` 见 `examples/me.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R3）；2026-12-12 补“同时发生时”（ISS-233，PLAN-035-v1）。

#### `GET /me/preferences` 看偏好设置

- **调用方与权限**：插件（网站读偏好用 `GET /me`）；已登录。
- **输入**：无。
- **输出**（没设置过的字段不出现）：

  | 字段 | 含义 |
  | --- | --- |
  | `ui_language` | 界面语言 `zh` / `en` / `ja` |
  | `default_target_language` | 默认翻译成什么语言（语言标签，3.6；存统一写法，如 `EN` 存成 `en`；不能是 `und` / `mul` 系，大小写都算，含 `und-Latn` 这类带后缀的） |
  | `default_domain` | 默认领域（`vco/domain/catalog.py` 的 `DOMAINS`） |
  | `default_bilingual` | 默认是否双语显示 |
  | `overlay_styles` | 字幕样式，按平台 `youtube` / `x` 各一份：`font_scale` 字号倍数 0.6–2.0（默认 1.0）、`width_pct` 宽度 40–100（默认 100）、`opacity_pct` 不透明度 20–100（默认 100）、`offset_ms` 字幕提前 / 推后毫秒 −10000–10000（默认 0） |
  | `subtitle_buffering` | 字幕缓冲（S2b）：字幕没准备好时短暂停住视频等字幕、X 先静音快速预读；不填视为开 |

- **影响**：只读。
- **错误**：`auth.required`、`auth.session_expired`、`auth.password_change_required`。
- **规则出处**：F04.5、F06.6、S2b。
- **示例**（模拟环境，`tests/test_iss181_s2_timing.py::test_timing_log_records_requests_and_loop`）：→ 200 `{"ui_language": "zh"}`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R3）。2026-12-12 `default_target_language` 按统一写法回答，以前存下的非统一写法读出来也是统一写法（库里的值不变，下次保存偏好时统一）（PLAN-037-v1，ISS-237）。

#### `PATCH /me/preferences` 改偏好设置

- **调用方与权限**：网站、插件；已登录。
- **输入**：上表中要改的字段（都可以不带；不认识的字段忽略）。
  - 带了值：改成这个值。
  - 带了 `null`：清掉这一项（恢复“没设置”）。
  - 没带：不动。
  - `overlay_styles` 按平台合并：只改带了的平台；**带了的平台整份替换**，这一份里没带的项回到默认值（例如只带 `{"youtube": {"font_scale": 1.5}}`，YouTube 的宽度、不透明度、提前推后都回到默认）。`overlay_styles: null` 清掉全部平台的样式。
- **输出**：改完后的全部偏好（同 `GET /me/preferences`）。
- **影响**：改账户的偏好；不写安全记录。同一账户同时改时排队。
- **重复调用**：结果相同。
- **错误**：`request.invalid`（取值不合规则）、`auth.required`、`auth.session_expired`、`auth.password_change_required`、`request.csrf_failed`。
- **规则出处**：F04.5、F06.6、S2b。
- **示例**（模拟环境，`tests/test_account.py::test_preferences_clear_value`）：请求 `{"default_domain": null}` → 200 `{"ui_language": "zh"}`；错误示例 `auth.password_change_required`、`request.csrf_failed`、`request.invalid` 见 `examples/me.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R3）。2026-12-12 `default_target_language` 写成 `UND`、`Mul` 等大写的 `und` / `mul` 也回答 `request.invalid`（以前会收下，PLAN-036-v1，ISS-236）。2026-12-12 `default_target_language` 存统一写法（`EN` → `en`；以前存下的非统一写法读取时也按统一写法回答，下次保存偏好时库里的值才统一），`und-Latn` 这类带后缀的、末尾带换行的也回答 `request.invalid`（PLAN-037-v1，ISS-237）。

#### `POST /me/terms` 同意注册协议与隐私说明

- **调用方与权限**：网站。网站在账户信息的 `terms.accepted_version` 不等于 `current_version` 时（协议更新后的老用户、Google 新建的账户）先请用户同意，同意前不显示原来的页面（只在网站拦，`apps/web/src/layout.tsx`）；已登录。
- **输入**：`version`（同意的版本，必须是当前版本）。
- **输出**：账户信息（2.3）。
- **影响**：记下同意的版本和时间，安全记录 `account.terms_accept`。已经同意过这个版本就什么都不改、不再记。
- **同时发生时**：两个标签页同时同意时排队，第二个看到已同意。
- **重复调用**：照常成功，只记一次。
- **错误**：`terms.version_outdated`（409，`details.current_version`）、`request.invalid`、`auth.required`、`auth.session_expired`、`auth.password_change_required`、`request.csrf_failed`。
- **规则出处**：F04.8；当前版本与生效日期见 `GET /legal`（4.11）。
- **示例**（模拟环境，`tests/test_legal.py::test_accept_current_version_records_once`）：请求 `{"version": "1.2"}` → 200，账户信息里 `"terms": {"accepted_version": "1.2", "current_version": "1.2"}`；错误示例见 `examples/me.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R3）；2026-12-16 协议版本升为 1.2，示例按重新采集的示例改正（PLAN-043-v1）。

#### `GET /me/last-watched` 上次看到哪里

- **调用方与权限**：网站；已登录。
- **输入**：无。
- **输出**：`last_watched`：最近一次上报的观看位置；从没上报过为 `null`。有的话：`video`（`id`、`platform`、`platform_video_id`、`canonical_url`）、`position_ms`（看到第几毫秒）、`updated_at`、`library_item`（上报时带的资料库条目：`id`、`title`、`subtitle_version_id`；没带或已删除为 `null`）。
- **影响**：只读。观看位置由插件通过 `POST /watch-progress`（R4）上报。
- **错误**：`auth.required`、`auth.session_expired`、`auth.password_change_required`。
- **规则出处**：F06.6。
- **示例**（模拟环境，`tests/test_account.py::test_last_watched_isolated`）：→ 200 `{"last_watched": null}`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R3）。

### 2.9 对不上的地方与注意事项（R3）

按代码写说明书时发现的，不在本次改代码（PLAN-028-v2 第三节第 4 条）。

| # | 情况 | 影响 | 处置 |
| --- | --- | --- | --- |
| 1 | Google 新建的账户不记注册国家、注册入口、获取渠道（`POST /auth/register` 才记；F18.1b Plan 只写了注册页） | 看板按国家、渠道、入口统计新注册时，这些账户算“未知” | 登记 ISS-203；用户决定不改（系统暂不支持 Google 登录） |
| 2 | Google 绑定时在 Google 页面点取消，跳到登录页 `/login?error=auth.google_cancelled`，不回到账户设置页 | 已登录的用户被带到登录页 | 登记 ISS-204；用户决定不改（系统暂不支持 Google 登录） |
| 3 | 网站登录的两个 Cookie 只在登录时设 30 天有效期（`vco/api/main.py` 的 `_set_web_cookies`，只在注册、密码登录、Google 登录时调用），使用时只顺延后端记录、不更新 Cookie。架构文档 11.1 写的“登录可一直续期、没有最长期限（ISS-114）”对网站不成立；插件的刷新令牌确实可一直续期 | 用户一直在用，网站也会在登录 30 天后要求重新登录 | 登记 ISS-205；用户选 A：不改代码，架构文档 11.1 已改准 |

## 三、翻译任务与字幕

代码位置：路由 `services/backend/vco/api/main.py`（“视频与任务”“已保存字幕”两段，以及 `/watch-progress`、`/languages`、`/domains`、`/asr/self-hosted-spec`）；业务在 `services/backend/vco/app/` 的 `videos.py`、`jobs.py`、`source_track.py`、`audio.py`、`saved.py`、`copying.py`；任务状态规则 `vco/domain/jobs.py`；语言与领域目录 `vco/domain/catalog.py`；字幕来源 `vco/domain/sources.py`。

### 3.1 一览

| 接口 | 用途 | 调用方 | 权限 |
| --- | --- | --- | --- |
| `GET /languages` | 常用语言清单 | 插件、网站 | 不用登录 |
| `GET /domains` | 领域清单 | 插件 | 不用登录 |
| `GET /asr/self-hosted-spec` | 自建语音识别服务要满足的数字 | 网站说明页 | 不用登录 |
| `POST /videos/resolve` | 认出视频，判断用什么生成字幕 | 插件 | 已登录 |
| `POST /jobs` | 开始生成字幕（或命中自己已有的完整字幕） | 插件 | 已登录 |
| `GET /jobs` | 自己的任务列表 | 网站、插件 | 已登录 |
| `GET /jobs/{job_id}` | 一个任务的情况 | 网站、插件 | 已登录 |
| `GET /jobs/{job_id}/snapshot` | 任务情况和已有字幕，一次读齐 | 插件 | 已登录 |
| `GET /jobs/{job_id}/events` | 订阅这个任务的推送事件 | 插件 | 已登录 |
| `POST /jobs/{job_id}/playback` | 报告播放位置和倍速 | 插件 | 已登录 |
| `POST /jobs/{job_id}/source-track` | 上传视频自带的字幕（原文） | 插件 | 已登录 |
| `POST /jobs/{job_id}/audio-segments` | 上传插件切好的一段声音 | 插件 | 已登录 |
| `POST /jobs/{job_id}/audio-chunks` | 旧插件的上传方式，已停用，一律拒绝 | 旧插件 | 已登录 |
| `POST /jobs/{job_id}/capture-end` | 录音结束 | 插件 | 已登录 |
| `POST /jobs/{job_id}/cancel` | 停止任务 | 插件 | 已登录 |
| `POST /jobs/{job_id}/resume` | “需要配置”的任务配好后继续 | 网站、插件 | 已登录 |
| `POST /subtitle-matches` | 找自己已保存的、或别人共享的同条件字幕；同时列出这个视频自己其他设置的字幕 | 插件 | 已登录 |
| `POST /subtitle-versions/{version_id}/reuse` | 加载别人共享的字幕 | 插件 | 已登录 |
| `GET /subtitle-versions/{version_id}/cues` | 读一份已保存字幕的全部内容 | 插件 | 已登录 |
| `POST /watch-progress` | 报告看到视频的哪里 | 插件 | 已登录 |

- “已登录”就是 1.3 表里的写法（不含“只能改密码”）。插件用插件登录；网站用网站登录，修改类请求要带 `x-vco-csrf`。
- 下面各接口“错误”一行里的 **登录类** 指：`auth.required`、`auth.session_expired`、`auth.password_change_required`；网站登录发修改类请求时还可能有 `request.csrf_failed`（1.3）。
- **别人的和不存在的一样**：任务、字幕不是自己的（也没有授权）时，和不存在一样回答 `not_found`（404），不说明是哪种（A17）。
- 收费的模型调用都由处理程序在后台做，本节的接口本身不调用模型。

### 3.2 本节用到的设置与固定数字

设置都在 `services/backend/vco/config.py`，括号里是默认值。

| 设置 | 含义 |
| --- | --- |
| `max_video_duration_s`（7200） | 视频最长 2 小时：超过的不能开始 |
| `event_retention_hours`（24） | 推送事件保留多久，见 [events.md](events.md) 第一节 |
| `blocked_expire_h`（24） | 任务“需要配置”这么久没有继续也没有停止，处理程序自动停止它（`job.blocked_expired`）。按任务最近一次变化时间算：这期间收下了上传的字幕，会从那时重新计时 |
| `audio_dir`（`var/audio`，相对 `services/backend`） | 上传的声音临时放在哪里 |
| `temp_audio_max_h`（24） | 临时声音最晚在第一次收到声音后多久删除（兜底清理按它删） |
| `whisperx_concurrency`（1） | 自建 WhisperX 同一时间送几段识别 |
| `audio_opus_bitrate`、`audio_vad_on` 等 15 项 | 没字幕视频的切段设置，随任务发给插件，见 3.4 `audio` |

代码里写死的（`vco/app/source_track.py`、`audio.py`、`jobs.py`）：

| 数字 | 值 | 用在哪里 |
| --- | --- | --- |
| 一份上传字幕最多几行 / 每行最多几个字 / 合计最多几个字 | 10000 / 1000 / 1500000 | `POST /jobs/{job_id}/source-track` |
| 字幕结尾可以比视频长出多少 | 5000 毫秒 | 同上 |
| 声音每分钟最多收多少秒（边看边录 / 提前拿到的声音） | 150 / 300 秒 | `POST /jobs/{job_id}/audio-segments` |
| 一个任务最多收多少声音 | 3 小时 | 同上 |
| 一段最多带几个时间点 | 60 | 同上 |
| 任务列表每页最多几个 | 50 | `GET /jobs` |
| 字幕预读失败原因最多留几条 | 20 | `POST /jobs/{job_id}/playback` |

### 3.3 任务的状态

| 状态 | 含义 | 接下来可以变成 |
| --- | --- | --- |
| `created` | 刚建好 | `probing`、`cancelled`、`failed` |
| `probing` | 处理程序在检查模型配置 | `running`、`awaiting_capture`、`blocked_configuration`、`cancelled`、`failed` |
| `awaiting_capture` | 配置没问题，等插件送来字幕或声音 | `running`、`blocked_configuration`、`cancelled`、`failed` |
| `running` | 正在识别、翻译 | `waiting_input`、`blocked_configuration`、`completed`、`partial`、`failed`、`cancelled` |
| `waiting_input` | 等插件送来更多内容 | `running`、`partial`、`completed`、`cancelled`、`failed` |
| `blocked_configuration` | 需要配置（模型配置缺了、没有密钥、没测试通过等，原因见任务的 `error_code`） | `probing`（`POST /jobs/{job_id}/resume`）、`cancelled` |
| `completed` / `partial` / `failed` / `cancelled` | 结束：完整 / 部分 / 失败 / 已停止 | 不再变化 |

- 规则只在 `vco/domain/jobs.py` 定义；不允许的变化回答 `job.invalid_transition`（`details.from`、`details.to`）。
- 前六种是“进行中”。**同一账户同时只能有一个进行中的任务**（数据库唯一索引兜底）。
- 每次变化都发推送事件 `job.state`；转为“需要配置”时再发 `configuration.required`；进入结束状态时再发 `job.completed` 等，并把这份字幕从“生成中”改为完整（`completed` 时）或部分（其余）。事件见 [events.md](events.md) 第二节，任务的错误码见 [errors.md](errors.md) 第五节。
- 检查配置的规则（处理程序 `vco/worker/ready.py`）：任务里没记配置 → `configuration.translation_missing` / `configuration.asr_missing`；配置已删除或不是自己的 → `configuration.profile_missing`；没有密钥 → `configuration.key_missing`；没测试通过 → `configuration.capability_unverified`。视频自带字幕的任务只检查翻译配置，没字幕视频（录音）的任务两个都检查。

### 3.4 共用的回答：任务信息

`POST /jobs`（`job`）、`GET /jobs`（`items` 每项）、`GET /jobs/{job_id}`、`snapshot`（`job`）、`source-track`（`job`）、`capture-end`、`cancel`、`resume`、`subtitle-matches`（`active_job`）都用它。由 `vco/app/jobs.py` 的 `job_view` 生成，回答格式 `JobOut`。

| 字段 | 含义 |
| --- | --- |
| `id` | 任务编号（`job_` 开头） |
| `status` | 状态，见 3.3 |
| `mode` | `generate` 新生成；`fill_gaps` 在一份部分字幕上接着做 |
| `error_code` | 失败、需要配置、自动停止时的原因（[errors.md](errors.md) 第五节）；正常时 `null` |
| `error_purpose` | 原因出在哪个配置：`translation` / `asr`；没有时 `null` |
| `version_id` | 这个任务生成的那份字幕（`sub_` 开头） |
| `parent_job_id` | 接着做的任务：这份字幕上一次的任务；新生成的、复制别人共享的字幕后接着做的为 `null` |
| `video` | `id`、`platform`、`canonical_url`、`duration_ms` |
| `title` | 自己资料库里这一项的标题（第一次开始或复制时插件带来的，接着做不更新）；资料库里已删除时为空字符串 |
| `source_language`、`target_language`、`domain` | 开始时选的原文语言（可能是 `auto`；2026-12-13 起写成 `und` / `mul` 系的也记为 `auto`，PLAN-038-v1，ISS-238）、目标语言、领域 `{id, custom_text}` |
| `source_path` | 用什么生成：`human_caption` 作者上传的字幕 / `platform_auto` X 平台自动字幕 / `audio` 录视频声音（`vco/domain/sources.py`）。2026-11-14 起建任务必带（ISS-207）；只有那之前不带来源建的老任务为 `null` |
| `audio` | 只有没字幕视频（`source_path` 为 `audio`）的任务有，其余 `null`：插件按它检测说话、切段、编码。`format`（`opus` / `wav`，送识别用什么格式：任务没有识别配置、自建 WhisperX、或测试连接时没确认收 Opus 的配置用 `wav`）、`bitrate`、`vad_on`、`vad_off`、`min_gap_s`、`min_speech_s`、`min_seg_s`（识别服务地址含 `groq.com` 时用 `audio_groq_min_seg_s`，默认 6，否则 `audio_min_seg_s`，默认 2）、`target_seg_s`、`max_seg_s`、`lead_keep_s`、`idle_flush_s`、`ahead_flush_s`、`ahead_stall_s`、`ahead_stall_window_s`、`ahead_quiet_flush_s`，各项的值和含义就是后端设置 `audio_*` 的同名项 |
| `progress` | 进度。视频自带字幕的任务：还没有原文时 `null`，有了是 `done`（已定稿的字幕行数）、`total`（原文行数）、`failed`（这次没翻译成功的行数）、`refused`（其中被模型拒绝的）。没字幕视频的任务：`done` = `total` = 已出译文的句数，`failed`、`refused` 同上，另有 `received_ms`（已收到多少毫秒声音）、`prepared_until_ms`（从当前播放位置往后，字幕已连续准备到视频的哪里；当前位置还没准备好为 `null`。只算这份字幕已识别或确认静音的时间，中间小于 1.5 秒的空隙不算断开；其中有识别了还没翻译好的句子时，只算到那句开始之前）、`prepared_from_ms`（上一项是从哪个播放位置算起的，`[prepared_from_ms, prepared_until_ms]` 整段已准备好） |
| `rate_limited` | 插件据此显示“服务商暂时限制了请求次数，稍后自动继续”。任务运行中（`running`），并且正在按服务商要求等待（处理程序被限流时记下的“等到何时”还没到）时为 `true`，两种来源同一条规则（`vco/app/jobs.py` 的 `_rate_limited`）。出错后等 30 秒再试（设置 `worker_error_wait_s`）、等别的任务补完标点（2 秒）时下一次处理也在将来，但不算，为 `false`（ISS-206，2026-11-14 前视频自带字幕的任务这两种也为 `true`）。视频自带字幕的任务下一批保存（没再被限流）时去掉这个记录；从“需要处理”恢复时如果还没到那个时刻，剩下那几秒仍为 `true` |
| `initiated_by` | 总是 `extension` |
| `last_event_seq` | 这个任务最新一条推送事件的序号 |
| `created_at`、`updated_at`、`finished_at` | 建立、最近一次变化、结束的时间；没结束时 `finished_at` 为 `null` |

### 3.5 共用的回答：字幕版本说明、字幕行

**字幕版本说明**（`subtitle-matches` 的 `match` / `shared`、`reuse` 和 `cues` 的 `version`；`vco/app/saved.py` 的 `version_view`，回答格式 `SavedVersion`）。不含所有者的任何信息。

| 字段 | 含义 |
| --- | --- |
| `id`、`video_id` | 字幕编号、视频编号 |
| `status` | `in_progress` 生成中 / `complete` 完整 / `partial` 部分 |
| `source_language`、`target_language` | 原文语言（还不知道时是 `und`）、目标语言 |
| `domain` | `{id, custom_text}` |
| `created_at`、`updated_at` | 建立时间；内容最近一次变化的时间（字幕行、改译文记录的修改时间和这份字幕记下的内容更新时间中最晚的；都没有时用建立时间） |
| `total_cues` | 原文行数与已定稿字幕行数中较大的 |
| `untranslated_cues` | 原文行数减已定稿字幕行数（不小于 0） |
| `refused_cues` | 被模型拒绝翻译的行数（不超过上一项） |
| `stopped` | 这份字幕最近一次的任务是“已停止” |
| `simulated` | 由模拟模型生成（浮窗显示“模拟”） |
| `library_item_id` | 看的人自己资料库里对应的那一项（自己的，或“来自共享”的）；没有时 `null` |
| `source_kind` | 原文来自哪里：`human_caption` / `platform_auto` / `audio`；还没有原文时 `null`。插件据此判断能不能接着做 |
| `origin` | `mine` 自己的 / `shared` 别人的（含平台公共字幕） |
| `coverage` | 覆盖情况，和资料库同一个计算（见 4.4）：`complete`、`label`、`processed_ms`、`total_ms`、`percent`、`untranslated_cues`、`total_cues`（同上面的 `total_cues`）、`blocks`（已有字幕的时间段）、`gaps`（还没有字幕的时间段）。视频总长 `total_ms` 用视频表登记的；没有时用资料库那一项记下的，先看看的人自己那一项（来自共享的，和他资料库里显示的一致），再看所有者那一项 |
| `missing` | 还没处理的时间段 `[开始, 结束]`（毫秒）；视频总长不知道时，最后一段的结束为 `null`（已处理部分之后都算）；完整时为空 |

**字幕行**（`snapshot`、`cues` 的 `cues`，回答格式 `CueOut`）：`cue_id`、`revision`、`epoch`、`start_ms`、`end_ms`、`source_text`（原文）、`target_text`（译文）、`finalized`、`sentence_id`（所属句子：这句第一行的 `cue_id`；没有时 `null`）。按开始时间、`cue_id` 排序。字段含义同推送事件 `cue.finalized`（[events.md](events.md) 第二节）。

### 3.6 目录

#### `GET /languages` 常用语言清单

- **调用方与权限**：插件（选目标语言）、网站设置页和字幕详情页；不用登录。
- **输入**：无。
- **输出**：`items`：25 种常用语言，按固定顺序，每项 `tag`（BCP 47 代码，如 `zh-Hans`）、`rtl`（从右往左书写：代码第一段是 `ar`、`he`、`fa`、`ur` 时为 `true`）；`allow_custom`：总是 `true`，表示也可以用清单外的代码。显示名称由前端按界面语言生成（`Intl.DisplayNames`），后端不给。
- **语言代码的规则**（各接口用同一套检查，`vco/domain/catalog.py` 的 `is_language_tag`、`canonical_language_tag`、`is_undetermined`；插件 `apps/extension/src/detect/types.ts` 有同样的一份，两边测试按共用用例表 `packages/contracts/src/language-tags.json` 核对一致）：
  - 格式 `语言[-文字][-地区]`，语言 2–3 个字母、文字 4 个字母、地区 2 个字母或 3 位数字，整段必须完全符合（末尾带换行也不行），字母不分大小写；另外接受 `und`（不确定）和 `mul`（多种）。
  - **收下时统一写法**：语言小写、文字首字母大写、地区大写（如 `EN` → `en`、`zh-hans` → `zh-Hans`、`PT-br` → `pt-BR`），之后存、比、回答都用统一写法，`EN` 和 `en` 算一种。`GET /library` 的 `target_language` 筛选也先统一再比（4.5）。例外：`POST /videos/resolve` 的平台字幕语言只检查是否合法、不统一，原样去重和回答（插件发来前已统一，3.7）。
  - **`und` / `mul` 系**：第一段是 `und` / `mul` 的（任何大小写，含 `und-Latn`、`mul-001` 这类带后缀的）。目标语言、默认翻译语言、上传字幕的语言、修订的原文语言都不能是它；`POST /jobs`、`POST /subtitle-matches` 的原文语言写成它时**按 `auto` 处理**（等于没指定原文语言，之后各处都和选 `auto` 完全一样；插件面板“其他语言…”里手输的也一样，见 modules.md 插件 `askedSource`）。原文语言还可以写 `auto`（自动判断，只认小写）。
  - 语音识别认出的语言由处理程序另行转换（`detected_language_tag`，整段转小写；识别服务实际只回语言部分，转小写后就是统一写法）。
- **影响**：只读。
- **错误**：无业务错误。
- **规则出处**：需求 3.4。
- **示例**（模拟环境，`tests/test_account.py::test_catalogs_and_extension_latest`）：→ 200 `{"allow_custom": true, "items": [{"rtl": false, "tag": "en"}, {"rtl": false, "tag": "zh-Hans"}, …]}`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R4）。2026-12-12 排除 `und` / `mul` 改为不分大小写，原文语言的 `und` / `mul` 存成小写（以前只认小写，`UND` 会被收下、原文语言 `UND` 被当成一种语言，PLAN-036-v1，ISS-236）；写明其余代码不统一大小写。2026-12-12 改为收下时统一写法，`EN` 和 `en` 算一种；`und` / `mul` 带后缀的也算 `und` / `mul` 系；末尾带换行不再算合法（PLAN-037-v1，ISS-237）。2026-12-13 原文语言的 `und` / `mul` 系改为按 `auto` 处理（以前按 `und` / `mul` 记：有字幕的视频不能开始，录音时把 `und` / `mul` 发给识别服务，PLAN-038-v1，ISS-238）。

#### `GET /domains` 领域清单

- **调用方与权限**：插件；不用登录。
- **输入**：无。
- **输出**：`items`：8 个领域编号，按固定顺序：`general`、`finance`、`computing`、`gaming`、`technology`、`education`、`news`、`entertainment`（显示名称由插件给）；`custom.max_length`：自定义领域描述最长几个字（200）。
- **怎么用**：请求里的 `domain` 写成 `{id, custom_text}`：
  - `id` 是上面 8 个之一，或 `custom`（其他值回答 `request.invalid`）。
  - `id` 为 `custom` 时 `custom_text` 必填，去掉首尾空格后不能为空（否则 `request.invalid`，`details.field` 为 `domain.custom_text`），最长 200 字。
  - **领域决定“同条件”**：领域编号、提示词版本（现在是 1）和去掉首尾空格后的 `custom_text` 一起算成指纹（`domain_fingerprint`），指纹相同才算同一领域。命中已有字幕、加载、接着做都看它。`id` 不是 `custom` 时带了 `custom_text` 也会算进指纹（插件只在 `custom` 时带）。
- **影响**：只读。
- **错误**：无业务错误。
- **规则出处**：需求 3.4。
- **示例**（模拟环境，`tests/test_account.py::test_catalogs_and_extension_latest`）：→ 200 `{"custom": {"max_length": 200}, "items": ["general", "finance", …]}`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R4）。

#### `GET /asr/self-hosted-spec` 自建语音识别服务的格式

- **调用方与权限**：网站说明页“自建语音识别服务的格式”（`apps/web/src/pages/SelfHostedAsr.tsx`）；不用登录（ISS-126 Plan Q1）。
- **输入**：无。
- **输出**：都是后端识别调用实际用的值，页面不另写一份：

  | 字段 | 含义 | 现在的值 | 取自 |
  | --- | --- | --- | --- |
  | `sample_rate` | 送去识别的 WAV 采样率（单声道、16 位） | 16000 | `vco/domain/audio_rules.py` |
  | `in_flight` | 同一份自建配置同一时间送几段 | 1 | 设置 `whisperx_concurrency` |
  | `time_slack_s` | 回答里每一段的开始时间最多可以超出送去的声音长度几秒，超出就当回答不对 | 1 | `vco/adapters/asr.py` |
  | `no_speech_prob`、`avg_logprob` | 回答里某一段的 `no_speech_prob` 大于前者、并且 `avg_logprob` 小于后者时，当作没人说话，丢掉这一段 | 0.6、-1 | 同上 |
  | `language_max` | 回答里的语言名称最长几个字，更长的不用 | 35 | 同上 |
  | `max_attempts` | 确定没发出去（连接阶段失败）和服务商明说不收费的 5xx，最多发几次（含第一次） | 3 | `vco/adapters/http_call.py` |
  | `timeout_s` | 识别时多少秒没回答算超时 | 60 | `vco/adapters/asr.py` |
  | `test_timeout_s` | 测试连接时每个请求从连接到读完回答合计最多等几秒（其中建立连接最多 10 秒；连接阶段就失败的、服务商明说不收费的 5xx 最多共发 3 次，每次各算），整次测试另有 120 秒上限（5.2） | 20 | `vco/adapters/models.py` |
  | `ports` | 服务地址允许的端口 | `[443, 8443]` | `vco/domain/endpoints.py` |
  | `probe_s` | 测试连接送的那段固定声音大约几秒（保留一位小数） | 2.2 | 读测试声音文件的长度 |

- **影响**：只读。
- **错误**：无业务错误。
- **规则出处**：ISS-126。
- **示例**（模拟环境，`tests/test_iss126.py::test_spec_numbers_are_the_values_the_code_uses_and_need_no_login`）：→ 200 `{"avg_logprob": -1, "in_flight": 1, "language_max": 35, "max_attempts": 3, "no_speech_prob": 0.6, "ports": [443, 8443], "probe_s": 2.2, "sample_rate": 16000, "test_timeout_s": 20, "time_slack_s": 1, "timeout_s": 60}`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R4）。2026-11-15 `test_timeout_s` 的说法改准（每个请求合计 20 秒，PLAN-028-v2 R6）。

### 3.7 认出视频

#### `POST /videos/resolve` 认出视频，判断用什么生成字幕

- **调用方与权限**：插件，在视频页面打开面板、页面换视频时；已登录。
- **输入**（页面带来的数据都不可信，后端逐项检查）：
  - `platform`：`youtube` / `x`。
  - `platform_video_id`：YouTube 是 11 位视频编号（字母、数字、`_`、`-`）；X 是 1–25 位数字（视频本身的编号）。
  - `media_variant`：YouTube 必须为空；X 可以为空，或 1–25 位数字（同一条帖子有多个视频时用来区分；现在插件按视频本身的编号识别，总是传空，M0）。
  - `post_id`：X 的帖子编号（1–25 位数字），可不带。
  - `duration_ms`：插件读到的视频时长，可不带。
  - `probe`：插件看到的情况，可不带：`is_live`（直播）、`playable`（`ok` / `restricted` / `unknown`）、`captions_known`（能否确认有没有字幕；X 的视频还没加载字幕清单时为 `false`）、`caption_tracks`（最多 300 条，每条 `lang` 语言代码、`kind`：`manual` 平台标为作者上传 / `auto` 平台自动生成，含自动翻译）。
- **输出**：
  - `video`：`id`（`vid_` 开头）、`platform`、`platform_video_id`、`media_variant`、`canonical_url`、`duration_ms`（登记的时长）。规范地址由后端按平台和编号生成，不用网页给的地址：YouTube 是 `https://www.youtube.com/watch?v=<编号>`，X 是 `https://x.com/i/status/<帖子编号，没有时用视频编号>`。
  - `probe`：判断结果（`vco/app/videos.py` 的 `evaluate_probe`）。没带 `probe` 时 `status` 为 `not_probed`，其余都是“不知道”，`source_path` 为 `null`。带了时 `status` 为 `probed`：
    - `human_caption`：有作者上传的字幕为 `available`；没有、并且 `captions_known` 为 `true` 时为 `unavailable`；否则 `unknown`。`human_caption_languages`：作者字幕的语言，按插件给的顺序去重。
    - `platform_auto_languages`：X 平台自动字幕的语言（只在 X 上给；YouTube 的自动字幕不用，R03、A03）。
    - `unavailable_reason`：依次看直播 `live`、不能播放 `restricted`、这次带的 `duration_ms` 超过上限 `too_long`，取第一个；能用时为 `null`。
    - `source_path`：不能用时 `null`；有作者字幕用 `human_caption`；没有时，X 上有平台自动字幕用 `platform_auto`（ISS-085）；再没有用 `audio`（录视频声音）。
    - `video_audio`：总是 `unknown`（能不能录到声音要到开始时才知道，F07.3）。
    - `max_duration_ms`：时长上限（`max_video_duration_s` × 1000）。
- **影响**：
  - 视频表里没有这个视频（按平台、编号、`media_variant` 认）时新建一条，规范地址按这次的输入生成；已有就用原来的，规范地址不改。视频表只存可以共享的最少信息，标题等放在各人的资料库里（需求 5.1）。
  - 登记的时长是空的、这次带了时长时补上；已有时长不改。
  - 不写安全记录。
- **重复调用**：同一视频每次返回同一个 `video.id`；两个请求同时登记同一视频，由数据库唯一约束保证只有一条。
- **错误**：`video.invalid`（422：编号格式不对；`probe` 里有不合规则的语言代码时 `message` 为“字幕语言代码无效”，这时不登记视频）、`request.invalid`（字段类型、长度不对）、登录类。
- **规则出处**：需求 1.3、4.2、5.1；F07.1、F07.2、F07.3；ISS-085；R03。
- **示例**（模拟环境，`tests/test_iss085.py::test_upload_kind_must_match_job_source`）：
  请求 `{"duration_ms": 90000, "platform": "x", "platform_video_id": "2111141984752779264", "post_id": "2111142161584628060", "probe": {"caption_tracks": [{"kind": "auto", "lang": "ja"}, {"kind": "manual", "lang": "en"}], "captions_known": true, "playable": "ok"}}` → 200 `{"probe": {"human_caption": "available", "human_caption_languages": ["en"], "max_duration_ms": 7200000, "platform_auto_languages": ["ja"], "source_path": "human_caption", "status": "probed", "unavailable_reason": null, "video_audio": "unknown"}, "video": {"canonical_url": "https://x.com/i/status/2111142161584628060", "duration_ms": 90000, "id": "vid_示例1", "media_variant": "", "platform": "x", "platform_video_id": "2111141984752779264"}}`。
  错误示例（`auth.required`、`request.invalid`、`video.invalid`）见 `examples/videos.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R4）。2026-12-12 `probe.caption_tracks[].lang` 末尾带换行改为回答 `video.invalid`（以前收下；语言代码检查改为整段完全符合，PLAN-037-v1）；平台字幕语言仍只检查、不统一写法（3.6）。

### 3.8 开始任务与查看

#### `POST /jobs` 开始生成字幕

- **调用方与权限**：插件面板点“开始”，包括“接着生成”“用这份，补上缺的部分”“重新生成”；已登录。
- **输入**：
  - 请求头 `Idempotency-Key`（必填，8–100 字）：防止重复建任务。插件每次新开始用一个新的；上一次没拿到回答（断网、超时、5xx）、10 分钟内同一视频同样内容再点时，沿用原来的键和请求体（`apps/extension/src/start-key.ts`）。
  - `video_id`：`POST /videos/resolve` 返回的视频编号。
  - `source_language`：原文语言，`auto`（默认，自动判断）或语言代码（3.6；存统一写法，`und` / `mul` 系按 `auto` 处理）。`target_language`：目标语言（3.6；存统一写法，不能是 `und` / `mul` 系）。`domain`：领域（3.6）。
  - `translation_profile_id`、`asr_profile_id`：翻译、语音识别用自己的哪份模型配置，可不带。不带这个任务需要的那一份时（视频自带字幕的任务要翻译配置，录音任务两份都要），开始后会停在“需要配置”（3.3）。
  - `source_path`（必带）：插件判断的来源（`POST /videos/resolve` 的 `probe.source_path`）：`human_caption` / `platform_auto` 只要翻译配置，之后插件上传字幕；`audio` 录视频声音，翻译和识别配置都要。不带、为 `null` 或不是这三种 → `request.invalid`（ISS-207，2026-11-14 前可不带，不带时任务一直卡在进行中）。
  - `audio_upload`：`source_path` 为 `audio` 时必须是 `segments`（插件切好段再上传）；旧插件不带，回答 `request.invalid`（`details.field` 为 `audio_upload`），不建任务、不花钱。
  - `initial_position_ms`：开始时的播放位置（默认 0），记为任务的播放位置。
  - `video_meta`：`title`（最长 1000 字）、`author`（300）、`cover_url`（1000）、`duration_ms`：存进自己资料库的那一项。
  - `force_regenerate`：重新生成，不用已有的字幕（默认 `false`）。
  - `continue_version_id`：在自己的这份部分字幕上接着做（F09.3）。
  - `continue_shared_version_id`：“用这份，补上缺的部分”：把别人共享的这份部分字幕复制成自己的一份，再在复制出的那份上接着做（F11.3）。
  - `source_policy`：`human_then_audio`（默认）/ `audio_only`。只记进任务，现在没有任何地方据此判断（3.12 第 3 条）。
- **输出**（三种）：
  - 新建了任务：**201** `{"job": 任务信息（3.4）, "cache_hit": false}`。
  - 命中自己已有的完整字幕：200 `{"job": null, "cache_hit": true, "version_id": "sub_…"}`，不建任务，插件接着用 `GET /subtitle-versions/{version_id}/cues` 读取。
  - 同一个 `Idempotency-Key` 重发：200 `{"job": 原来那个任务现在的样子, "cache_hit": false}`。
- **处理顺序**（前一步出错就不做后面的）：
  0. 请求格式不对（缺请求头 `Idempotency-Key`；请求体缺必带字段或值不在允许范围，如不带 `source_path`）→ 422 `request.invalid`，`details.fields` 列出字段（如 `source_path`）；不建任务、不写安全记录。
  1. `Idempotency-Key` 不是 8–100 字 → `request.invalid`。
  2. `source_path` 为 `audio` 而 `audio_upload` 不是 `segments` → `request.invalid`（`details.field` 为 `audio_upload`）。
  3. 这个账户用过这个 `Idempotency-Key`：请求内容（整个请求体，包括 `initial_position_ms`、`video_meta`，没带的字段按默认值算；语言代码按检查后的统一写法算，`EN` 和 `en` 相同；原文语言 `und` / `mul` 系和 `auto` 相同）相同 → 返回原来的任务；不同 → `job.idempotency_conflict`。键记在任务上，不按时间过期；这份字幕被删除（任务随之删除）后，用过的键可以再用。
  4. 视频不存在 → `not_found`（`details.field` 为 `video_id`）。
  5. 这次带的 `video_meta.duration_ms` 超过 `max_video_duration_s` → `request.invalid`（`details`：`reason` 为 `too_long`、`max_duration_ms`）。只看这次带的时长，不看视频表登记的（登记的可能错，独立审查中 1，用户 2026-10-18 决定）。
  6. 带了配置编号，但不是自己的、或用途不对 → `not_found`（`details.field` 为 `translation_profile_id` / `asr_profile_id`）。
  7. 自定义领域没有描述 → `request.invalid`（`details.field` 为 `domain.custom_text`）。
  8. 然后分四种情况：
     - **带了 `continue_shared_version_id`**：同时带了 `force_regenerate` 或 `continue_version_id` → `request.invalid`（`details.field` 为 `continue_shared_version_id`）。已有进行中的任务 → `job.active_exists`。锁住要复制的那一份，确认能复制：不是自己的；我已拿到过授权（之后对方撤销共享也照常），或这一份现在正在共享（先整理所有者的组，见 4.3）；不是完整的；不是模拟生成的；至少有一句已定稿译文；并且和这次请求同条件（同一视频、目标语言、领域，原文语言相符，来源一致）。任一不满足 → `version.not_continuable`，不区分原因（A17）。然后复制（见“影响”），再在复制出的那份上按下一种情况接着做。
     - **带了 `continue_version_id`**：同时带了 `force_regenerate` → `request.invalid`（`details.field` 为 `continue_version_id`）。已有进行中的任务 → `job.active_exists`。这份字幕要能接着做：自己的、部分字幕、真实环境下不是模拟生成的，并且和这次请求同条件（同一视频、目标语言、领域；请求的原文语言不是 `auto` 时要相同；这份字幕已有原文时，来源要和这次的 `source_path` 一致）。不满足、不存在、不是自己的 → `version.not_continuable`。
     - **其余、没有 `force_regenerate`**：先找自己已有的完整字幕：同一视频、目标语言、领域，请求的原文语言不是 `auto` 时还要相同；真实环境下不用模拟生成的（ISS-031 ⑤）；有几份时用最新的。找到就回答“命中”（不看有没有进行中的任务）。
     - 然后：已有进行中的任务 → `job.active_exists`（`details.active_job_id`）。没有 `force_regenerate` 时，再找自己已有的、条件相同（原文语言也相同，`auto` 按 `und` 比）、来源相同或还没有原文、一句都没有的部分字幕（上次失败或刚开始就停了），有就在它上面接着做，不再新建（F10.6 / ISS-066）。都没有就新建。
- **影响**：
  - **新建**：
    - 新的一份字幕（生成中；原文语言 `auto` 记为 `und`，之后由处理程序或上传的字幕定下来；模拟环境下标为模拟生成）和自己资料库里的一项（标题等取自 `video_meta`）。
    - 记下视频最近一次的标题和截图地址（截图只收 `https://` 开头的），只给管理后台的内容管理显示（F18.3）。
    - 新任务（`created`，`mode` 为 `generate`，记下这次的选择和播放位置），发推送事件 `job.state`。
    - 安全记录 `job.create`。
    - 统计：当天这个账户的“生成次数”加 1（表 `daily_usage`，按设置 `stats_timezone` 的日期，当天第一次写入时还记国家，F18.1b）；记统计出错只写日志，不影响开始任务。命中已有字幕、重发同一个键都不算。
  - **接着做**（含上面“一句都没有的部分字幕”）：不新建字幕和资料库的项；这份字幕改回生成中，“没翻译成功”“被模型拒绝”的句数从这次重新计数；新任务的 `mode` 为 `fill_gaps`，`parent_job_id` 是这份字幕最近一次的任务，用的是这次的选择和这次带的模型配置（F09.3 Q4）；安全记录 `job.continue`；“生成次数”同样加 1。接着用“一句都没有的部分字幕”时，资料库里那一项排到最前（用户 2026-10-14 要求）。处理程序只处理还没有字幕的部分和没翻译成功的句子。
  - **复制别人共享的字幕**（同一个数据库事务，后面开始不了就整个撤回）：新建自己的一份部分字幕（不带对方的账户信息、用过的模型、用量、共享设置，默认不共享；后台记下从哪一份复制来，不对外返回）、原文、已定稿的译文（对方改过的就是改后的文字，不带“已修改”记录，F11.3 Q3）、已处理过的时间，和自己资料库里的一项；记下视频的标题和截图地址（同新建）；原来“只看已有的部分”拿到的那一项（来自共享）和它的授权一起删除（F11.3 Q1）；安全记录 `sharing.copy`（不记共享者）。复制期间锁住对方那一份，处理程序要等复制完成才能往里写。
  - 之后由处理程序接手：检查配置（3.3）→ 等插件送来字幕或声音 → 识别、翻译；进展通过推送事件告诉插件。
- **同时发生时**：同一个键同时发两次，数据库唯一约束挡住后一个，后一个返回前一个建的任务（内容相同时）或 `job.idempotency_conflict`；两个不同的请求同时开始，“同一账户只有一个进行中任务”的唯一索引挡住后一个，回答 `job.active_exists`。
- **错误**：`request.invalid`、`job.idempotency_conflict`、`not_found`、`job.active_exists`（`details.active_job_id`）、`version.not_continuable`、登录类。
- **规则出处**：F06.3、F06.4（任务与幂等）；F07.2、F07.3（来源）；F09.3（接着做）；F10.6、ISS-066；F11.3（复制共享字幕）；F18.1b（统计）；M4.8 F2（时长上限）；ISS-181 S3 D8（旧插件）；需求 8.3（同时只有一个进行中任务）；架构文档第 10 章。
- **示例**（模拟环境，`tests/test_jobs.py::test_fake_pipeline_and_snapshot`，这一次命中了已有字幕）：
  请求 `{"asr_profile_id": "mp_示例3", "domain": {"id": "computing"}, "source_path": "human_caption", "target_language": "zh-Hans", "translation_profile_id": "mp_示例2", "video_id": "vid_示例1", "video_meta": {"title": "Demo"}}` → 200 `{"cache_hit": true, "job": null, "version_id": "sub_示例4"}`。新建时回答的任务信息和 `GET /jobs/{job_id}` 的示例同样。
  错误示例（`job.active_exists`、`job.idempotency_conflict`、`not_found`、`request.invalid`、`version.not_continuable`）见 `examples/jobs.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R4）。2026-11-14 `source_path` 改为必带，不带回答 `request.invalid`（PLAN-030-v1，ISS-207）。2026-12-12 `target_language` 写成大写的 `und` / `mul` 也回答 `request.invalid`；`source_language` 写成任何大小写的 `und` / `mul` 按小写记，找已有字幕、同一键重发的比对随之按小写（以前 `UND` 被当成一种语言，PLAN-036-v1，ISS-236）。2026-12-12 `source_language`、`target_language` 存统一写法，找已有字幕、同条件空字幕、同一键重发的比对随之按统一写法，回答里任务的语言也是统一写法；`und-Latn` 这类原文语言按 `und` 记、目标语言回答 `request.invalid`；末尾带换行回答 `request.invalid`（PLAN-037-v1，ISS-237）。2026-12-13 `source_language` 写成 `und` / `mul` 系（任何大小写、带后缀）按 `auto` 处理：任务设置记 `auto`、有字幕的视频能开始、录音时不再把 `und` / `mul` 发给识别服务、找已有字幕不限原文语言、同一键先 `und` 后 `auto` 算同一个请求（以前按 `und` / `mul` 记，PLAN-038-v1，ISS-238）。

#### `GET /jobs` 自己的任务列表

- **调用方与权限**：网站“任务”区（`apps/web/src/jobs.tsx`）、插件；已登录。
- **输入**：查询参数 `limit`（1–50，默认 20）；`cursor`：上一页回答里的 `next_cursor`，第一页不带。
- **输出**：`items`：任务信息（3.4）列表，新的在前（按建立时间、编号倒序）；`next_cursor`：还有下一页时是这一页最后一个任务的编号，否则 `null`。
- **影响**：只读。
- **错误**：`request.invalid`（`limit` 超出范围；`cursor` 不存在或不是自己的任务，`message` 为“cursor 无效”）、登录类。
- **规则出处**：F06.3。
- **示例**（模拟环境，`tests/test_jobs.py::test_job_list_pagination`）：`GET /jobs?limit=2&cursor=job_示例1` → 200 `{"items": [{"id": "job_示例2", "status": "cancelled", "mode": "generate", "source_path": "human_caption", "progress": null, "title": "Demo", …}], "next_cursor": null}`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R4）。

#### `GET /jobs/{job_id}` 一个任务的情况

- **调用方与权限**：网站、插件；已登录，只能看自己的。
- **输入**：路径里的任务编号。
- **输出**：任务信息（3.4）。
- **影响**：只读。
- **错误**：`not_found`、登录类。
- **规则出处**：F06.3。
- **示例**（模拟环境，`tests/test_iss085.py::test_platform_auto_needs_only_translation_and_completes`）：→ 200 `{"id": "job_示例1", "status": "awaiting_capture", "mode": "generate", "source_path": "platform_auto", "source_language": "auto", "target_language": "zh-Hans", "domain": {"custom_text": null, "id": "news"}, "audio": null, "progress": null, "rate_limited": false, "last_event_seq": 3, "video": {"canonical_url": "https://x.com/i/status/2111142161584628060", "duration_ms": 90000, "id": "vid_示例3", "platform": "x"}, …}`；错误示例 `not_found` 见 `examples/jobs.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R4）。

#### `GET /jobs/{job_id}/snapshot` 任务情况和已有字幕

- **调用方与权限**：插件浮窗（`apps/extension/src/overlay/worker.ts`），开始看、重连、推送位置太旧时；已登录，只能看自己的。
- **输入**：路径里的任务编号。
- **输出**：
  - `job`：任务信息（3.4）。
  - `simulated`：这份字幕由模拟模型生成。
  - `last_event_seq`：读快照这一刻的最新事件序号。之后从这个序号起订阅推送，不会漏也不会多。
  - `cues`：这份字幕现在的全部字幕行（3.5，包括这份字幕以前的任务写的）。
  - `failed_ranges`：这个任务记为没翻译成功的句子时间段 `[开始, 结束]`（毫秒），和推送 `cue.failed` 同一口径（ISS-179）；没字幕视频的任务为空。
- **影响**：只读；读的时候锁住任务这一行，保证任务、字幕和序号是同一时刻的。
- **错误**：`not_found`、登录类。
- **规则出处**：F06.4；架构文档第 10 章；ISS-179。
- **示例**（模拟环境，`tests/test_iss179.py::test_some_sentences_failed_only_those_pushed`）：→ 200 `{"cues": [{"cue_id": "c1", "end_ms": 1900, "epoch": 0, "finalized": true, "revision": 1, "sentence_id": "c1", "source_text": "Sentence number 0.", "start_ms": 0, "target_text": "译Sentence number 0."}, …], "failed_ranges": [[2000, 3900], [6000, 7900]], "job": {"status": "partial", "progress": {"done": 3, "failed": 2, "refused": 0, "total": 5}, …}, "last_event_seq": 13, "simulated": false}`；错误示例 `not_found` 见 `examples/jobs.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R4）。

#### `GET /jobs/{job_id}/events` 订阅推送事件

- **调用方与权限**：插件浮窗；已登录，只能订阅自己的任务。
- **输入**：查询参数 `after`（从哪个序号之后开始，不小于 0），或请求头 `Last-Event-ID`；都不带时从 0 开始。
- **输出**：`text/event-stream`。连接上发什么、什么时候结束、断了怎么重连，见 [events.md](events.md) 第一节；每种事件的内容见第二节。
- **影响**：只读。每一轮读事件都重新确认登录还有效、任务还是自己的。打开了运行记录（设置 `ops_timing_enabled`）时，记下每条事件从写进数据库到推送出去的时间（S4，给管理后台运行情况用；补发历史时不记）。
- **错误**：`events.cursor_expired`（410，`details.last_event_seq`：给的位置之后的事件已被清理，先读快照）、`request.invalid`（`after` 不对）、`not_found`、登录类。订阅中登录失效时不回答错误码，而是推送一条结束通知后断开（[events.md](events.md) 第一节）。
- **规则出处**：F06.4；架构文档 10.3；PLAN-015-v1-C2；S4 D2。
- **示例**（模拟环境）：推送内容示例库不记录（`tests/test_c2.py::test_t12_sse_closes_when_session_expires` 只记了 200）；错误示例（`auth.required`、`events.cursor_expired`、`not_found`）见 `examples/jobs.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R4）。

### 3.9 任务进行中

#### `POST /jobs/{job_id}/playback` 报告播放位置和倍速

- **调用方与权限**：插件（`sw.ts` 录音时、浮窗 `overlay/worker.ts` 播放时），定时报告，拖动、改倍速时立即报告；已登录，只能报告自己的任务。
- **输入**：
  - `position_ms`（不小于 0）、`rate`（0.25–4）。
  - `epoch`（不小于 0）：插件读位置时的毫秒时间，越大越新。
  - `prefetch_failure`：刚发生的一次字幕预读失败的原因（`timeout` / `page_interrupted` / `seek_back` / `no_track` / `error`），可不带（ISS-053）。
  - `waiting`：插件正在自动暂停等字幕（默认 `false`）。
- **输出**：`accepted`、`playback`（现在记下的 `{position_ms, rate, epoch}`）。
- **处理**：
  - `epoch` 比已记下的小：不改，回答 `accepted: false` 和已记下的位置（旧报告不覆盖新的）。
  - 否则记下这次的位置、倍速、`epoch`。处理程序据此决定先处理哪里：视频自带字幕的任务从当前位置往后翻译；没字幕视频的任务优先识别当前位置附近的声音，只安排当前位置往后 30 秒以内的（设置 `lead_limit_s`）。
  - 没字幕视频的任务：判断这次是不是拖动来的（比按上次位置、两次 `epoch` 之差和上次倍速算出的范围前后各超出 3 秒；还没报过位置时，`epoch` 不同或位置差超过 3 秒就算），是就让处理程序立即按新位置重新安排。任务还没结束时，这次报告也算“插件还在”（处理程序 5 分钟既没收到声音、也没收到这个报告，就当录音已结束）；`waiting`、`prefetch_failure` 只记进任务供排查，`prefetch_failure` 只留最近 20 条。
- **影响**：改任务的播放位置；不发推送事件、不写安全记录。任务已经结束也照样记下、回答 `accepted: true`。
- **重复调用**：同样的报告再发一次，结果相同。
- **错误**：`request.invalid`（取值超出范围）、`not_found`、登录类。
- **规则出处**：F06.3；F07.3；S2a；C4 R-P2-21（拖动）；ISS-053；ISS-063。
- **示例**（模拟环境，`tests/test_engine.py::test_lead_limit_waits_for_playback`）：请求 `{"epoch": 0, "position_ms": 0, "rate": 1}` → 200 `{"accepted": true, "playback": {"epoch": 0, "position_ms": 0, "rate": 1}}`；错误示例（`not_found`、`request.invalid`）见 `examples/jobs.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R4）。

#### `POST /jobs/{job_id}/source-track` 上传视频自带的字幕

- **调用方与权限**：插件，在视频自带字幕的任务（`source_path` 为 `human_caption` / `platform_auto`）建好后，上传从页面取到的字幕；已登录，只能传自己的任务。
- **输入**（不可信，后端重新检查）：
  - `platform`：`youtube` / `x`。`language`：字幕语言（3.6；存统一写法，判断是不是同一份字幕也按统一写法算；不能是 `und` / `mul` 系；插件上传前已把大小写统一，见 modules.md 插件 `sanitizeCaptions`）。
  - `kind`：`manual` 作者上传的字幕；`auto` X 平台自动字幕（只在 X、任务来源为 `platform_auto` 时收，ISS-085）。
  - `auto_translated`：平台自动翻译的字幕（默认 `false`；为 `true` 时不收）。`label`：平台上的字幕名称（最长 200 字）。
  - `cues`：最多 10000 行，每行 `start_ms`、`end_ms`、`text`（最长 2000 字）。
- **输出**：`accepted`（收下了没有）、`job`（任务信息，3.4）。
- **处理顺序**：
  1. 不是自己的任务 → `not_found`。任务来源不是视频自带字幕 → `job.invalid_transition`（`details.to` 为 `source_track`）。
  2. 整理：按开始、结束时间排序；每行去掉控制字符、合并空白；去掉空行；每行最多留 1000 字；完全相同的行只留一行。整理后的内容和语言算一个指纹。
  3. 这份字幕已经有原文时：
     - 接着做的任务、还没确认过原文、并且任务还没开始翻译（状态是 `created`、`probing`、`awaiting_capture`、`blocked_configuration` 之一）：这次的字幕和原来的指纹相同，就收下（`accepted: true`），在原来的原文上接着翻译；不同（作者改过字幕）→ 任务结束，原因 `source.changed`（状态 `failed`；正在“需要配置”时为 `cancelled`），原来的字幕不变，不调用模型，回答 `accepted: false`。
     - 其余情况：指纹相同 → `accepted: true`，什么都不改；不同 → `job.source_exists`。
  4. 任务状态不是上面四种 → `job.invalid_transition`。
  5. 检查内容，不合格 → 任务失败（任务信息的 `error_code` 为 `source.invalid`），回答 `accepted: false`，不调用模型。具体原因不在回答里，在推送事件 `job.state` 的 `details.reason`，是下面之一（任务正在“需要配置”时不能直接转为失败，见下面“需要配置时内容不合格”）：平台和视频不符 `platform_mismatch`；自动翻译的 `auto_translated`；字幕种类和任务来源不符，或 `auto` 不在 X 上 `kind_mismatch`；整理后没有内容 `empty`；有一行结束不晚于开始 `bad_timing`；合计超过 1500000 字 `too_large`；视频时长已知、并且（排序后）最后一行的结束超过时长 5 秒以上 `beyond_duration`。
     - **需要配置时内容不合格**：状态规则不允许从 `blocked_configuration` 直接转为失败，整个请求回答 409 `job.invalid_transition`（`details`：`from` 为 `blocked_configuration`、`to` 为 `failed`），什么都不改（安全记录也不写）。上传字幕时只有这一种情况会带这个组合。插件据此当场停止任务，面板显示“这份字幕无法使用（时间或内容异常），已停止。”（`apps/extension/src/start-outcome.ts` 的 `uploadFailure`，ISS-208）；上传遇到其他错误，插件同样停止任务，面板显示“没能开始翻译，请稍后再试。”。
  6. 合格：自己以前对同一视频上传过内容完全相同、同一来源的字幕，就直接用那一份（需求 5.1：本人的原文可以跨目标语言复用）；否则新建原文（`trk_` 开头，每行编号 `c1`、`c2`……）。
- **影响**（收下时）：
  - 这份字幕记下用哪份原文；开始时原文语言选的是 `auto`（写成 `und` / `mul` 系的也算，3.6）时，这份字幕的原文语言改为字幕的语言，发推送事件 `language.detected`。
  - 发推送事件 `source.selected`（来源、语言、行数），叫醒处理程序开始翻译。
  - 安全记录 `job.source_track`（结果 `ok`；不收时 `rejected`，作者改过时 `changed`）。
  - 处理程序检查完配置后最多等 120 秒（`vco/worker/human.py` 的 `TRACK_WAIT_S`），还没收到字幕就让任务失败（`source.track_missing`）。
- **重复调用**：同样的内容再传一次回答 `accepted: true`，不重复保存；内容不同回答 `job.source_exists`。
- **错误**：`job.invalid_transition`、`job.source_exists`、`not_found`、`request.invalid`（字段格式，如超过 10000 行）、`request.too_large`、登录类。和同一账户在网站删除内容一样的旧字幕同一瞬间发生时，可能回答一次 `internal`（4.12 第 7 条）。
- **规则出处**：F07.2；F09.3（接着做时原文要相同）；ISS-085；需求 5.1；R03。
- **示例**（模拟环境，`tests/test_iss085.py::test_continue_platform_auto_changed_captions_not_continued`）：
  请求 `{"cues": [{"end_ms": 1900, "start_ms": 0, "text": "Sentence number 0."}, {"end_ms": 3900, "start_ms": 2000, "text": "Sentence number 1."}, …（共 45 行，只列 2 行）], "kind": "auto", "label": "ja (auto-generated)", "language": "ja", "platform": "x"}` → 200 `{"accepted": true, "job": {"status": "created", "source_path": "platform_auto", "progress": {"done": 0, "failed": 0, "refused": 0, "total": 45}, …}}`。
  错误示例（`job.invalid_transition`、`job.source_exists`、`not_found`、`request.invalid`、`request.too_large`）见 `examples/jobs.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R4）。2026-11-14 写明“需要配置时内容不合格”的回答与插件的做法（后端不变，插件改提示，PLAN-030-v1，ISS-208）。2026-12-12 `language` 写成大写的 `und` / `mul` 也回答 `request.invalid`（以前会收下，PLAN-036-v1，ISS-236）。2026-12-12 `language` 存统一写法（判断是不是同一份字幕也按统一写法），`und-Latn` 这类带后缀的、末尾带换行的也回答 `request.invalid`（PLAN-037-v1，ISS-237）。2026-12-13 开始时原文语言写成 `und` / `mul` 系的任务，收下字幕后也把原文语言改为字幕的语言（以前一直是 `und` / `mul`，PLAN-038-v1，ISS-238）。

#### `POST /jobs/{job_id}/audio-segments` 上传插件切好的一段声音

- **调用方与权限**：插件（`sw.ts`），没字幕视频的任务；已登录，只能传自己的任务。插件在浏览器里检测说话、切段、压缩，后端不解码、不做语音检测（ISS-181 S3）。
- **输入**（不可信，后端重新检查）：
  - `epoch`（0–1000000）：段号。拖动、改倍速、广告、断网缓冲溢出时插件换新段号。收段时照原样记下；接着做的任务里，处理程序给句子编号时用“起点 + 插件段号”（起点是这份字幕已用过的最大段号 + 1），免得和上一次重复。
  - `seq`（0–10000000）：这一段在段号里的序号。
  - `source`：声音从哪来：`a` 播放器已下载的声音、`b` 字幕预读、`c` 边看边录。同一个段号只能有一种。
  - `start_frame`、`end_frame`：这一段在插件音频时钟上的起止帧号（16 kHz）。
  - `format`：`opus` / `wav` / `silent`（静音段，不带声音）。
  - `audio_start_frame`：送识别的声音从哪一帧开始（插件已去掉段首不说话的部分）；静音段不带。
  - `audio`（base64）、`sha256`（声音内容的校验值）：静音段不带。
  - `anchors`（最多 60 个）：时间点，每个是 `f`（帧号）、`m`（这一刻的视频位置，毫秒）、`r`（倍速），后端据此把识别结果换算回视频时间。每个段号第一次上传必须带。
  - `gap_ms`：这一段之前因断网太久（插件缓冲超过 30 秒）而丢掉的声音（毫秒），记为缺口。
  - `idle_ms`：切下这一段后插件手上已没有这个段号的声音时，距最后一次收到声音过了多少毫秒；手上还有声音时不带。处理程序据此判断这一段最后一句是否已说完。
- **输出**：`accepted`、`duplicate`（是不是重复上传）、`status`（任务现在的状态）、`format`（之后的段用什么格式：识别服务不收 Opus 时变为 `wav`，插件随之改）。
- **处理顺序**：
  1. 不是自己的任务 → `not_found`。不是没字幕视频的任务、任务不在 `created` / `probing` / `awaiting_capture` / `running`，或录音已结束 → `audio.not_accepting`（`details.status`）。
  2. 结束帧要大于开始帧，这一段不长于设置 `audio_max_seg_s`（默认 10 秒）加 512 帧 → 否则 `request.invalid`。
  3. 检查声音（不合格都是 `request.invalid`，`message` 说明哪里不对）：静音段不能带声音；说话的段必须带声音、校验值和送识别的起点，起点在段内；base64 长度不超过最长一段的 WAV；能解码；校验值相符。WAV：16 kHz、单声道、16 位，只有格式和数据两块，长度和声明一致。Opus：大小不超过按码率算的上限；OGG 结构正确（只看结构不解码，`vco/domain/ogg.py`），时长和声明一致。
  4. 同一个段号、序号已经收过：内容、格式、起止帧都相同 → `accepted: true`、`duplicate: true`，什么都不改；不同 → `audio.chunk_conflict`。
  5. `opus` 格式，但任务的识别配置不是兼容 OpenAI 的服务（任务没有识别配置、自建 WhisperX，或配置已删除）→ `request.invalid`（这种情况一开始就只收 WAV）。
  6. 时间点不在这一段前 5 秒到后 2 秒以内，或视频位置超过 24 小时 → `request.invalid`。不按登记的视频时长检查（登记的可能是广告的时长）。
  7. 同一段号的来源和以前不同、段号第一次上传没带时间点、和同一段号已收的段重叠 → `request.invalid`。
  8. 最近 60 秒（按数据库时间）收到的声音加上这一段，超过 150 秒（边看边录）或 300 秒（`a` / `b` 提前拿到的声音）→ `audio.rate_limited`（429，`details.retry_after_s` 为 5）。静音段也按声明的长度算。
  9. 这个任务收到的声音合计超过 3 小时 → `audio.not_accepting`（`details.reason` 为 `too_long`）。
- **影响**（收下时）：
  - 这个任务第一次收到声音时，登记一条临时声音记录（最晚删除时间为 `temp_audio_max_h` 小时后，F09.2）。
  - 说话的段写进临时目录 `audio_dir/<任务编号>/<段号>_<序号>.ogg|wav`；静音段没有文件。处理程序识别完后删除。
  - 记一条收到的段（`job_chunks`）；累加任务已收到的声音长度（`progress.received_ms`）和缺口；记下“插件还在”的时间。
  - 任务在 `awaiting_capture` 时转为 `running`（推送 `job.state`）。
  - 叫醒处理程序；正在按服务商要求等待（限流）时不提前。
  - 不写安全记录。
- **重复调用**：同一段同样内容重传，回答 `duplicate: true`，只算一次（网络重试安全）。录音已结束或任务已不在可收的状态时，第 1 步先回答 `audio.not_accepting`，不会走到“重复”的判断。
- **错误**：`audio.not_accepting`（409，`details.status`，可能有 `details.reason`）、`audio.chunk_conflict`、`audio.rate_limited`、`request.invalid`、`not_found`、登录类。
- **规则出处**：F07.3；ISS-181 S3（D4 段的格式、D5 收段、D7 格式切换）；S2b（声音来源）；PLAN-015-v1-A4（临时声音）；F09.2。
- **示例**（模拟环境，`tests/test_iss181_s3_upload.py::test_opus_retry_still_duplicate_after_profile_changes`，这一次是重传）：
  请求 `{"anchors": [{"f": 0, "m": 0, "r": 1}], "audio": "<省略>", "audio_start_frame": 0, "end_frame": 32000, "epoch": 0, "format": "opus", "gap_ms": 0, "idle_ms": 0, "seq": 0, "sha256": "d21845ef…", "source": "c", "start_frame": 0}` → 200 `{"accepted": true, "duplicate": true, "format": "wav", "status": "created"}`。
  错误示例（`audio.chunk_conflict`、`audio.not_accepting`、`audio.rate_limited`、`auth.required`、`auth.session_expired`、`not_found`、`request.invalid`）见 `examples/jobs.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R4）。

#### `POST /jobs/{job_id}/audio-chunks` 旧插件的上传方式（已停用）

- **调用方与权限**：只有旧插件（每秒一包原始声音）会调用；已登录。
- **输入**：不读请求体。
- **输出**：没有成功的情况。不是自己的任务 → `not_found`；否则一律回答 `audio.not_accepting`（409，`details`：`status` 为任务状态、`reason` 为 `client_outdated`），旧插件收到后停止录音（ISS-181 S3 D8，一级 Plan Q12）。
- **影响**：无。
- **错误**：`audio.not_accepting`、`not_found`、登录类。
- **规则出处**：ISS-181 S3 D8。
- **示例**（模拟环境）：成功示例暂无（这个接口不会成功）；错误示例（`audio.not_accepting`、`not_found`）见 `examples/jobs.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R4）。

#### `POST /jobs/{job_id}/capture-end` 录音结束

- **调用方与权限**：插件，录音停止、视频播完、换视频、关页、退出登录、录音出错时；已登录，只能操作自己的任务。
- **输入**：`reason`：`user` 停止 / `ended` 视频播完 / `navigate` 换视频 / `closed` 关页 / `logout` 退出登录 / `error` 录音出错。
- **输出**：任务信息（3.4）。
- **影响**：
  - 第一次调用：记下录音已结束、原因和时间；之后不再收声音（`audio-segments` 回答 `audio.not_accepting`）；叫醒处理程序（正在按服务商要求等待时不提前）。不发推送事件，不写安全记录。
  - 已收到的声音照常处理完，处理程序处理完后结束任务（完整或部分；一点声音都没收到为失败 `capture.no_audio`）。怎样算完整属于处理程序的规则，见 [modules.md](modules.md) 1.4“结束”。
  - 不检查任务状态：任务已结束也照样记下（没有其他作用）。
- **重复调用**：录音已结束时什么都不改，照常回答。
- **错误**：`audio.not_accepting`（不是没字幕视频的任务，`details.status`）、`request.invalid`（`reason` 不对）、`not_found`、登录类。
- **规则出处**：F07.3；ISS-181 S3。
- **示例**（模拟环境，`tests/test_iss136_139.py::test_t16_after_fix_queued_translation_continues`）：请求 `{"reason": "ended"}` → 200 任务信息 `{"status": "probing", "source_path": "audio", "audio": {"format": "wav", "max_seg_s": 10, "min_seg_s": 2, …}, "progress": {"done": 0, "failed": 0, "prepared_from_ms": 0, "prepared_until_ms": 0, "received_ms": 2550, "refused": 0, "total": 0}, …}`；错误示例（`not_found`、`request.invalid`）见 `examples/jobs.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R4）。

#### `POST /jobs/{job_id}/cancel` 停止任务

- **调用方与权限**：插件（面板“停止”，开始新任务前先停掉进行中的）；已登录，只能停自己的。
- **输入**：无。
- **输出**：任务信息（3.4）。
- **影响**（任务还在进行中时）：
  - 任务转为 `cancelled`，发推送事件 `job.state` 和 `job.cancelled`；记下结束时间；这份字幕从生成中改为部分。
  - 没字幕视频的任务：同时记下录音已结束（原因 `user`），不再收声音；**已收到的声音由处理程序照常处理完**，结果照样写进这份字幕，但不再推送（[events.md](events.md) 第五节第 11 条）。
  - 安全记录 `job.cancel`。
  - 管理后台停用账户时用同样的做法停掉这个账户的任务（原因记为 `disabled`，F18.2 Q1）。
- **重复调用**：任务已结束时什么都不改，回答当前的任务信息。
- **错误**：`not_found`、登录类。
- **规则出处**：F06.3；F07.3；F18.2。
- **示例**（模拟环境，`tests/test_jobs.py::test_job_list_pagination`）：→ 200 `{"id": "job_示例1", "status": "cancelled", "finished_at": "2026-11-13T07:03:01.411026+09:00", …}`；错误示例 `not_found` 见 `examples/jobs.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R4）。

#### `POST /jobs/{job_id}/resume` “需要配置”的任务配好后继续

- **调用方与权限**：网站“任务”区的“继续”（`apps/web/src/jobs.tsx`）、插件；已登录，只能操作自己的。
- **什么时候能调用**：任务在 `blocked_configuration`（需要配置）。24 小时（`blocked_expire_h`）没有继续，处理程序会自动停止它。
- **输入**：无。
- **输出**：任务信息（3.4），状态为 `probing`。
- **影响**：
  - 任务没记翻译（或识别）配置、或记下的已删除（或不是自己的）时，改用自己这种用途最新建的一份配置（没有就不改）。记下的配置还在、只是没有密钥或没测试通过时不换。
  - 任务转为 `probing`，清掉原因（`error_code`），发推送事件 `job.state`，叫醒处理程序重新检查配置（3.3）；还不满足会再次转为“需要配置”。
  - 不写安全记录。
- **重复调用**：第二次时任务已不在“需要配置”，回答 `job.invalid_transition`。
- **错误**：`job.invalid_transition`（409，`details.from` 为当前状态、`details.to` 为 `probing`）、`not_found`、登录类。
- **规则出处**：F07.3“配置好后继续”；F09.2 Q1（自动停止）；F10.7。
- **示例**（模拟环境，`tests/test_f10_7.py::test_resume_blocked_job_from_website`）：→ 200 `{"id": "job_示例1", "status": "probing", "error_code": null, …}`；错误示例（`job.invalid_transition`、`not_found`）见 `examples/jobs.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R4）。

### 3.10 已保存字幕与共享

#### `POST /subtitle-matches` 找同条件的已有字幕

- **调用方与权限**：插件面板，选好目标语言和领域后；已登录。不建任务、不调用模型。
- **输入**：`video_id`、`source_language`（默认 `auto`；按统一写法比，`und` / `mul` 系按 `auto` 处理）、`target_language`（按统一写法比，不能是 `und` / `mul` 系）、`domain`（3.6）。
- **输出**：
  - `active_job`：自己在这个视频上有进行中的任务，并且条件相同（目标语言、领域相同；请求或那个任务的原文语言是 `auto`，或两者相同）时，是那个任务的任务信息（3.4），这时 `match`、`shared` 都是 `null`、`others` 是空列表、`others_total` 是 0，面板显示任务进度。
  - `match`：自己的、同条件的一份已保存字幕（字幕版本说明，3.5）：完整或部分、至少一句已定稿译文；请求的原文语言不是 `auto` 时还要相同；真实环境下不算模拟生成的（ISS-031 ⑤）；完整的优先，再按建立时间取最新的。没有为 `null`。
  - `shared`：别人共享的一份（含平台公共字幕）：同条件、生成中 / 完整 / 部分、至少一句已定稿译文、不是模拟生成的，并且正在共享或我已拿到授权（对方撤销后照常）。几份里选：完整的优先 → 已处理时间最多 → 最近更新 → 编号。自己已有 `match` 时，只有自己的不完整、而共享的完整或已处理更多才给，否则为 `null`。
  - `others`：这个视频你自己其他设置的字幕（ISS-258），一种设置一行，最多 20 行；`others_total` 是一共几行（超过 20 时只回前 20 行）。“一种设置”按目标语言、领域分（自定义领域再按描述，去掉首尾空格后比）。每一行是面板改用这一行的设置（`target_language`、`domain`，原文语言用 `switch_source`）后照常查找会选中的那一份：先看自己进行中的任务（条件同 `active_job`，这时 `status` 为 `in_progress`），再按 `match` 同样的条件和顺序（完整的优先，再按建立时间取最新的）；所以同一种设置有几份时只列会被选中的那一份。和这次请求同一种设置、只差原文语言的：先试原文语言 `auto`，再试那几份各自的原文语言，原文语言和请求不同、选得中的各列一行（`switch_source` 是那种原文语言或 `auto`）。已作为 `match` 的那一份不列，同一份字幕只列一次。不列：别人的（含共享给我的）、没有已定稿译文的、真实环境下模拟生成的、按现在的领域规则选不中的（领域指纹版本不同）、发不出合法查找的设置（领域已不在领域列表里、描述超长等）。
  - `others` 每行：`id`、`target_language`、`domain`（`id`；`custom_text` 是自定义领域的描述，其他为 `null`）、`source_language`、`detected_source_language`（原文语言记为 `und` 时识别出的语言，没有或不是 `und` 时为 `null`）、`switch_source`、`status`（`in_progress` / `complete` / `partial`）、`created_at`。
  - `others` 顺序：和这次请求同目标语言的在前，其他目标语言按代码；同目标语言内 生成中 → 完整 → 部分，再按建立时间新的在前，一样时编号大的在前。插件面板把其他目标语言的几组再按界面语言的语言名称重排（modules.md 3.2 `orderOthers`）。
- **影响**：
  - 选共享的那份时，会先整理那份的所有者在这个视频上的组（一组字幕只有显示的那份对外共享，整理可能把共享记号挪到那一组显示的那份上，然后再选一次），整理规则见 4.3。
  - 列 `others` 只读，不改任何数据；同样的请求重复查找结果相同。
  - 不写安全记录。
- **错误**：`not_found`（视频不存在，`details.field` 为 `video_id`）、`request.invalid`（自定义领域没有描述等）、登录类。
- **规则出处**：F09.1；F11.2 第二节（共享推荐）、F11.1-v2（一组只显示一份）；原型 v8 Q3（共享的要更完整才提）；ISS-031 ⑤；A17；ISS-258（PLAN-051-v1、PROTO-001-v29：`others`）。
- **示例**（模拟环境，`tests/test_iss258.py::test_case_a_other_domain_one_row_and_switch`）：请求 `{"domain": {"custom_text": null, "id": "general"}, "source_language": "auto", "target_language": "zh-Hans", "video_id": "vid_示例1"}` → 200 `{"active_job": null, "match": null, "others": [{"created_at": "2026-12-20T13:55:57.312468+09:00", "detected_source_language": "en", "domain": {"custom_text": null, "id": "computing"}, "id": "sub_示例2", "source_language": "und", "status": "partial", "switch_source": "auto", "target_language": "zh-Hans"}], "others_total": 1, "shared": null}`（选的“通用”没有，只有“计算机”的一份部分字幕）；找到时的字幕版本说明见下面 `reuse` 的示例。错误示例（`auth.required`、`not_found`、`request.invalid`）见 `examples/subtitle-matches.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R4）。2026-12-12 `target_language` 写成大写的 `und` / `mul` 也回答 `request.invalid`；`source_language` 写成任何大小写的 `und` / `mul` 按小写比（以前只认小写，PLAN-036-v1，ISS-236）。2026-12-12 语言代码按统一写法比，`EN` 能找到 `en` 的字幕和进行中的任务；`und-Latn` 这类原文语言按 `und` 比、目标语言回答 `request.invalid`；末尾带换行回答 `request.invalid`（PLAN-037-v1，ISS-237）。2026-12-13 `source_language` 写成 `und` / `mul` 系按 `auto` 处理，找已保存字幕和进行中的任务都不限原文语言（以前只找原文语言记为 `und` / `mul` 的，PLAN-038-v1，ISS-238）。2026-12-20 回答加 `others`、`others_total`：这个视频你自己其他设置的字幕（PLAN-051-v1，ISS-258）；示例换成有 `others` 的一条（按重新采集的示例）。

#### `POST /subtitle-versions/{version_id}/reuse` 加载别人共享的字幕

- **调用方与权限**：插件面板“用这份”（`POST /subtitle-matches` 给出的 `shared`）；已登录。不建任务、不调用模型。
- **输入**：`video_meta`：`title`、`author`、`cover_url`、`duration_ms`（同 `POST /jobs`），存进自己资料库“来自共享”的那一项。
- **输出**：`library_item_id`（自己资料库里那一项）、`version`（字幕版本说明，3.5，`origin` 为 `shared`）。
- **处理顺序**：
  1. 这份字幕不存在、或是自己的 → `not_found`。
  2. 我已经拿到过它（资料库里有“来自共享”的那一项）→ 直接返回那一项，对方之后撤销共享也照常。
  3. 对方在这个视频上一份共享的都没有 → `not_found`（不加锁）。
  4. 整理对方这一组、锁住这一份：已不在共享、是模拟生成的、没有已定稿译文 → `not_found`。共享的确认和建授权在同一把锁里，对方撤销一提交就不会再有新的人拿到（A07）。
  5. 等锁期间自己的另一次加载已经建好了 → 返回那一项。
- **影响**（新拿到时）：建一条授权（`grt_` 开头）和自己资料库里“来自共享”的一项（`lib_` 开头）；记下视频的标题和截图地址（同 `POST /jobs`）；安全记录 `sharing.reuse`（对象是资料库那一项，不记共享者）。遇到数据库互等（和删除同时进行）自动重做一次。
- **重复调用**：返回同一项，不重复建。
- **错误**：`not_found`（不区分原因，A17）、`request.invalid`、登录类。
- **规则出处**：F11.2（PLAN-005-v4-F11.2）；A07；A17；M4.8 F8（互等重做）。
- **示例**（模拟环境，`tests/test_f11_2.py::test_after_reuse_owner_switches_to_better`）：
  请求 `{"video_meta": {"author": "A", "duration_ms": 600000, "title": "My copy"}}` → 200 `{"library_item_id": "lib_示例2", "version": {"id": "sub_示例1", "origin": "shared", "status": "partial", "source_kind": "audio", "coverage": {"blocks": [[0, 300000]], "complete": false, "gaps": [[300000, 600000]], "label": "percent", "percent": 50, "processed_ms": 300000, "total_cues": 2, "total_ms": 600000, "untranslated_cues": 0}, "missing": [[300000, 600000]], "library_item_id": "lib_示例2", …}}`。
  错误示例（`auth.required`、`not_found`）见 `examples/subtitle-versions.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R4）。

#### `GET /subtitle-versions/{version_id}/cues` 读一份已保存字幕的全部内容

- **调用方与权限**：插件（加载已保存或共享的字幕、`POST /jobs` 命中已有字幕后）；已登录，只能读自己的，或有授权的（资料库里有“来自共享”的那一项）。
- **输入**：路径里的字幕编号。
- **输出**：`version`（字幕版本说明，3.5）；`video`（`id`、`platform`、`platform_video_id`、`canonical_url`）；`cues`（全部字幕行，3.5）；`source`（原文每行 `start_ms`、`end_ms`、`text`，按时间排序，部分字幕用来显示灰色原文；还没有原文时为空）。
- **影响**：
  - 统计“加载字幕”（F18.1b，用户 2026-10-21 选 A）：每人每天每份字幕只算一次（表 `daily_loads` 每人每天每份一条），当天第一次读这份时，当天这个账户的自己的 / 别人共享的 / 平台公共的加载次数加 1（表 `daily_usage`，按设置 `stats_timezone` 的日期）。记统计出错只写日志，照常回答。
  - 不写安全记录。
- **错误**：`not_found`（不存在、不是自己的也没有授权，不区分）、登录类。
- **规则出处**：F09.1；F11.2；F18.1b；A17。
- **示例**（模拟环境，`tests/test_f11_3.py::test_copy_independent_and_no_owner_info`）：→ 200 `{"cues": [{"cue_id": "c0", "end_ms": 2000, "epoch": 0, "finalized": true, "revision": 1, "sentence_id": null, "source_text": "Hello.", "start_ms": 0, "target_text": "您好。"}, …], "source": [{"end_ms": 2000, "start_ms": 0, "text": "Hello."}, …], "version": {"id": "sub_示例1", "origin": "mine", "status": "partial", "stopped": true, …}, "video": {"canonical_url": "https://www.youtube.com/watch?v=ldp7yanzx6g", "id": "vid_示例2", "platform": "youtube", "platform_video_id": "ldp7yanzx6g"}}`；错误示例（`auth.required`、`not_found`）见 `examples/subtitle-versions.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R4）。

### 3.11 观看位置

#### `POST /watch-progress` 报告看到哪里

- **调用方与权限**：插件浮窗（`overlay/worker.ts`）；已登录。
- **输入**：`video_id`；`position_ms`（不小于 0）；`library_item_id`：正在看的是自己资料库里的哪一项，可不带。
- **输出**：204，没有回答体。
- **影响**：每个账户每个视频只留一条，每次覆盖：位置、资料库那一项（这次没带就清成空）、时间。网站 `GET /me/last-watched`（2.8）显示最近的一条。不写安全记录。
- **重复调用**：结果相同。
- **错误**：`not_found`（视频不存在；带的资料库那一项不存在、不是自己的或不是这个视频的）、`request.invalid`、登录类。
- **规则出处**：F06.6。
- **示例**（模拟环境，`tests/test_account.py::test_last_watched_isolated`）：请求 `{"position_ms": 5, "video_id": "vid_示例1"}` → 204；错误示例（`not_found`、`request.invalid`）见 `examples/watch-progress.json`。
- **变更记录**：2026-11-14 按当时代码补写（PLAN-028-v2 R4）。

### 3.12 对不上的地方与注意事项（R4）

按代码写说明书时发现的，不在本次改代码（PLAN-028-v2 第三节第 4 条）。

| # | 情况 | 影响 | 处置 |
| --- | --- | --- | --- |
| 1 | 任务信息的 `rate_limited`，视频自带字幕的任务按“下一次处理时间在将来”判断（`vco/app/jobs.py` 的 `_rate_limited`），除了服务商限流，出错后等 30 秒再试、等别的任务补完标点（2 秒）时也是 `true` | 插件这时也显示“服务商暂时限制了请求次数，稍后自动继续”，说法不对 | 登记 ISS-206；**已修**（2026-11-14 PLAN-030-v1 T1：两种来源都只看“按服务商要求等到何时”，见 3.4） |
| 2 | `POST /jobs` 不带 `source_path` 也能建任务。处理程序检查完配置后把它转为 `awaiting_capture`，但之后不再领取这种任务（只领取来源是视频自带字幕或录音的），上传字幕、上传声音也都不收 | 任务一直停在“进行中”，这个账户开始不了别的任务，要手动停止。现在的插件总会带来源（没有来源不让开始），只有直接调用接口时会遇到 | 登记 ISS-207；**已修**（2026-11-14 PLAN-030-v1 T2：`source_path` 必带，不带回答 `request.invalid`，见 3.8） |
| 3 | `POST /jobs` 的 `source_policy` 只记进任务，没有任何地方据此判断；插件也不带 | 无 | 只记在这里 |
| 4 | `POST /jobs/{job_id}/source-track` 检查内容不合格时要把任务转为失败，但任务正在“需要配置”时不允许直接转为失败，结果整个请求回答 `job.invalid_transition`（409）、什么都不改（安全记录也没写）；同一文件里“接着做时作者改过字幕”的情况已按“不允许就停止”处理。上传先于处理程序检查配置到达（任务还在 `created` / `probing`）时，则正常判为不合格 | 用现在的插件：插件收到 409 后当场停止任务（`cancelled`），面板显示“没能开始翻译，请稍后再试。”，而不是“这份字幕无法使用”（`apps/extension/src/sw.ts` 上传出错就停任务）。直接调用接口、不停任务时，任务才会停在“需要配置”，配好后再等 120 秒以 `source.track_missing` 失败 | 登记 ISS-208；用户决定只改提示语，**已改**（2026-11-14 PLAN-030-v1 T3：插件认出这种错误时显示已有的“这份字幕无法使用”，后端不变，见 3.9） |
| 5 | 播放位置报告里的 `waiting`（插件正在等字幕）和后端顺带记的“最近一次报告时间”（`pos_at`）只记进任务，后端已不用（ISS-181 S3 起切段在插件，等字幕时插件自己处理）；`main.py` 里说“后台据此把附近的声音立即送去处理”的注释已过时 | 无 | 注释本次已改正 |
| 6 | `domain.id` 不是 `custom` 时带了 `custom_text` 也会算进领域指纹（3.6） | 现在的插件只在 `custom` 时带，无影响 | 只记在这里 |
| 7 | `vco/api/schemas.py` 里 `SelfHostedAsrSpec.max_attempts` 的注释写“5xx 与连不上最多试几次”，实际是“确定没发出去和服务商明说不收费的 5xx” | 无（注释） | `schemas.py` 是多段合用的文件，留到清理它的那一段改 |

## 四、资料库、共享、用量、条款

代码位置：路由 `services/backend/vco/api/main.py`（`/legal`、`/library…` 一段和 `/usage/watch`）；业务在 `services/backend/vco/app/` 的 `library.py`（列表、详情、导出、修改译文、修订原文语言）、`sharing.py`（共享与按组整理）、`deletion.py`（删除）、`stats.py`（看字幕时长）；导出格式 `vco/domain/export.py`；修改译文时拆行 `vco/domain/sentences.py`；覆盖情况与共享门槛 `vco/domain/coverage.py`；用量与参考花费 `vco/app/usage.py`；条款版本 `vco/domain/legal.py`。

### 4.1 一览

| 接口 | 用途 | 调用方 | 权限 |
| --- | --- | --- | --- |
| `GET /legal` | 注册协议与隐私说明的当前版本 | 网站注册页、条款页 | 不用登录 |
| `GET /library` | 资料库列表（一个视频一张卡） | 网站资料库页 | 已登录 |
| `GET /library/{item_id}` | 一份字幕的详情 | 网站详情页、共享对话框 | 已登录 |
| `GET /library/{item_id}/timeline` | 详情里按句的时间线，分页读 | 网站详情页 | 已登录 |
| `GET /library/{item_id}/export` | 导出 SRT / TXT 的文字 | 网站导出对话框 | 已登录 |
| `PUT /library/{item_id}/sentences/{sentence_id}` | 修改或补写一句的译文 | 网站详情页 | 已登录 |
| `DELETE /library/{item_id}/sentences/{sentence_id}/edit` | 恢复一句原来的译文 | 网站详情页 | 已登录 |
| `PUT /library/{item_id}/sharing` | 开启或撤销共享 | 网站共享对话框 | 已登录 |
| `PUT /library/{item_id}/source-language` | 修订原文语言（只影响自己这边的显示） | 网站详情页 | 已登录 |
| `DELETE /library/{item_id}` | 删除详情里当前这一份 | 网站详情页 | 已登录 |
| `DELETE /library/videos/{video_id}` | 删除资料库一张卡（这个视频自己的全部字幕） | 网站资料库页 | 已登录 |
| `POST /usage/watch` | 报告看双语字幕的时长（插件本机累计后的汇总） | 插件 | 已登录 |

- “已登录”和“登录类”错误的写法同 3.1（含 1.3 表里的检查）。
- 资料库接口只有网站调用（`apps/web/src/pages/Library.tsx`、`Detail.tsx`，`apps/web/src/Share.tsx`、`Delete.tsx`、`Export.tsx`），用网站登录，修改类请求带 `x-vco-csrf`；插件不调用（插件弹窗里的“资料库”是打开网站页面）。
- **别人的和不存在的一样**：资料库的一项不是自己的时，和不存在一样回答 `not_found`（404），编号超过 40 个字也一样（A17）。
- 本节的接口都不调用模型、不建任务。

### 4.2 本节用到的设置与固定数字

| 设置 / 数字 | 值 | 用在哪里 |
| --- | --- | --- |
| `stats_timezone`（设置） | `Asia/Shanghai` | 看字幕时长按这里的日期分天 |
| `watch_report_max_s`（设置） | 3600 | 一份看字幕时长汇总最多记多少秒 |
| `watch_report_max_items`（设置） | 50 | 一份汇总最多几项（与插件 `WATCH_ITEMS_MAX` 相同） |
| `watch_report_retention_days`（设置） | 7 | 汇总编号保留几天（防重复计算；与插件 `WATCH_KEEP_MS` 相同），处理程序每轮维护时删除更早的 |
| 列表每页（`GET /library` 的 `limit`） | 默认 6，1–50 | 资料库列表 |
| 时间线每页（`TIMELINE_PAGE` / `TIMELINE_MAX`） | 默认 150，最多 500 | `GET /library/{item_id}/timeline` |
| 定位搜索命中时多给的行数（`AFTER_HIT`） | 20 | 同上 |
| 一句译文最多几个字（`EDIT_MAX`） | 500（按字符数，去掉首尾空白后） | 修改译文 |
| 部分字幕可共享的门槛（`SHARE_MIN_MS`、`SHARE_MIN_RATIO`，`vco/domain/coverage.py`） | 已处理至少 120000 毫秒，或至少视频时长的 50% | 共享 |
| 覆盖条并入的小缝 / 时间线里显示“还没有字幕”（`GAP_MIN_MS`） | 短于 5000 毫秒的缝并入；不短于 5000 毫秒的才算缺口 | 覆盖情况、时间线、导出 |
| 时间线里单独显示“没人说话”（`SILENT_MIN_MS`） | 至少 30000 毫秒 | 时间线 |
| 导出文件名里标题最多几个字（`TITLE_MAX`） | 48 | 导出 |

### 4.3 资料库怎么分组：同条件只显示一份、按组共享

- **一张卡 = 一个视频**：资料库里同一个视频的各份字幕（不同目标语言、领域等）合在一张卡里（F10.6）。
- **同条件**（`library.py` 的 `same_key`）：同一视频、原文语言（修订过的按修订后的；否则按这份字幕记下的原文语言，是 `und` 时按语音识别认出的；都没有算 `und`）、目标语言、领域编号、自定义领域的描述都相同。
- **同条件的几份只显示一份**（`ranked_groups`）：完整的在前 → 已处理时间多的在前 → 保存时间新的在前（时间相同按编号从大到小），第一份显示，其余“藏着”：不删除，但资料库列表、各分类数量、筛选、搜索、详情的语言页签都不出现。自己生成的和别人共享给我的一起排。
- **按组共享**（F11.1-v2，`sharing.py` 的 `regroup`）：对外共享的只能是一组里显示的那份。显示哪一份会随生成进度、新生成、改译文、修订原文语言而变，所以在用到共享状态之前先整理一次：
  1. 共享记号只在显示的那份上：不动。
  2. 记号在藏着的那份上、显示的那份能共享（是自己生成的、不是来自共享、共享门槛 4.4 `share_block` 为空）：记号挪到显示的那份（开启时间取原来最早的），这份的“内容更新时间”改为现在；拿到旧那份的人改为拿新的那份（他已经拿到过新的那份时，旧的授权和他资料库里那一项删除）。安全记录 `sharing.switch`（记在所有者的账户下，对象是显示的那一项）。
  3. 显示的那份不能共享（包括显示的是别人共享给我的那份）：整组停止共享，已发出的授权不动（拿到的人照常有）。安全记录 `sharing.stop`（记在所有者的账户下，对象是显示的那一项）。之后不会自己恢复。
  - 先锁几份字幕（按编号）、再锁拿到的人的资料库那一项、再锁授权；锁住后再核对，等锁期间已被删除、转为平台公共字幕的不动。
- **什么时候整理**：`GET /library`、`GET /library/{item_id}`、`timeline`、`export` 之前（先整理共享给我的那些字幕的所有者，再整理自己）；`PUT /library/{item_id}/sharing` 之前（只整理自己）；插件找共享字幕、加载共享字幕（3.10）和复制别人共享的字幕接着做（3.8 `POST /jobs` 带 `continue_shared_version_id`）时，只整理那个所有者在这个视频上的组。所以**这几个读取接口也可能写数据**（挪共享记号、改授权、写上面两种安全记录；别人打开自己的资料库，也可能在所有者的账户下记一条）。

### 4.4 共用的回答：资料库一项、覆盖情况、时间线一行

**资料库一项**（`library.py` 的 `_view`，回答格式 `LibraryEntry`）：`GET /library` 每张卡的 `versions` 每项、`GET /library/{item_id}`（另加几项，见下）、`sharing` 的 `entry`、`source-language` 都用它。

| 字段 | 含义 |
| --- | --- |
| `id` | 资料库这一项（`lib_` 开头） |
| `subtitle_version_id` | 它指向的那份字幕（`sub_` 开头） |
| `video` | `id`、`platform`、`platform_video_id`、`canonical_url` |
| `title`、`author`、`cover_url` | 插件开始、复制或加载时带来的视频信息，存在这一项上 |
| `duration_ms` | 视频时长（视频记录里没有时用这一项记下的）；不知道为 `null` |
| `source_language` | 这份字幕记下的原文语言：开始时选定的；选了自动识别时，视频自带字幕在上传字幕后改为字幕的语言，录音字幕是 `und`（认出的语言见下一项） |
| `detected_source_language` | `source_language` 为 `und` 时语音识别认出的语言；认不出或不是 `und` 时为 `null`（网站显示 auto，用户 2026-10-14 要求） |
| `source_language_override` | 用户修订的原文语言（`PUT …/source-language`）；没修订为 `null` |
| `target_language`、`domain` | 目标语言；领域 `{id, custom_text}` |
| `source_kind` | 同 3.5 |
| `created_at` | 这一项的保存时间 |
| `origin` | `mine` 自己生成的 / `shared` 来自别人的共享 |
| `sharing_enabled`、`shared_at` | 这一份正在共享、开启共享的时间（只对自己生成的；来自共享的一项总是 `false`、`null`） |
| `shared_updated_at` | 最近更新：自己共享着的，开启后内容变过时是最后变化的时间（否则 `null`）；来自共享的，是这份内容最后变化的时间（同 3.5 `updated_at` 的取法）；其余 `null` |
| `share_min_ms`、`share_min_percent` | 共享门槛 120000、50（网站说明文字用，数字只在 `coverage.py` 定义） |
| `share_block` | 能不能共享，为 `null` 即可以。`not_owner` 来自共享或不是自己的；`simulated` 模拟生成的（任何环境都不能共享）；`no_content` 一句译文都没有；`below_threshold` 部分字幕不到门槛（已处理时间不到 120000 毫秒，并且不到视频时长的 50%；时长不知道时只看前者）。完整的随时可以。和 `PUT …/sharing` 是同一个判断 |
| `first_cue` | 卡片上显示的第一句：第一句有译文的整句（`start_ms`、`source_text`、`target_text`；改过的用改后的整句）；一句译文都没有时是第一行原文（`target_text` 为空）；都没有为 `null` |
| `exportable` | 导出按钮可用：`first_cue` 有译文；或有原文并且这份字幕最近一次任务不在进行 |
| `hit` | 只在搜索时有：这一份里第一句含搜索词的（不分大小写，在整句的原文、译文和自己改的整句里找；整句里找不到再按单行找）。按整句找到时 `cue_id` 是那一句的编号（第一行的编号）；退回按单行找时是那一行的编号和那一行的文字（时间线的 `cue_id` 参数两种都认）。没有为 `null` |
| `coverage` | 覆盖情况，见下 |
| `job` | 自己这份字幕最近一次任务还在进行（3.3 前六种）时：`id`、`status`（`blocked` 需要配置 / 其余都是 `running`）、`error_code`、`error_purpose`、`source_path`；否则或来自共享的为 `null`（F10.7） |
| `continue_at_ms` | 能“在原站接着生成”时，回原站跳到哪里（毫秒）：第一段缺口的开头；时长不知道的录音字幕跳到已有部分的末尾；只缺翻译没成功的句子时跳到第一句没成功的；其余为 0。不能接着做时为 `null`：不是自己的、不是部分字幕、真实环境下是模拟生成的（同 3.8 接着做的判断），或有进行中的任务，或最近一次任务因作者改了字幕而结束（`source.changed`） |

**覆盖情况**（`_cov_view`，回答格式 `LibraryCoverage`；算法在 `coverage.py`）：

| 字段 | 含义 |
| --- | --- |
| `complete` | 这份字幕的状态是完整（只看字幕状态） |
| `processed_ms` | 已处理多长：录音字幕是已处理的识别段的时间（识别过的、确认没人说话的、本来就有字幕而跳过的）；视频自带字幕是原文覆盖的范围（知道视频时长时为整片，否则第一行开始到最后一行结束）按“有译文的行数 ÷ 原文行数”折算（PLAN-015-v1-C3 Q1） |
| `total_ms` | 视频时长；不知道为 `null` |
| `percent` | `processed_ms` 占时长的百分比，不完整时最多 99；完整为 100；时长不知道为 `null` |
| `untranslated_cues`、`total_cues` | 原文行里没有译文的行数、原文行数。视频自带字幕数上传的字幕行，录音字幕数语音识别出的行；还没有原文时都是 0；完整的字幕 `untranslated_cues` 为 0 |
| `blocks` | 覆盖条的深色段 `[开始, 结束]`（毫秒）：短于 5000 毫秒的缝（含开头、结尾）并入 |
| `gaps` | 还没有字幕的时间段（不短于 5000 毫秒）；时长不知道时只算已有段之间的 |
| `label` | 卡片文字用哪一种：`complete` 完整；没有缺口、时长已知、有没译文的行时，任务在进行为 `translating`（正在翻译 m / n 句），最近一次任务是停止的为 `stopped`（还没翻译，中途停止过），否则 `untranslated`（翻译没成功）；时长不知道为 `processed_only`（已有多长）；其余 `percent` |

**时间线一行**（`_line_view`，回答格式 `TimelineLine`）：`timeline` 的 `lines` 每项、修改译文的 `line`。按开始时间排，同时间的按“还没有字幕 → 没人说话 → 句子”。

| 字段 | 含义 |
| --- | --- |
| `kind` | `cue` 有译文的句子；`failed` 翻译没成功的句子（只有原文；任务还在进行时不列出，因为只是还没翻译到）；`silent` 没人说话（至少 30000 毫秒，只有录音字幕有）；`gap` 还没有字幕（至少 5000 毫秒） |
| `start_ms`、`end_ms` | 开始、结束（毫秒） |
| `cue_id` | 句子的编号，就是这一句第一行的编号（修改译文用它当 `sentence_id`）；`silent`、`gap` 为 `null` |
| `source_text`、`target_text` | 整句的原文、译文（几行拼起来：两边都是中日文字或有一边是中日文标点时直接相连，否则加一个空格）；改过的译文是用户写的整句；`failed` 的译文为空 |
| `cue_ids` | 这一句包含的原始字幕行（搜索定位用） |
| `edited` | 用户改过或补写过 |
| `machine_text` | 改过的句子：模型原来的整句（“恢复原译文”确认框用）；补写的、没改过的为 `null` |

- **怎么分句**（`library.py` 的 `version_sentences`，只在这里组成）：有译文的行按保存时记下的“属于哪一句”（与浮窗相同；译文为空但意思已并入同一句的行也算在那一句里，ISS-070）；没有译文的行按翻译时同一个分句规则分，只在相邻的没译文的行之间分。
- 资料库第一句、搜索命中、详情、导出 TXT 都按句；导出双语 SRT 按原始行。

### 4.5 资料库列表与详情

#### `GET /library` 资料库列表

- **调用方与权限**：网站资料库页（滚动到底再读下一页）；已登录。
- **输入**（查询参数）：
  - `tab`：`all`（默认）全部 / `partial` 不完整（生成中或部分）/ `shared_by_me` 我共享的（自己生成、正在共享）/ `shared_with_me` 共享给我的。
  - `q`：搜索词（去掉首尾空白，最多 100 个字）：标题、作者、字幕正文（原文、已定稿的译文、自己改的整句）包含它就算，不分大小写；`%`、`_`、`\` 按普通字符。
  - `platform`（`youtube` / `x`）、`target_language`（最多 35 个字；是语言代码时先统一写法再比，`EN` 能筛出 `en`；不是语言代码的照原样比，查不到，不报错）、`completeness`（`complete` / `partial`）：筛选。
  - `cursor`：上一页回答的 `next_cursor`；`limit`：每页几张卡，默认 6，1–50。
- **输出**：
  - `items`：卡片，按卡片里最新一份的保存时间从新到旧（相同时按视频编号从大到小）。每张卡 `video_id`、`video`、`title`、`author`、`cover_url`、`duration_ms`、`created_at`（都取最新一份的），`versions`：这个视频显示出来的**全部**各份（资料库一项，4.4），不只是符合筛选、搜索的那几份；排序：完整的在前 → 已处理多的在前 → 保存时间新的在前，带了 `target_language` 时那种语言排最前（F10.6 Q1）。
  - `total`：符合当前分类、筛选、搜索的视频数（翻页前）。
  - `counts`：各分类的视频数 `all`、`partial`、`shared_by_me`、`shared_with_me`（不受筛选和搜索影响）。
  - `target_languages`：资料库里出现过的全部目标语言（筛选下拉用）。
  - `next_cursor`：还有下一页时是游标（`视频编号:最新保存时间的微秒数`），否则 `null`。
- **处理顺序**：先整理共享（4.3）→ 去掉藏着的几份 → 显示出来的几份里有一份符合分类、筛选、搜索，这个视频就列出 → 按视频翻页。游标是“视频 + 时间”，翻页期间某个视频又保存了一份，也不会让前面的视频再出现一次。
- **影响**：只读，但整理共享可能写数据（4.3）。除整理共享时可能写的 `sharing.switch` / `sharing.stop`（记在那份字幕所有者的账户下，4.3）外，不写安全记录。
- **错误**：`request.invalid`（游标格式不对或指向的视频在自己资料库里没有，`details.field` 为 `cursor`；参数超长、取值不对，`details.fields`）、登录类。手工改的游标有两种例外，回答 `internal`，见 4.12 第 5 条。
- **规则出处**：F10.1（PLAN-005-v2-F10.1）、F10.6（按视频合并、同条件只显示一份）、F11.1-v2；原型 v8。
- **示例**（模拟环境，`tests/test_library.py::test_zero_cues_has_no_first_cue`）：→ 200 `{"counts": {"all": 1, "partial": 1, "shared_by_me": 0, "shared_with_me": 0}, "items": [{"video_id": "vid_示例1", "title": "Lecture", "duration_ms": 125000, "versions": [{"id": "lib_示例2", "origin": "mine", "first_cue": null, "exportable": false, "share_block": "no_content", "coverage": {"blocks": [[0, 8000]], "complete": false, "gaps": [[8000, 125000]], "label": "percent", "percent": 6, "processed_ms": 8000, "total_cues": 0, "total_ms": 125000, "untranslated_cues": 0}, "continue_at_ms": 8000, …}], …}], "next_cursor": null, …}`；错误示例（`auth.required`、`auth.session_expired`、`auth.password_change_required`、`request.invalid`）见 `examples/library.json`。
- **变更记录**：2026-11-15 按当时代码补写（PLAN-028-v2 R5）。2026-12-12 `target_language` 筛选先统一写法再比（以前原样比，`EN` 筛不出 `en`）（PLAN-037-v1，ISS-237）。

#### `GET /library/{item_id}` 一份字幕的详情

- **调用方与权限**：网站详情页（和 `timeline` 一起读）、共享对话框（开关后刷新）；已登录，只能看自己资料库里的一项（含来自共享的）。
- **输入**：路径里资料库一项的编号。
- **输出**：资料库一项（4.4），另加：
  - `siblings`：同一视频显示出来的各份（顺序同列表），详情的语言页签用。
  - `total_lines`：时间线总行数（句子、翻译没成功、没人说话、还没有字幕）；`cue_lines`：其中有译文的句子数。
  - `usage`：这一份用了多少与参考花费（F10.9，`vco/app/usage.py`）。`state`：`shared` 来自共享（不显示所有者的用量）/ `none` 没有记录（模拟生成的也是这个）/ `empty` 还没有句子和已处理时间 / `detail` 有明细。`runs` 生成了几次（含接着生成）；`rows` 只算已确认收费的调用，按用途、模型、服务地址合在一起（`tokens_in`、`tokens_out`、`audio_ms`、`self_hosted` 自建不计费、`priced` 有没有参考价格、`usd`、`price` 最近一次调用用的价格）；`usd_total` 有价格的部分合计（都没有价格时 `null`）；`has_unpriced`；`maybe` 可能收费的调用（请求已发出、没拿到完整回答）单独给次数和能算出的约数，不计入合计；确认没收费的不给。价格、汇率和各界面语言的货币（`prices_updated`、`rates_date`、`rates`、`currencies`）来自后台的价格表（F18.5）。三类费用的定义见 [api-admin-ops.md](api-admin-ops.md) 7.5。
- **影响**：只读，但先整理共享（4.3）。除整理共享时可能写的 `sharing.switch` / `sharing.stop`（记在所有者的账户下）外，不写安全记录。
- **错误**：`not_found`（不存在、不是自己的，不区分）、登录类。
- **规则出处**：F10.2（PLAN-005-v2-F10.2）、F10.6、F10.7、F10.9；A17。
- **示例**（模拟环境，`tests/test_f10_9.py::test_detail_usage_two_runs_two_models`）：→ 200，字段同资料库一项，另有 `"siblings": [ … 1 项 ]`、`"total_lines": 2`、`"cue_lines": 1`、`"usage": {"state": "detail", "runs": 2, "rows": [{"purpose": "translate", "model": "gpt-5.4-mini", "tokens_in": 1500000, "tokens_out": 100000, "priced": true, "usd": 1.575, "price": {"usd_in": 0.75, "usd_out": 4.5, …}, …}, {"model": "qwen3-local", "priced": false, "usd": null, …}, …（共 3 项，只列 2 项）], "has_unpriced": true, "maybe": {"calls": 1, "usd": 0.003, "no_price": 0, "no_usage": 0, "prices": [{"purpose": "asr", "model": "whisper-1", …}]}, "rates": {"CNY": 6.6927, "JPY": 158.45, "USD": 1}, "currencies": {"zh": {"code": "CNY", "decimals": 2}, …}, …}`；错误示例（`auth.required`、`not_found`）见 `examples/library.json`。
- **变更记录**：2026-11-15 按当时代码补写（PLAN-028-v2 R5）。

#### `GET /library/{item_id}/timeline` 按句的时间线

- **调用方与权限**：网站详情页（打开时、往下滚动、跳到下一段缺的、搜索结果点进来时）；已登录，只能看自己资料库里的一项。
- **输入**（查询参数）：`offset`（从第几行起，默认 0）；`limit`（几行，默认 150，1–500）；`cue_id`（最多 40 个字）：要定位的句子或其中一行的编号（资料库搜索命中的 `hit.cue_id`）。
- **输出**：`lines`（时间线一行，4.4）、`offset`、`total`（整条时间线的行数）；`cue_index`：带了 `cue_id` 时那一句在整条时间线里的位置，找不到为 `null`。带了 `cue_id` 并且找到时，这一页一直给到那一句之后 20 行，可能超过 `limit`（也可能超过 500）。
- **影响**：只读，但先整理共享（4.3）。除整理共享时可能写的 `sharing.switch` / `sharing.stop`（记在所有者的账户下）外，不写安全记录。
- **错误**：`not_found`、`request.invalid`（参数越界，`details.fields`）、登录类。
- **规则出处**：F10.2、F10.8（按句显示）。
- **示例**（模拟环境，`tests/test_f10_7.py::test_blocked_job_shown_as_blocked_with_reason`）：→ 200 `{"cue_index": null, "lines": [{"cue_id": "c0", "cue_ids": ["c0"], "edited": false, "end_ms": 2000, "kind": "cue", "machine_text": null, "source_text": "a", "start_ms": 0, "target_text": "甲"}], "offset": 0, "total": 1}`；错误示例（`auth.required`、`not_found`、`request.invalid`）见 `examples/library.json`。
- **变更记录**：2026-11-15 按当时代码补写（PLAN-028-v2 R5）。

#### `PUT /library/{item_id}/source-language` 修订原文语言

- **调用方与权限**：网站详情页（ISS-065）；已登录，自己资料库里的一项（来自共享的也可以，只改自己这一项）。
- **输入**：`language`：语言标签（最多 35 个字，不能是 `und` / `mul` 系，含 `und-Latn` 这类带后缀的，3.6），大小写会统一（语言小写、文字首字母大写、地区大写，如 `JA` → `ja`、`zh-hans` → `zh-Hans`）；`null` 表示改回。和原来显示的语言（这份字幕记下的原文语言；`und` 时是语音识别认出的）相同也算改回。
- **输出**：资料库一项（4.4）。
- **影响**：只改资料库这一项的 `source_language_override`，字幕本身不变。会影响：显示的原文语言、导出 TXT 文件头的语言、“同条件”的判断（4.3，可能改变同条件里显示哪一份，下次整理共享时生效）。不写安全记录，不发推送事件。
- **重复调用**：结果相同。
- **错误**：`not_found`、`request.invalid`（不是语言标签、是 `und` / `mul` 系，`details.fields` 为 `["language"]`）、登录类。
- **规则出处**：F10.2；ISS-065。
- **示例**（模拟环境，`tests/test_library_detail.py::test_revise_source_language`）：请求 `{"language": "JA"}` → 200 `{"id": "lib_示例1", "source_language": "en", "source_language_override": "ja", "detected_source_language": null, "target_language": "zh-Hans", …}`；错误示例（`not_found`、`request.invalid`）见 `examples/library.json`。
- **变更记录**：2026-11-15 按当时代码补写（PLAN-028-v2 R5）。2026-12-12 `und-Latn` 这类带后缀的、末尾带换行的也回答 `request.invalid`；统一大小写改用共用规则（结果不变）（PLAN-037-v1，ISS-237）。

### 4.6 导出

#### `GET /library/{item_id}/export` 导出 SRT / TXT

- **调用方与权限**：网站导出对话框（预览开头几行；下载时把 `content` 原样存成文件，网站加 UTF-8 标记）；已登录，自己资料库里的一项。
- **输入**（查询参数）：`format`：`srt`（默认）/ `txt`；`lang`：`zh`（默认）/ `en` / `ja`，TXT 里说明文字用哪种语言（SRT 不受影响）。
- **输出**：`format`；`file_name`；`content`（文件全文，不含 UTF-8 标记）；`complete`；`coverage`（取文件这一刻的覆盖情况，4.4：对话框的部分字幕提示以它为准）。
- **内容**（`vco/domain/export.py`；和详情是同一条时间线、同一个覆盖情况）：
  - **双语 SRT**：按原始字幕行（一句拆回各行；改过的用拆回各行后的译文）。有译文的行两行文字（原文、译文），翻译没成功的、并入同一句而本行没有译文的只有原文；没人说话、还没有字幕不写。编号从 1 起，时间 `时:分:秒,毫秒`。开始不小于 0、结束晚于开始、开始不在视频时长之外才写（免得播放器拒绝整份文件）；结束超过时长时截到时长。句内的空行去掉。
  - **TXT**：文件头五行：标题、链接（视频地址，去掉 `#` 后面的部分）、语言（`原文语言 → 目标语言`；原文语言按修订 > 这份字幕记下的（不是 `und` 时）> 语音识别认出的 > `auto`）、领域（自定义的写描述）、状态（完整；或“部分完成”加缺的时间段、没译文的句数等，和资料库卡片同一种说法）。空一行后每句一段：`[开始 --> 结束]`（`时:分:秒.毫秒`）、“原文：”“译文：”；翻译没成功的译文写“（翻译没成功）”，最近一次任务是停止的写“（还没翻译）”；还没有字幕的地方写“这部分还没有字幕”；没人说话不写。按句（改过的用整句）。TXT 是阅读用，不像 SRT 那样跳过时间不合格的句子，只把结束截到视频时长。
  - **文件名**：`标题.视频编号.目标语言[.partial].格式`。标题里文字（含中日文）、数字、下划线以外的字符换成 `-`（连着的算一个，去掉首尾的 `-`、`_`），最多 48 个字，空了用 `subtitles`，是 Windows 保留名（`con`、`nul` 等）时前面加 `_`；视频编号只把不合法字符换成 `-`（不去首尾的 `-`、`_`，最多 64 个字）；目标语言和标题同样处理，最多 35 个字；不完整时加 `.partial`。
- **影响**：只读，但先整理共享（4.3）。除整理共享时可能写的 `sharing.switch` / `sharing.stop`（记在所有者的账户下）外，不写安全记录；不记统计。
- **错误**：`library.nothing_to_export`（409，一句有文字的句子都没有；任务还在进行时没译文的句子不算）、`not_found`、`request.invalid`（`format`、`lang` 取值不对）、登录类。
- **规则出处**：F10.3（PLAN-005-v2-F10.3，Q2 文件名）、F10.8 Q2（SRT 按原始行）；产品基线 5.3；PLAN-015-v1-C3 Q5（停止过的写法）。
- **示例**（模拟环境，`tests/test_export.py::test_export_carries_coverage_and_entry_exportable`）：查询 `?format=srt&lang=zh` → 200 `{"complete": false, "content": "1\n00:00:00,000 --> 00:00:02,000\na\n甲\n", "coverage": {"blocks": [[0, 60000]], "complete": false, "gaps": [[60000, 500000]], "label": "percent", "percent": 12, "processed_ms": 60000, "total_cues": 1, "total_ms": 500000, "untranslated_cues": 0}, "file_name": "Lecture.2mw7rfnfum7.zh-Hans.partial.srt", "format": "srt"}`；错误示例（`auth.required`、`library.nothing_to_export`、`not_found`、`request.invalid`）见 `examples/library.json`。
- **变更记录**：2026-11-15 按当时代码补写（PLAN-028-v2 R5）。

### 4.7 修改译文

两个接口共用的规则（`library.py`，F10.8，PLAN-005-v4-F10.8-v2）：

- **只能改自己生成的字幕**：来自共享的一项、别人的、不存在的都是 `not_found`。改的是字幕本身，所以拿到这份共享的人也看到改后的译文。
- 先锁住这份字幕（与处理程序写入排队），再做下面的事。
- `sentence_id` 是时间线里那一句的 `cue_id`；这一句现在不在时间线里（任务还在进行时，翻译没成功的句子不列出）时 `not_found`（`details.field` 为 `sentence_id`）。
- 原文和时间不改，只改译文。第一次改一句时，原样记下用户写的整句和模型原来各行的译文（表 `sentence_edits`），整句再按各行时长拆回各行写进当前译文（表 `translated_cues`，每行的修订号加 1；没有这一行时新建，就是“补写”）。拆行（`vco/domain/sentences.py` 的 `split_edited`）在按时长比例的位置附近找断点：标点（含破折号）→ 空格 → 中日文虚词之后或程度词之前；小数点、版本号不断开；找不到可靠的断点就整句放在第一行，其余行为空。
- **完整度**：每次调用（包括什么都没改时）都在最后重算一次。任务不在进行、字幕是完整或部分时：原文行都有译文、时间上没有缺口（录音字幕还要时长已知），部分字幕变完整，例如补写完最后一句没成功的句子；有原文行没有译文，完整的变回部分，例如恢复了补写的句子。其他状态不动。
- 插件下次读这份字幕（3.8 `snapshot`、3.10 `cues`）时看到改后的译文。不发推送事件，不写安全记录。
- **输出**（两个接口相同，回答格式 `SentenceEditOut`）：`line`：这一句现在的样子（时间线一行，4.4；找不到为 `null`）；`coverage`：这份字幕的覆盖情况（补写后可能变）；`continue_at_ms`（4.4）。

#### `PUT /library/{item_id}/sentences/{sentence_id}` 修改或补写一句

- **调用方与权限**：网站详情页“修改译文”；已登录（见上）。
- **输入**：`target_text`：整句译文，去掉首尾空白后不能为空、最多 500 个字（请求里最多 4000 个字）。
- **处理顺序**：
  1. 和现在的整句相同 → 什么都不改，直接回答（不推后“最近更新”）。
  2. 和模型原来的整句相同 → 按恢复处理（改过的写回原来的，并把“内容更新时间”改为现在）。
  3. 否则 → 拆行写进各行，新建或更新改译文记录。
- **影响**：见上面共用的规则。两处同时改同一句，以后保存的为准。
- **重复调用**：同样内容再提交一次，结果不变。
- **错误**：`not_found`（这一项、这一句）、`request.invalid`（空的、超过 500 个字）、登录类。
- **规则出处**：F10.8（PLAN-005-v4-F10.8-v2 4.0–4.2，Q4 完整度）；PROTO-001-v13 评审第 1、3 条（拆行）；ISS-072（小数点不断开）。
- **示例**（模拟环境，`tests/test_f10_8.py::test_fill_audio_with_gap_stays_partial`）：路径 `…/lib_示例1/sentences/f0`，请求 `{"target_text": "补写。"}` → 200 `{"continue_at_ms": 100000, "coverage": {"blocks": [[0, 100000]], "complete": false, "gaps": [[100000, 600000]], "label": "percent", "percent": 17, "processed_ms": 100000, "total_cues": 10, "total_ms": 600000, "untranslated_cues": 0}, "line": {"cue_id": "f0", "cue_ids": ["f0", "f1"], "edited": true, "end_ms": 83000, "kind": "cue", "machine_text": null, "source_text": "So let's start with the big picture — where are we in the AI cycle right now?", "start_ms": 77000, "target_text": "补写。"}}`（录音字幕还有缺口，补写后仍是部分）；错误示例（`auth.required`、`not_found`、`request.invalid`）见 `examples/library.json`。
- **变更记录**：2026-11-15 按当时代码补写（PLAN-028-v2 R5）。

#### `DELETE /library/{item_id}/sentences/{sentence_id}/edit` 恢复原来的译文

- **调用方与权限**：网站详情页“恢复原译文”（确认框里显示 `machine_text`）；已登录（见上）。
- **输入**：路径里的这一项和这一句。
- **影响**：改过的：各行写回模型原来的译文；补写的行删掉（又是“翻译没成功”）；删掉改译文记录；这份字幕的“内容更新时间”改为现在。没改过：译文不改，原样回答（完整度照样重算）。其余见上面共用的规则。
- **重复调用**：第二次时已没有改译文记录，原样回答。
- **错误**：`not_found`（这一项、这一句）、登录类。
- **规则出处**：F10.8。
- **示例**（模拟环境，`tests/test_f11_1.py::test_recipient_sees_edited_translation`）：路径 `…/lib_示例1/sentences/c0/edit` → 200 `{"continue_at_ms": null, "coverage": {"blocks": [[0, 600000]], "complete": true, "gaps": [], "label": "complete", "percent": 100, "processed_ms": 600000, "total_cues": 2, "total_ms": 600000, "untranslated_cues": 0}, "line": {"cue_id": "c0", "cue_ids": ["c0"], "edited": false, "end_ms": 2000, "kind": "cue", "machine_text": null, "source_text": "Hello.", "start_ms": 0, "target_text": "你好。"}}`；错误示例（`not_found`）见 `examples/library.json`。
- **变更记录**：2026-11-15 按当时代码补写（PLAN-028-v2 R5）。

### 4.8 共享

#### `PUT /library/{item_id}/sharing` 开启或撤销共享

- **调用方与权限**：网站共享对话框；已登录，只能开关自己生成的、显示出来的那一份。
- **输入**：`enabled`：`true` 开启 / `false` 撤销。
- **输出**：`entry`（这一项的最新状态，资料库一项，4.4）、`counts`（各分类数量，同 `GET /library`）。
- **处理顺序**：
  1. 先整理自己的组（4.3）。
  2. 这一项不是自己的 → `not_found`；来自共享，或字幕不是自己生成的 → `library.not_shareable`（`details.reason` 为 `not_owner`：不能再共享，也不能替所有者撤销）；同条件里藏着的那份 → `not_found`。
  3. 锁住这份字幕再核对：等锁期间被删除（转为平台公共字幕、这一项已删）→ `not_found`。
  4. 开启并且原来没开：锁住后再算门槛（4.4 `share_block`），不能共享 → `library.not_shareable`（`details.reason` 是原因）；可以 → 开启，开启时间为现在。撤销并且原来开着 → 关掉，开启时间清空。已经是要的状态 → 不改。
- **影响**：改这份字幕的共享记号和开启时间；安全记录 `sharing.on` / `sharing.off`（对象是资料库这一项；没改时不记）；整理共享时可能另有 `sharing.switch` / `sharing.stop`。撤销只是之后没人能再拿到，**已经拿到的人照常有**（共享的确认和发授权在同一把锁里，撤销一提交就不会再有新的人拿到，A07）。不删任何内容。遇到数据库互等（和删除、加载共享同时进行）自动重做一次。
- **重复调用**：结果相同，不重复记安全记录。
- **错误**：`library.not_shareable`（409）、`not_found`、`request.invalid`（没带 `enabled`）、登录类。
- **规则出处**：F11.1（PLAN-005-v4-F11.1）、F11.1-v2（按组共享）；A07；A17；M4.8 F8（互等重做）。
- **示例**（模拟环境，`tests/test_f11_1.py::test_partial_short_video_half`）：请求 `{"enabled": true}` → 200 `{"counts": {"all": 1, "partial": 1, "shared_by_me": 1, "shared_with_me": 0}, "entry": {"id": "lib_示例1", "sharing_enabled": true, "shared_at": "2026-11-14T16:54:02.957132+00:00", "share_block": null, "coverage": {"processed_ms": 31000, "total_ms": 60000, "percent": 52, …}, …}}`（60 秒的视频已有 31 秒，过了 50% 的门槛）；错误示例（`auth.required`、`library.not_shareable`、`not_found`、`request.invalid`）见 `examples/library.json`。
- **变更记录**：2026-11-15 按当时代码补写（PLAN-028-v2 R5）。

### 4.9 删除

两个接口共用的规则（`vco/app/deletion.py`，F10.5，PLAN-005-v4-F10.5-v2）：

- **来自共享的一项**：只删自己这一项和自己拿到的授权，不动所有者的字幕。
- **自己生成的字幕**（详情里删除时，自己生成的、同条件的其他几份一起处理，不会删了一份又“冒出”另一份）：
  1. 先停这份字幕进行中的任务（转为 `cancelled`，发 `job.state`、`job.cancelled`；推送中的插件收到补发的这两条，见 [events.md](events.md) 第一节）；临时声音在这次处理提交成功后删（删不掉的留给兜底清理）。
  2. 已处理的识别段（哪些时间识别过、哪些没人说话）改为属于这份字幕，不再属于任务（转为公共后覆盖情况不变，别人接着做时不重复识别；用户 2026-10-16 选“转公共时保留记录”）。
  3. 删掉这份字幕的全部任务（任务下的分段、工作、推送事件随之删除；用量记录保留在账户上，只是不再指向任务）。
  4. **有至少一句译文、不是模拟生成的 → 匿名转为平台公共字幕**：所有者改为平台系统账户（`usr_platform`，不能登录、不出现在任何界面），默认共享（原来开着的保留开启时间），生成中的改为部分，记下转入时间（F18.3 Q2）；只留字幕内容（原文、译文含改过的、时间、语言、领域；这份字幕的术语表和第 2 步的识别段也随字幕留下）：去掉改译文记录、自己资料库里的这一项，生成记录里与你的配置有关的几项（模型名、识别失败原因、复制来源）；原文轨道也归平台（原文轨道属于账户，不归平台的话删账户时公共字幕的原文就没了；你别的字幕也用到这份原文时复制一份归平台），轨道来源记录里指向已删任务的编号去掉。别人拿到的授权照常有效（所有者改为平台）。安全记录 `version.to_public`（对象是这份字幕，不记是谁的）。
  5. **其余 → 真的删除**：字幕和它的字幕行、改译文记录、术语表、识别段、资料库各项、授权随之删除；它用的原文轨道没有别的字幕在用时一起删掉（原文行随之删除；同一账户内容一样的字幕可以共用一份原文，见 3.9），还有别的在用就留下（ISS-210，`deletion.py` 的 `drop_unused_tracks`，管理后台删除也用它）。一次删几份时先把这几份字幕逐份处理完，最后再按原文轨道编号逐个处理原文：锁住、再查一次还有没有字幕在用（几处同时删除共用一份原文的字幕时，最后一个删掉它）。
- 整个处理在一次数据库操作里：要么全部完成，要么什么都不变。几项按编号顺序一次锁住。锁的顺序：先任务；任务还没结束时，第 1 步停任务的同时就锁了这份字幕（`transition` 转为 `cancelled` 时锁字幕），之后才锁工作项、识别段；任务都已结束时是任务、工作项、识别段、字幕；最后是原文轨道（第 5 步的原文放在所有字幕之后）。字幕之间按编号锁，与整理共享锁字幕的顺序相同。和处理程序、维护清理同时进行时（ISS-233，PLAN-035-v1 在本机后端测试库、用模拟模型实测，`tests/test_iss233.py` 用停点让两边恰好碰上）：处理程序保存识别、翻译结果时第一步先锁任务（`worker/engine.py` 的 `item_save`），与删除同序，不会互等（保存识别结果、保存翻译结果各 9 次，反过来先删除后保存 9 次，都没有互等）；处理程序准备识别、要把一段记为缺口时（`item_prepare` → `_prepare_asr` → `_gap`），它已锁住工作项和识别段，提交时写缺口记录要在任务行上加共享锁，删除这时已锁住任务、在等工作项，两边互等（72 次都互等）；维护清理（`worker/main.py` 的 `maintenance`，主要部分在一个事务里）与一次删几份同时进行时也会互等（实测的是用户删除一个视频的两份，6 次都互等）。互等时数据库约 1 秒后撤回先开始等的那一边（实测两种跑法各 72 / 72、6 / 6），数据都不乱。另外，第 4 步原文归平台时在逐份处理中就锁原文，几份一起删、处理程序正给后面一份安排下一批时可能互等（ISS-212，4.12 第 8 条）。这两个接口遇到数据库互等（和加载共享、整理共享、处理程序、维护清理同时进行）自动重做一次，约慢 1 秒；被撤回的是处理程序时，那一项按出错处理，删除照常完成。
- 安全记录（本人）：见下面各接口，不记编号（和 `version.to_public` 那条对不上是谁的）。
- **输出**（两个接口相同）：`counts`：删除后的各分类数量（同 `GET /library`）。
- 删除账户（2.8）对自己生成的每份字幕按同样规则处理（`release_account`）；第 1 步除外：删除账户时进行中的任务已先直接改为已停止，不发推送事件（2.8）；管理后台的内容管理（[api-admin-ops.md](api-admin-ops.md) 7.3）用到其中“先停任务”一步、第 5 步删原文（`drop_unused_tracks`，PLAN-031-v1 Q2）和平台系统账户。

#### `DELETE /library/{item_id}` 删除当前这一份

- **调用方与权限**：网站详情页“删除”（删的是当前语言页签那一份）；已登录，自己资料库里的一项。
- **输入**：路径里资料库一项的编号。
- **影响**：自己生成的：这一份连同自己生成的、同条件的其他几份（同一视频；别人共享给我的同条件那一项不动）；来自共享的：只移除这一项。见上面共用的规则。安全记录 `library.delete`。
- **重复调用**：第二次 `not_found`。
- **错误**：`not_found`（不存在、不是自己的；等锁期间已被别处删除）、登录类。
- **规则出处**：F10.5（PLAN-005-v4-F10.5-v2）；F11.3 独立审查中 1（保留识别段）；F18.3 Q2；A17；M4.8 F8。
- **示例**（模拟环境，`tests/test_admin_content.py::test_release_to_public_records_time`）：→ 200 `{"counts": {"all": 0, "partial": 0, "shared_by_me": 0, "shared_with_me": 0}}`；错误示例（`auth.required`、`not_found`）见 `examples/library.json`。
- **变更记录**：2026-11-15 按当时代码补写（PLAN-028-v2 R5）；2026-11-15 真的删除时，原文没有别的字幕在用就一起删掉（ISS-210，PLAN-031-v1）；2026-11-23 4.9 锁的顺序按代码改正（有没结束的任务时先锁字幕，见 ISS-233；PLAN-028-v2 R10 独立审查低-9）；2026-12-12 和处理程序、维护清理同时进行时会不会互等，按实测改写（ISS-233，PLAN-035-v1）。

#### `DELETE /library/videos/{video_id}` 删除资料库一张卡

- **调用方与权限**：网站资料库卡片上的“删除”；已登录。
- **输入**：路径里的视频编号。
- **影响**：这个视频在自己资料库里的全部各项（所有语言，含藏着的几份），按上面共用的规则逐项处理。安全记录 `library.delete_video`。
- **重复调用**：第二次 `not_found`。
- **错误**：`not_found`（这个视频在自己资料库里一项都没有）、登录类。
- **规则出处**：同上。
- **示例**（模拟环境，`tests/test_f10_5.py::test_card_deletes_whole_video`）：→ 200 `{"counts": {"all": 1, "partial": 1, "shared_by_me": 0, "shared_with_me": 0}}`（另一个视频还在）；错误示例（`not_found`）见 `examples/library.json`。
- **变更记录**：2026-11-15 按当时代码补写（PLAN-028-v2 R5）；2026-11-15 真的删除时，原文没有别的字幕在用就一起删掉（ISS-210，PLAN-031-v1）；2026-11-23 4.9 锁的顺序按代码改正（有没结束的任务时先锁字幕，见 ISS-233；PLAN-028-v2 R10 独立审查低-9）；2026-12-12 和处理程序、维护清理同时进行时会不会互等，按实测改写（ISS-233，PLAN-035-v1）。

### 4.10 看字幕时长

#### `POST /usage/watch` 报告看双语字幕的时长

- **调用方与权限**：插件后台（`apps/extension/src/sw.ts` 的 `sendWatch`，累计规则在 `watch-report.ts`）：浮窗把看字幕的时间交给插件后台，后台在本机按字幕累计，满 5 分钟、浮窗通知、浏览器启动时封成汇总再报（一份超过 50 项时分成几份）；没报成的留着下次补报（最多 7 天），被明确拒绝的（除 401、429 外的 4xx）丢掉。插件只算登录时的时间；换了账户或服务器时，原来累计的封成汇总，只报给原来的账户；浮窗每次交来的时间最多按 10 分钟算。已登录。
- **输入**：`report_id`：这份汇总的编号，标准格式的 UUID（36 个字，大写也认，按小写存）；`items`：1–50 项（设置 `watch_report_max_items`），每项 `version_id`（字幕编号，最多 40 个字）、`seconds`（1–86400）。
- **输出**：`recorded_s`：这一份实际记下的秒数（重复的为 0；超过上限的部分不记）。
- **处理**（`vco/app/stats.py` 的 `record_watch`）：
  1. 锁住这个账户，同一账户的汇总一份一份处理，当天合计才算得准。
  2. 这个编号已经收到过（保留 7 天内，不分账户）→ 记 0 秒，什么都不改。
  3. 这一份最多记 `watch_report_max_s`（3600）秒，并且这个账户当天合计不超过 86400 秒；按顺序逐项记，到上限为止。
  4. 字幕不是自己的、也没有授权的那一项跳过，不报错。
  5. 按收到时的日期（设置 `stats_timezone`，北京时间）累加到各视频（表 `daily_watch`，每人每天每个视频一条）；记下这份汇总的编号、账户、记下的秒数、收到的时间（表 `watch_reports`，一项都没记下时也记）。
- **影响**：只写上面两张表，管理后台数据看板的“看双语字幕的时长”用它（F18.1b）。不写安全记录。
- **重复调用**：同一编号只算一次（7 天内）。
- **错误**：`request.invalid`（编号不是 36 个字时由接口定义检查，`details.fields`；36 个字但不是标准格式的 UUID 时 `details.field` 为 `report_id`；超过 50 项，`details.field` 为 `items`；没有项、秒数越界等由接口定义检查，`details.fields`）、登录类。
- **规则出处**：F18.1b（M7、M11、M19）；PLAN-010-v1。
- **示例**（模拟环境，`tests/test_stats_f18_1b.py::test_watch_caps`）：请求 `{"items": [{"seconds": 80, "version_id": "sub_示例1"}], "report_id": "4e119a1c-d006-4a11-bc66-fa62ce25fe55"}` → 200 `{"recorded_s": 0}`（这个测试已把当天合计记满一天，所以记 0 秒；同一测试里第一份 80 + 80 秒、单份上限设为 100 时记 100 秒）；错误示例（`auth.required`、`request.invalid`）见 `examples/usage.json`。
- **变更记录**：2026-11-15 按当时代码补写（PLAN-028-v2 R5）。

### 4.11 条款版本

#### `GET /legal` 注册协议与隐私说明的当前版本

- **调用方与权限**：网站注册页（注册时带上这个版本，2.4 `terms_version`）、条款页（显示版本和生效日期）；不用登录。
- **输入**：无。
- **输出**：`version`：当前版本（两份文件共用一个版本号）；`effective_date`：生效日期。现在是 `1.2`、`2026-12-16`，只在 `vco/domain/legal.py` 定义（1.0 生效日期 2026-10-19，PLAN-009-v1-F04.8 Q4；1.1 隐私说明加“管理员访问”等，PLAN-010-v1 Q10、F18.3 Q8 Q9，生效日期按 F18.3 Q12 为交付当天，验收日不同时改成验收日；1.2 注册协议第 1 条的运营方改为“本网站的运营方”、隐私说明第 7 条去掉“停止共享”，ISS-246、ISS-177，PLAN-043-v1 Q1 生效日期定法同 1.1）；正文在网站语言包（`packages/i18n` 的 `legal.terms.*`、`legal.privacy.*`）。
- **影响**：无。升级版本后，已同意旧版本的账户下次打开网站（网站读到账户信息）时会先看到补同意页，已登录的也一样（2.3 `terms`、2.8 `POST /me/terms`）。
- **错误**：无业务错误。
- **规则出处**：F04.8（PLAN-009-v1-F04.8）；F18.3 Q8、Q9、Q12（1.1 版）；ISS-246、ISS-177（1.2 版，PLAN-043-v1）。
- **示例**（模拟环境，`tests/test_legal.py::test_legal_public_without_login`）：→ 200 `{"effective_date": "2026-12-16", "version": "1.2"}`。
- **变更记录**：2026-11-15 按当时代码补写（PLAN-028-v2 R5）；2026-12-16 协议版本升为 1.2，示例按重新采集的示例改正（PLAN-043-v1）。

### 4.12 对不上的地方与注意事项（R5）

按代码写说明书时发现的，不在本次改代码（PLAN-028-v2 第三节第 4 条）。

| # | 情况 | 影响 | 处置 |
| --- | --- | --- | --- |
| 1 | `GET /library` 等四个读取接口会先整理共享（4.3），可能挪共享记号、改授权、写安全记录 | 设计如此（F11.1-v2：在用到共享状态之前整理）；调用方不能把它们当作完全不改数据的接口 | 只记在这里 |
| 2 | 同条件里藏着的那份，用编号直接打开详情、时间线、导出、修改译文、修订原文语言都照常可以；用编号删除它也照常可以（连同同条件、自己生成的几份一起处理）；只有开关共享回答 `not_found`。详情的 `siblings` 里没有它自己 | 网站只链接到显示的那份；旧链接或书签才会打开藏着的那份 | 只记在这里 |
| 3 | 看字幕时长的汇总编号不分账户：另一个账户用过同一个编号时，这一份记 0 秒；两个账户**同时**提交同一个编号时，后一个回答 `internal`（500） | 插件用随机 UUID，实际不会遇到 | 前半只记在这里；回答 `internal` 的一半登记 ISS-211，用户决定不改（2026-11-15） |
| 4 | 用户自己真的删除一份字幕（没有译文或模拟生成的）时，原文轨道和原文行不删，仍挂在这个账户下，留到删除账户时才删（`deletion.py` 只删字幕；字幕指向轨道的外键是“置空”）。管理后台删除字幕时，轨道没有别的字幕用到就一并删掉（`admin_content.py`），两处做法不同 | 视频自带字幕留下的是上传的字幕原文；录音字幕留下的是为这个用户做的语音识别全文。两种都带账户和视频编号，等于留着“这个账户处理过这个视频”。网站删除确认框说的是“从你的资料库和账户中移除”。视频自带字幕的轨道有一个用处：同一账户以后上传同内容的字幕会复用它；录音轨道不会被复用 | 登记 ISS-210（删除后的数据保留）；用户决定修复（2026-11-15，选 B）。**已修**（PLAN-031-v1）：真的删除时原文没有别的字幕在用就一起删掉，和管理后台同一个函数（4.9 第 5 步）；修复以前留下来的已一次性清掉（迁移 `c1e3a5b7d9f2`） |
| 5 | `GET /library` 的游标被手工改成超过 9999 年的数字，或全角、上标数字（如 `²`）时，回答 `internal`（500），不是 `request.invalid`（`library.py` 先用“是不是数字”判断，再换成时间，这两种情况换的时候出错没有接住）；前提是游标里的视频在自己资料库里 | 网站只用后端给的 `next_cursor`，正常使用不会遇到；手工拼游标的调用方拿到“内部错误”，运行状态里多一条 500 | 登记 ISS-211；用户决定不改（2026-11-15） |
| 6 | 本段范围外的合用文件里，和本段内容对不上的注释：`vco/api/schemas.py` `LibraryCoverage` 的 `total_cues`（写“录音字幕为 0”，见 4.4）和 `label`（写 `translating` 只在“人工字幕任务进行中”，录音字幕也会出现）；`vco/config.py` `watch_report_max_s`（写“插件断网后补报时按这个分成几份”，插件实际只按项数分份，超过的秒数后端不记） | 照注释理解会和代码不同；不影响运行 | 留给清理 `schemas.py`、`config.py` 的那一段改 |
| 7 | 同一个账户在网站真的删除一份字幕的同一瞬间，插件正为同一视频开始新的翻译、上传的字幕和旧的内容一样：上传先找到旧原文准备复用，接着旧原文被删除，这次上传回答 `internal`（500），插件停止这个任务，面板显示“没能开始翻译，请稍后再试。”，再点一次就正常。管理后台删除也一样 | 要碰上，必须同一个人在两个窗口里几乎同时做这两件事；不会留下半截数据 | 用户决定不处理（PLAN-031-v1 Q3 = A，2026-11-15），只记在这里 |
| 8 | 一次删几份（卡片删除、同条件几份）时，前面一份有译文、转为平台公共字幕，原文要归平台（4.9 第 4 步），这一步在逐份处理中就锁住原文；后面一份正在生成、处理程序恰好锁住它的任务和字幕、接着要锁原文时，两边互等，删除自动重做一次，约慢 1 秒，最后照常成功。管理后台删除不转公共，没有这种情况 | 修复 ISS-210 以前就这样（PLAN-031-v1 独立审查中-1 复现时发现）；要碰上，同一视频要有共用一份原文的两种语言、一份有译文一份正在生成，删除又恰好落在处理程序安排下一批的那一瞬间 | 登记 ISS-212；用户决定不改（2026-11-15） |

## 五、模型配置、插件、健康检查、开发用

代码位置：路由 `services/backend/vco/api/main.py`（`/health`、“模型配置”“目录与插件版本”两段里的 `/model-profiles…`、`/model-options`、`/extension…`，文件末尾的 `/dev…`）；模型配置 `services/backend/vco/app/profiles.py`；“测试连接”发什么请求、怎么判断 `vco/adapters/models.py`（请求本身与真正翻译、识别共用 `vco/adapters/translate.py`、`asr.py`、`http_call.py`）；服务地址检查 `vco/domain/endpoints.py`；可选模型 `vco/app/admin_models.py`（服务类型与官方地址 `vco/domain/models_catalog.py`）；插件版本与安装包 `vco/app/releases.py`；下载、安装计数 `vco/app/stats.py`；处理程序报到 `vco/app/dashboard.py` 的 `worker_status`。

### 5.1 一览

| 接口 | 用途 | 调用方 | 权限 |
| --- | --- | --- | --- |
| `GET /model-profiles` | 自己的翻译、语音识别两份模型配置 | 网站设置页、安装页；插件开始翻译前 | 已登录 |
| `POST /model-profiles` | 保存一份模型配置（新建或修改） | 网站设置页 | 仅网站登录 |
| `DELETE /model-profiles/{profile_id}/key` | 删除这份配置的密钥 | 网站设置页 | 仅网站登录 |
| `DELETE /model-profiles/{profile_id}` | 删除整份配置 | 网站和插件现在都不调用（5.9 第 1 条） | 仅网站登录 |
| `POST /model-profiles/{profile_id}/test` | 测试连接：真的调用一次模型服务，确认能不能用 | 网站设置页 | 仅网站登录 |
| `GET /model-options` | 设置页可选的模型（管理后台“模型管理”维护） | 网站设置页 | 不用登录 |
| `GET /extension/latest` | 插件当前版本 | 网站安装页；插件弹窗 | 不用登录 |
| `GET /extension/download` | 记一次下载，再转到安装包 | 网站安装页“下载插件” | 不用登录 |
| `GET /extension/files/{name}` | 已发布的安装包文件 | 上一个接口转过来；直接打开地址 | 不用登录 |
| `POST /extension/installs` | 插件报“已安装 / 更新” | 插件 | 不用登录（带插件登录时关联账户） |
| `GET /health` | 后端在不在、是不是模拟模式、处理程序有没有在报到 | 网站（每次打开和回到页面）；插件弹窗；本机脚本 | 不用登录 |
| `GET /dev/captcha-answer` | 读图形校验码答案 | 自动测试 | 不用登录；**只在开发和测试环境有** |
| `GET /dev/outbox` | 读本机收件箱里给某个邮箱的最近一封信 | 网站登录页、找回密码页的开发提示；自动测试 | 不用登录；**只在开发和测试环境有** |

- “已登录”“仅网站登录”和“登录类”错误的写法同 3.1（含 1.3 表里的检查）。插件登录调用“仅网站登录”的接口回答 `auth.required`（“仅网站会话可用”）。
- 本节只有“测试连接”会调用模型（花钱，记费用）；其余接口都不调用模型、不建任务。
- 网站的调用：设置页 `apps/web/src/pages/Settings.tsx`（模型配置、可选模型），安装页 `pages/Install.tsx`（当前版本；看翻译配置能不能用）和 `acquisition.ts` 的 `downloadHref`（下载地址带上来源渠道），`app.tsx`（每次打开和回到页面读 `/health`，显示“模拟模式”提示条）。插件的调用：`apps/extension/src/sw.ts` 的 `popupState`（弹窗同时读 `/extension/latest` 和 `/health`）、开始翻译前读 `/model-profiles`、`reportInstall`（`/extension/installs`）。

### 5.2 本节用到的设置与固定数字

| 设置 / 数字 | 值 | 用在哪里 |
| --- | --- | --- |
| `public_instance`（设置） | `true` | 公共实例：服务地址一律按下面的地址规则检查，放行名单不起作用 |
| `model_endpoint_allowlist`（设置） | 空 | 非公共实例（自己部署）时放行的服务地址，在名单里的不做地址检查 |
| 服务地址允许的端口（`ALLOWED_PORTS`，`vco/domain/endpoints.py`） | 443、8443 | 保存、测试连接 |
| 服务地址最长 / 模型名称最长 / 密钥最长 | 500 / 200 / 1000 个字 | 保存配置（接口定义检查） |
| 模型名称允许的字符 | 字母、数字和 `. _ : / @ + -` | 保存配置（接口定义检查） |
| 密钥最短 | 8 个字，不能含空白 | 保存配置 |
| `profile_test_per_user_hour`（设置） | 10 | 每人每小时最多测试连接几次 |
| `profile_test_total_s`（设置） | 120 秒 | 一次测试连接从开始到结束最多多久 |
| `profile_test_concurrent`（设置） | 20 | 每个后端进程同时最多几个测试连接在等模型回答，超过的回答 `service.unavailable`。按线程数 40（`api_threads`）− 正常使用最多 10（受数据库名额 `api_db_slots` 10 个限制）− 余量 10 定的，改那两个设置时一起看，保持“上限 + 名额 < 线程数”，否则测试连接多时别人的请求要排队等线程；后端启动时不检查这条关系（压测曾把名额调到 20，加检查会让这种设置启动不了；2026-11-15 用户决定不加，写清楚）。压测容器现在不传这个设置（`scripts/load-stack.sh`），压测要调它时先加上（ISS-214，PLAN-032-v1 Q1、审查低-3） |
| “正在测试”标记多留（`TEST_MARK_SLACK_S`） | 30 秒 | 同一份配置测试中又点测试：最多让等 120 + 30 秒 |
| 测试连接每个请求的等待时间（`TEST_TIMEOUT_S`） | 从连接到读完回答合计 20 秒，其中建立连接最多 10 秒 | 测试连接（整次还受 `profile_test_total_s` 限制） |
| 测试用的固定句子、固定声音 | 英文一句 “Good morning. This is a short test of the subtitle translation.”，译成日语；同一句话的录音约 2.2 秒（16 kHz 单声道 WAV，另有同一句的 OGG/Opus 版） | 测试连接 |
| `download_count_per_ip_hour`（设置） | 20 | 同一来源每小时最多记几次下载（超过的照常下载、不记） |
| `install_report_per_ip_hour`（设置） | 30 | 同一来源每小时最多报几次“已安装 / 更新”（超过回答 `auth.rate_limited`） |
| `release_dir`（设置） | `var/releases`（从 `services/backend` 算起） | 已发布安装包放在哪里 |
| `extension_dev_dist`（设置） | `../../apps/extension/dist` | 本机构建的开发版插件，`dev_build` 从这里读 |
| `stats_timezone`（设置） | `Asia/Shanghai` | 插件版本的发布日期按这里分天 |
| `geoip_db_path`（设置） | `var/geoip/dbip-country-lite.mmdb` | 下载、安装记录里的国家 / 地区（文件不在时记为未知） |
| `worker_heartbeat_s` / `worker_dead_s`（设置） | 5 秒 / 30 秒 | 处理程序每 5 秒报到一次；超过 30 秒没报到算异常 |

### 5.3 共用的回答：模型配置

`GET /model-profiles` 的每一项、保存、删除密钥、测试连接都回答这个格式（`profiles.view`）：

| 字段 | 含义 |
| --- | --- |
| `id` | 配置编号（`mp_` 开头） |
| `purpose` | `translation` 翻译 / `asr` 语音识别。每个账户每种用途最多一份 |
| `protocol` | 服务类型：`openai_compatible`、`gemini`、`anthropic`、`whisperx`（自建 WhisperX，只能用于语音识别） |
| `endpoint` | 服务地址（规范写法：协议和主机小写，去掉默认端口、末尾斜杠） |
| `model` | 模型名称 |
| `has_key`、`key_mask` | 有没有存密钥；掩码是 `••••` 加密钥最后 4 个字（密钥不到 12 个字时只有 `••••`）。**密钥本身从不返回** |
| `capabilities` | 测试连接得出的能力：`translate`（能翻译）、`asr_timestamps`（能识别并给出逐段时间）、`asr_opus`（收不收 OGG/Opus 格式的声音），值为 `supported` / `unsupported` / `unknown`。没测过或配置改过时是空的。处理程序在识别服务拒收 Opus 时会把 `asr_opus` 改成 `unsupported`（之后插件改传 WAV） |
| `usable` | 能不能用：有密钥，并且翻译配置的 `translate`、识别配置的 `asr_timestamps` 是 `supported`。处理程序每一步用同一条件判断（`vco/worker/ready.py`），不满足时任务进入“需要处理”（3.3） |
| `test_status`、`test_error_code`、`tested_at` | 最近一次测试：`untested` / `passed` / `failed`；失败原因（错误码，见 errors.md 的 `model.*`、`profile.*`）；测试时间 |
| `retry_after_s` | 只在测试连接、服务商要求等一会儿再试时出现（秒，直接用服务商回答头 `Retry-After` 给的秒数，没有上限）。`GET /model-profiles` 每项都带 `null`；保存、删除密钥、测试连接的回答里没有这个字段，除非有值 |

### 5.4 模型配置

#### `GET /model-profiles` 自己的模型配置

- **调用方与权限**：网站设置页（显示两份配置）、安装页（看有没有能用的翻译配置）；插件开始翻译前（取翻译、识别配置的编号建任务，3.8）。已登录（网站或插件）。
- **输入**：无。
- **输出**：`items`：自己的配置，0–2 项，按用途排（`asr` 在前），每项见 5.3。
- **影响**：无。
- **错误**：登录类。
- **规则出处**：F05。
- **示例**（模拟环境，`tests/test_profiles.py::test_save_never_returns_key`）：→ 200 `{"items": [{"capabilities": {}, "endpoint": "https://api.example.com/v1", "has_key": true, "id": "mp_示例1", "key_mask": "••••1234", "model": "gpt-x", "protocol": "openai_compatible", "purpose": "translation", "retry_after_s": null, "test_error_code": null, "test_status": "untested", "tested_at": null, "usable": false}]}`；错误示例（`auth.password_change_required`）见 `examples/model-profiles.json`。
- **变更记录**：2026-11-15 按当时代码补写（PLAN-028-v2 R6）。

#### `POST /model-profiles` 保存一份模型配置

- **调用方与权限**：网站设置页“保存”（选了可选模型时，服务类型、地址按 `GET /model-options` 自动填）。仅网站登录。
- **输入**：`purpose`、`protocol`（见 5.3）；`endpoint`：服务地址（1–500 个字）；`model`：模型名称（1–200 个字，字符见 5.2）；`api_key`：密钥（可不填，最多 1000 个字；去掉首尾空白后为空当作没填）。
- **输出**：保存后的配置（5.3）。
- **处理**（`profiles.save_profile`，按顺序检查，任一不过就回答错误、什么都不改）：
  1. `whisperx` 只能用于语音识别，否则 `request.invalid`（“WhisperX（自建）只用于语音识别”）。
  2. 检查服务地址（`check_endpoint`）：先规范写法，只认 http / https、不能带账号密码和查询参数，否则 `profile.endpoint_invalid`；非公共实例且地址在放行名单里的到此为止；其余必须是 https、端口 443 或 8443，主机是写死的 IP 或能解析出来的域名，并且每个 IP 都是公网地址，否则 `profile.endpoint_blocked`（域名解析不了是 `profile.endpoint_invalid`）。保存的是规范写法。域名里有连续两个点（如 `https://api..openai.com/v1`）或某一段超过 63 个字时，也是 `profile.endpoint_invalid`（编码域名时就出错，不发网络请求；ISS-216）。
  3. 填了密钥：少于 8 个字或含空白 → `request.invalid`（`details.field` 为 `api_key`）。
  4. 另一种用途的配置用了同一个模型名称（去掉首尾空白、不分大小写）→ `profile.model_duplicate`。
  5. 锁住这个用途已有的配置。没填密钥，而以前没有密钥、或服务地址 / 服务类型和存密钥时不同 → `profile.key_required`（密钥和地址、服务类型绑在一起，换了服务必须重新输入）。
  6. 没有就新建一份；写入服务类型、地址、模型名称。
  7. 服务类型、地址、模型名称有变化，或填了新密钥，或现在没有能力结论（没测过，或上次测试失败已把能力清空）：删掉这份配置的限额记录（`provider_budgets`，按新服务重建），能力清空、测试状态改回 `untested`。
  8. 填了新密钥：加密存成一份新的密钥记录（加密时绑定账户、记录编号和服务地址，地址变了就解不开），删掉旧的。
- **影响**：写 `model_profiles`、`provider_credentials`，可能删 `provider_budgets`；安全记录 `profile.save`（对象是配置编号）。能力被清空后，正在用这份配置的任务不会立刻停，处理程序下一步检查时进入“需要处理”（`configuration.capability_unverified`），用户重新测试通过后可以继续。
- **重复调用**：内容相同、不填密钥再保存一次，有能力结论时什么都不变（只更新修改时间、多一条安全记录）；没有能力结论时会把测试状态改回 `untested`、清掉失败原因和测试时间、删掉限额记录；每次填密钥都换一份新的密钥记录，能力也会清空，要重新测试。
- **错误**：`request.invalid`（WhisperX 用于翻译；密钥格式，`details.field` 为 `api_key`；字段格式由接口定义检查，`details.fields`）、`profile.endpoint_invalid`、`profile.endpoint_blocked`、`profile.model_duplicate`（`details.field` 为 `model`）、`profile.key_required`、登录类。
- **规则出处**：F05；需求 11.3（服务地址防 SSRF）；ISS-014（两种用途模型名称不能相同，2026-10-08 用户验收要求）；ISS-136（域名解析不了）；ISS-216（域名格式不对）。
- **示例**（模拟环境，`tests/test_iss181_s3_upload.py::test_format_and_min_segment_by_profile[参数化]`）：请求 `{"api_key": "<占位>", "endpoint": "https://93.184.216.34/asr", "model": "whisperx", "protocol": "whisperx", "purpose": "asr"}` → 200 `{"capabilities": {}, "endpoint": "https://93.184.216.34/asr", "has_key": true, "id": "mp_示例1", "key_mask": "••••1111", "model": "whisperx", "protocol": "whisperx", "purpose": "asr", "test_error_code": null, "test_status": "untested", "tested_at": null, "usable": false}`；错误示例（`auth.required`、`profile.endpoint_blocked`、`profile.endpoint_invalid`、`profile.key_required`、`profile.model_duplicate`、`request.invalid`）见 `examples/model-profiles.json`。
- **变更记录**：2026-11-15 按当时代码补写（PLAN-028-v2 R6）；2026-11-15 域名格式不对改为 `profile.endpoint_invalid`，原来回答 `internal`（ISS-216，PLAN-032-v1）；2026-11-23 按重新采集的示例改正：示例库里有了 `profile.endpoint_invalid` 的错误示例（PLAN-028-v2 R10）。

#### `DELETE /model-profiles/{profile_id}/key` 删除密钥

- **调用方与权限**：网站设置页“删除密钥”。仅网站登录。
- **输入**：路径里的配置编号。
- **输出**：删除后的配置（5.3），`has_key` 为 `false`。
- **处理**（`profiles.delete_key`）：锁住配置；有密钥时删掉密钥记录，能力清空、测试状态改回 `untested`（测试时间 `tested_at` 保留，网站会在“未测试”旁边显示上次测试时间，ISS-217 ④）；自己正在进行、用这份配置的任务（翻译或识别）转为“需要处理”（`blocked_configuration`，原因 `configuration.key_missing`，发 `job.state`，3.3）。
- **影响**：写 `model_profiles`、删 `provider_credentials`、改 `jobs`；安全记录 `profile.delete_key`。
- **重复调用**：已经没有密钥时什么都不改、不写安全记录，照常回答 200。
- **错误**：`not_found`（没有这份配置或不是自己的）、登录类。
- **规则出处**：F05（`vco/app/jobs.py` 的 `block_jobs_using_profile`）。
- **示例**（模拟环境，`tests/test_profiles.py::test_delete_key_and_profile`）：→ 200 `{"capabilities": {}, "endpoint": "https://api.example.com/v1", "has_key": false, "id": "mp_示例1", "key_mask": null, "model": "gpt-x", "protocol": "openai_compatible", "purpose": "translation", "test_error_code": null, "test_status": "untested", "tested_at": null, "usable": false}`；错误示例（`not_found`）见 `examples/model-profiles.json`。
- **变更记录**：2026-11-15 按当时代码补写（PLAN-028-v2 R6）。

#### `DELETE /model-profiles/{profile_id}` 删除整份配置

- **调用方与权限**：网站和插件现在都不调用（设置页只有“删除密钥”，5.9 第 1 条）。仅网站登录。
- **输入**：路径里的配置编号。
- **输出**：204，没有回答体。
- **处理**（`profiles.delete_profile`）：锁住配置；自己正在进行、用这份配置的任务转为“需要处理”（原因 `configuration.profile_missing`，发 `job.state`）；删掉配置和它的密钥记录。这份配置的限额记录随之删除；费用记录、处理中的工作指向它的编号置空（费用照常保留）。
- **影响**：删 `model_profiles`、`provider_credentials`、`provider_budgets` 等，改 `jobs`；安全记录 `profile.delete`。
- **重复调用**：第二次回答 `not_found`。
- **错误**：`not_found`、登录类。
- **规则出处**：F05；ISS-043（识别调用进行中删除配置，已付费的结果照常保存、费用照记）。
- **示例**（模拟环境，`tests/test_f09_3.py::test_iss043_paid_asr_result_kept_when_profile_deleted`）：→ 204；错误示例（`not_found`）见 `examples/model-profiles.json`。
- **变更记录**：2026-11-15 按当时代码补写（PLAN-028-v2 R6）。

#### `POST /model-profiles/{profile_id}/test` 测试连接

- **调用方与权限**：网站设置页“测试连接”。仅网站登录。会真的调用一次模型服务，**可能产生少量费用**。
- **输入**：路径里的配置编号；没有请求体。
- **输出**：测试后的配置（5.3）。模型服务那边的失败（密钥不对、模型不存在、超时、限流等）**也回答 200**，失败原因在 `test_error_code`；服务商要求等一会儿时带 `retry_after_s`。
- **处理**（`profiles.test_profile`，分三段，中间调用模型服务时不占数据库连接、不锁配置，也不占数据库名额（1.1），只占一个“同时测试”的位置（每个后端进程 `profile_test_concurrent` 个，默认 20；ISS-214）：调用前先占位置、再把名额暂时还回去，调用完（成功或出错）先拿回名额、再让出位置）：
  1. **开始**：读出配置（加一个不挡处理程序写费用、工作、限额的轻锁）。不是自己的 → `not_found`；没有密钥 → `profile.key_required`；这份配置正在测试（上一次开始不到 120 + 30 秒）→ `auth.rate_limited`，`details.retry_after_s` 是还要等的秒数；每人每小时超过 10 次 → `auth.rate_limited`（次数照常计，失败的也算）。记下“正在测试”的时间，**先提交**。
  2. **调用**：先占“同时测试”的位置，占满了 → 清掉“正在测试”标记，回答 `service.unavailable`（503，可重试；不调用模型、不花钱，这次已计入每小时次数）；再把数据库名额暂时还回去。再检查一次服务地址（域名可能变了；不过 → 接口回答 `profile.endpoint_invalid` / `profile.endpoint_blocked`，不记测试结果）；解密密钥；整次最多 120 秒，按服务类型和用途发请求（`vco/adapters/models.py` 的 `run_capability_test`，请求与真正翻译、识别用同一套代码）：
     - 翻译：按真正翻译的提示翻固定句子，译文要通过真正翻译的检查（不过是 `model.invalid_response`；抄回原文却对不上是 `model.echo_mismatch`）。通过记 `translate: supported`。
     - 识别（`openai_compatible`、`whisperx`）：按真正识别的请求送固定声音（WAV），回答里有合格的逐段时间才算 `asr_timestamps: supported`，没有逐段时间记 `unsupported`（`openai_compatible` 服务以 400、415 这类 4xx 拒绝这种请求时也记 `unsupported`；401、403、402、404、429 照常算失败，见 errors.md 的 `model.*`）。`openai_compatible` 通过后再送同一句的 Opus 版，结果记 `asr_opus`（这一次失败只记 `unknown`，不算整次失败）。
     - `gemini` 选识别用途：只用翻译请求验证密钥，`asr_timestamps` 记 `unknown`（字幕时间精度没验证过，暂不用于识别）；`anthropic` 选识别用途：验证密钥后记 `unsupported`。
     - 不对接的模型不发请求、不花钱：`openai_compatible` 的 `gpt-realtime…`、`gpt-live-transcribe…` 记 `model.not_for_subtitles`；`gemini` 的 `gemini-3.5-transcribe…` 记 `model.free_tier_too_limited`（别的服务类型填这些名称照常发请求）。
     - 连接那一刻才发现地址指向内网 / 域名不存在：记为失败 `profile.endpoint_blocked` / `profile.endpoint_invalid`（接口照常 200）。
     - 调用完（成功或出错）拿回名额，和别的请求一样最多等 `api_db_wait_s`（10 秒）。等不到 → 回答 `service.unavailable`，这次的结果和费用都不写，“正在测试”标记也清不掉（清它要用数据库），最多 120 + 30 秒后自动失效，期间再测这份配置回答 `auth.rate_limited`（PLAN-032-v1 Q2 = B；只在后端极忙时发生）。请求在等名额时被中途取消也这样处理，不再用数据库；调用中先出了错、又等不到名额时，回答仍是 `service.unavailable`，原来的错误写进后端日志（`vco.db`，PLAN-032-v1 修订 2）。
  3. **结束**：重新读配置。已被删掉 → 费用照记（不指向配置），安全记录 `profile.test`（结果 `gone`），提交后回答 `not_found`。服务类型、地址、模型名称或密钥在测试期间变了 → 费用照记，安全记录结果 `changed`，提交后回答 `profile.changed_during_test`（这次结果属于旧配置，不采用）。否则写测试结果：成功则能力换成这次的、`test_status` 为 `passed`；失败则 `failed` 加原因，限流、超时、网络、服务商出错、余额不足（`model.rate_limited`、`model.timeout`、`model.network_error`、`model.provider_error`、`model.quota_exceeded`）保留以前的能力结论，其余失败把能力清空。安全记录 `profile.test`（结果 `ok` 或 `error`）。清掉“正在测试”标记。
  - 结束阶段出了意外：撤回没提交的，清掉自己这次的“正在测试”标记，已发出的调用照记费用，单独提交，然后回答错误。调用阶段出了意外（不是模型服务的正常失败）：同样清掉标记后回答 `internal`，但这次已发出的调用**不记费用**（与 PLAN-015-v1-A2 异常矩阵“已有的调用照记”不一致，ISS-215）。
  - 主密钥轮换后删掉了旧版本时，解密失败，回答 `internal`（运维情况）。
- **影响**：每个发出的请求写一条费用记录（`usage_records`，`operation` 为 `capability_test`，与真正翻译、识别分开）；写 `model_profiles` 的测试结果；`rate_limits` 计数；安全记录 `profile.test`；调用模型期间不占数据库名额、占一个“同时测试”的位置（见“处理”）。不建任务。
- **重复调用**：同一份配置测试中再点 → `auth.rate_limited`；测完再测会再花一次钱，结果以最近一次为准。
- **错误**：`not_found`、`profile.key_required`、`auth.rate_limited`（`details.retry_after_s`）、`profile.endpoint_invalid`、`profile.endpoint_blocked`（发请求之前的检查）、`profile.changed_during_test`、`service.unavailable`（同时测试的太多；调用完拿回名额超时，都见“处理”第 2 步）、`request.invalid`（WhisperX 配置的用途不是识别，正常保存不出来）、登录类。模型服务那边的失败不是接口错误，见上面的输出。
- **规则出处**：F05；需求 8.1；DEC-011 ④（暂时性失败保留以前的结论）；PLAN-015-v1-A2、A3（ISS-135：分三段、同一份配置同时只测一次、每人每小时上限、测试期间改了不采用）；ISS-133（抄回原文对不上）；ISS-024、ISS-020（不对接的模型）；ISS-181 S3（Opus）；M4.8 F1、ISS-136（连接那一刻再查地址）；ISS-214（PLAN-032-v1：等回答时不占数据库名额、同时测试的上限）。
- **示例**（模拟环境，`tests/test_iss126.py::test_error_statuses_mean_what_the_page_says[参数化]`）：→ 200 `{"capabilities": {}, "endpoint": "https://asr.example.com/asr", "has_key": true, "id": "mp_示例1", "key_mask": "••••1234", "model": "whisperx", "protocol": "whisperx", "purpose": "asr", "test_error_code": "model.not_found", "test_status": "failed", "tested_at": "2026-11-14T16:55:16.636150+00:00", "usable": false}`（服务回答“模型不存在”，接口照常 200）；错误示例（`auth.rate_limited`：同一份配置测试中又点，`retry_after_s` 150；`not_found`：测试期间配置被删；`profile.changed_during_test`：测试期间密钥被删；`profile.key_required`）见 `examples/model-profiles.json`。
- **变更记录**：2026-11-15 按当时代码补写（PLAN-028-v2 R6）；2026-11-15 等模型回答时把数据库名额暂时还回去、加同时测试的上限（ISS-214，PLAN-032-v1）。

### 5.5 可选模型

#### `GET /model-options` 设置页可选的模型

- **调用方与权限**：网站设置页（`apps/web/src/modelOptions.ts`）：读不出来时用空清单，下拉只剩“其他模型…”，已保存的配置照常显示。不用登录。
- **输入**：无。
- **输出**：
  - `items`：管理后台“模型管理”里设为显示的模型，按用途、服务类型、后台排好的顺序；每项 `purpose`、`protocol`、`model`、`endpoint`（空表示用这个服务类型的官方地址）、`tag`（`recommended` 推荐 / `usable` 可用 / 空）、`hint`（中、英、日三种说明，日语为空时网站用英文）、`is_default`（这个用途默认选它）。不含后台用的编号与版本。
  - `protocols`：每种用途能选的服务类型（翻译：`openai_compatible`、`gemini`、`anthropic`；识别：`openai_compatible`、`whisperx`）。
  - `endpoints`：各服务类型的官方地址（`whisperx` 是空字符串，由用户填）。
- **影响**：无。回答头 `Cache-Control: no-store`（管理后台改了，刷新页面就能看到）。
- **错误**：无业务错误。
- **规则出处**：F18.4（PLAN-015-v1-C2）。
- **示例**（模拟环境，`tests/test_admin_models.py::test_create_appears_for_users_at_end_of_group_and_is_logged`）：→ 200，`endpoints` 为 `{"anthropic": "https://api.anthropic.com", "gemini": "https://generativelanguage.googleapis.com", "openai_compatible": "https://api.openai.com/v1", "whisperx": ""}`，`items` 是这个测试库里的清单（共 34 项、`protocols.translation` 共 3 项，示例库各只列 2 项，见 `examples/model-options.json`）。
- **变更记录**：2026-11-15 按当时代码补写（PLAN-028-v2 R6）。

### 5.6 插件版本、下载与安装

当前版本由管理后台“发布管理”决定（F18.7，管理后台部分见 [api-admin-ops.md](api-admin-ops.md) 7.9）：后端记着当前是哪个已发布的版本，安装包放在 `release_dir` 里，文件名 `vco-extension-<版本>.zip`。

#### `GET /extension/latest` 插件当前版本

- **调用方与权限**：网站安装页（每次检测插件时都重新读）；插件弹窗（`popupState`，和 `/health` 一起读，用来提示有新版本、显示本机开发版编号）。不用登录。
- **输入**：无。
- **输出**：`version`、`date`（发布日期，北京时间分天）、`size_bytes`、`download_url`（`/api/v1/extension/files/vco-extension-<版本>.zip`）、`sha256`、`notes`（各语言的更新说明）、`store_listed`、`store_url`（有没有上架应用商店、商店地址，管理后台设置）；`dev_build`：本机构建的开发版插件编号（`extension_dev_dist` 下清单“版本名称”末尾括号里的 8 位编号），正式环境、没构建、正在构建或读不出时为空。
- **影响**：无。
- **错误**：`service.unavailable`（“版本信息不可用”：还没有当前版本。F18.7 迁移时从旧的版本文件导入了一版，正常不会出现；测试清空数据后会出现）。
- **规则出处**：F18.7（读数据库里发布的那一版；回答字段与以前读文件时相同）；F16.5（开发版编号）。
- **示例**（模拟环境，`tests/test_admin_release.py::test_publish_switches_site_and_plugin`）：→ 200 `{"date": "2026-11-15", "dev_build": "09787299", "download_url": "/api/v1/extension/files/vco-extension-0.3.0.zip", "notes": {"en": "English", "zh": "中文说明"}, "sha256": "a45ead51a572c65ec054b0018e57bf3ac1e301a81b30107d2649add03dd382e3", "size_bytes": 984, "store_listed": false, "store_url": null, "version": "0.3.0"}`。
- **变更记录**：2026-11-15 按当时代码补写（PLAN-028-v2 R6）。

#### `GET /extension/download` 下载插件

- **调用方与权限**：网站安装页“下载插件”链接（地址带上网站记下的来源渠道）。不用登录。
- **输入**：查询参数都可不带：`ref`（来源网站域名）、`utm_source`、`utm_medium`、`utm_campaign`、`utm_content`、`utm_term`。
- **输出**：302，转到 `web_origin` 加当前版本的 `download_url`。
- **处理**：
  1. 当前版本的安装包文件要完好（文件在、大小和 sha256 与发布时相同），否则 `service.unavailable`（“安装包不可用”），不计数、不转。
  2. 记一次下载（`stats.record_download`）：同一来源（地址的散列，不存原文）这一小时已记满 20 次的不记；记下版本、国家 / 地区（按地址库，地址本身不存）、来源域名（规范成小写、去掉 `www.`，格式不对的不记）、推广参数（每个最多 100 个字，格式不对的不记）。记录出错只写日志，照常转。
- **影响**：写 `extension_downloads`、`rate_limits`（按来源计数）。管理后台数据看板的“下载”用它（F18.1b M1）。不写安全记录。
- **重复调用**：每次都转；同一来源每小时最多记 20 次，下载本身不限次数（每次都读整个安装包核对 sha256，期间占一个数据库名额，见 ISS-214）。
- **错误**：`service.unavailable`（还没有当前版本，或安装包文件不完好）。
- **规则出处**：F18.1b（M1，PLAN-010-v1）；F18.7（文件不完好时不计数、不转）。
- **示例**（模拟环境，`tests/test_admin_release.py::test_download_not_counted_when_current_file_missing`）：→ 302；错误示例（`service.unavailable`）见 `examples/extension.json`。
- **变更记录**：2026-11-15 按当时代码补写（PLAN-028-v2 R6）。

#### `GET /extension/files/{name}` 安装包文件

- **调用方与权限**：`GET /extension/download` 转过来；知道地址也可以直接打开。不用登录、不计数。
- **输入**：路径里的文件名（`vco-extension-<版本>.zip`）。
- **输出**：200，安装包（`application/zip`，`content-disposition: attachment; filename="<文件名>"`）。
- **处理**：只给**已发布过**的版本（包括已不是当前版本、被退回的旧版本）；文件不完好时不给错包。
- **影响**：无。
- **错误**：`not_found`（没有发布过这个文件名）、`service.unavailable`（“安装包不可用”：文件不见了或被改动）。
- **规则出处**：F18.7。
- **示例**（模拟环境，`tests/test_admin_release.py::test_publish_switches_site_and_plugin`）：→ 200（示例库只记大小 984 字节和类型 `application/zip`，不记内容）；错误示例（`not_found`、`service.unavailable`）见 `examples/extension.json`。
- **变更记录**：2026-11-15 按当时代码补写（PLAN-028-v2 R6）。

#### `POST /extension/installs` 插件报“已安装 / 更新”

- **调用方与权限**：插件后台（`reportInstall`，规则在 `apps/extension/src/install-report.ts`）：第一次运行时生成随机安装编号报一次（`install`）；以前没有编号的老插件更新时也报一次（`update`）；登录后再报一次用来关联账户（关联过就不再报）。没报成的下次插件被唤醒时补报；被明确拒绝的（除 401、429 外的 4xx）当作报过。不用登录；带插件登录令牌（`Authorization: Bearer`）时关联账户。**令牌无效时当作没登录，不回答 `auth.session_expired`**（与 1.3 不同），也不看网站 Cookie。
- **输入**：`install_id`：标准格式的 UUID（36 个字，大写也认，按小写存）；`kind`：`install` / `update`；`version`：插件版本（可不带，最多 32 个字）；`browser_language`：浏览器界面语言（可不带，最多 35 个字）。
- **输出**：`{"ok": true}`。
- **处理**：
  1. `install_id` 不是标准格式的 UUID → `request.invalid`（“安装编号格式不对”，`details.field` 为 `install_id`）。
  2. 同一来源每小时超过 30 次 → `auth.rate_limited`（`details.retry_after_s`；次数照常计）。
  3. 记下这个安装编号：**同一编号只记第一次**（类型、版本、浏览器语言、国家 / 地区都以第一次为准）；版本或语言格式不对的那一项记为空，不报错。
  4. 带了有效的插件登录：这个编号还没关联账户时关联到这个账户（只认第一个），记下关联时间。
- **影响**：写 `extension_installs`、`rate_limits`。管理后台数据看板的“安装”“更新”“登录的安装”用它（F18.1b M2、M5）。不写安全记录。删除账户后这条记录保留，只是不再指向账户。
- **重复调用**：同一编号再报什么都不改（只可能补上账户关联），照常回答 200。
- **错误**：`request.invalid`（编号格式，`details.field` 为 `install_id`；其余字段由接口定义检查，`details.fields`）、`auth.rate_limited`。
- **规则出处**：F18.1b（M2、M5，PLAN-010-v1-F18.1b 第二节 2）；隐私说明第 7 段（随机编号，不含个人信息）。
- **示例**（模拟环境，`tests/test_stats_f18_1b.py::test_delete_account_keeps_anonymous_stats`）：请求 `{"browser_language": "zh-CN", "install_id": "0c286e90-23b3-4696-85b1-edc94875ace8", "kind": "install", "version": "0.2.0"}` → 200 `{"ok": true}`；错误示例（`auth.rate_limited`、`request.invalid`）见 `examples/extension.json`。
- **变更记录**：2026-11-15 按当时代码补写（PLAN-028-v2 R6）。

### 5.7 健康检查

#### `GET /health` 后端状态

- **调用方与权限**：网站（`app.tsx`，每次打开页面和回到页面时读，`simulated` 为真时显示“模拟模式”提示条）；插件弹窗（`popupState`，同样显示提示）；本机脚本（`scripts/e2e-stack.sh`、`load-stack.sh` 确认测试服务是模拟模式，`collect-evidence.sh` 存证据，`tests/real/` 下的真实检查脚本确认不是模拟模式）。不用登录。
- **输入**：无。
- **输出**：
  - `status`：总是 `ok`（能回答就说明后端和数据库都在；数据库连不上时回答错误，不是 `ok`）。
  - `simulated`：API 本身用模拟模型服务，或处理程序启动时记下自己用模拟模型服务（表 `service_modes`），任一为真就是 `true`。
  - `worker`：处理程序此刻的情况（`dashboard.worker_status`，与管理后台看板 M30、运行状态页同一判断）：`ok` 都在报到；`bad` 有处理程序超过 30 秒没报到（同一台机器上在它最后报到之后又启动了新的，算已被替换，不算异常）；`none` 一个报到记录都没有。不管哪种都回答 200。
- **影响**：无（只读）。
- **错误**：无业务错误；数据库不可用时按 1.1 回答 `service.unavailable` 或 `internal`。
- **规则出处**：ISS-029（模拟模式要标明）；ISS-181 S4 D5（处理程序状态，Q5：返回码仍是 200）。
- **示例**（模拟环境，`tests/test_iss181_s4_ops.py::test_worker_status_each_and_replaced`）：→ 200 `{"simulated": false, "status": "ok", "worker": "ok"}`（后端测试都不开模拟模型服务 `VCO_FAKE_MODEL_PROVIDER`，模型调用用测试里的假服务，所以 `simulated` 为 `false`）。
- **变更记录**：2026-11-15 按当时代码补写（PLAN-028-v2 R6）。

### 5.8 仅开发用

这两个接口只在设置 `env` 不是 `production` 时登记（`vco/api/main.py` 的 `dev_router`）。网站或管理后台地址是 https 而没设 `production` 时后端不启动（`vco/config.py`，PLAN-015-v1-A4 Q4），所以正式部署不会带这两个接口。正式环境里访问它们由框架回答 `404 {"detail": "Not Found"}`（errors.md 第一节）。接口定义文件里有它们（生成时是开发环境）。

#### `GET /dev/captcha-answer` 读图形校验码答案

- **调用方与权限**：自动测试（浏览器测试 `tests/e2e/helpers/auth.ts`、后端测试）读答案再去注册、登录。不用登录。
- **输入**：查询参数 `captcha_id`（必填）。
- **输出**：`answer`：这个校验码的答案；编号不存在时为 `null`。答案只在非正式环境生成校验码时才存（`vco/app/captcha.py`）。
- **影响**：无。
- **错误**：无业务错误（缺参数时 `request.invalid`）。
- **规则出处**：PLAN-009-v1-F04.9 Q4。
- **示例**（模拟环境，`tests/test_account.py::test_delete_account`）：查询 `captcha_id=cap_示例1` → 200 `{"answer": "<占位>"}`；正式环境的 404 示例见 `examples/dev.json`。
- **变更记录**：2026-11-15 按当时代码补写（PLAN-028-v2 R6）。

#### `GET /dev/outbox` 本机收件箱

- **调用方与权限**：网站登录页、找回密码页在开发构建（或设置了 `VITE_VCO_DEV_OUTBOX=1`）且后端能发信时显示的链接；自动测试。不用登录。
- **输入**：查询参数 `email`（必填；去掉首尾空白、按小写找）。
- **输出**：`notice`：固定一句“仅开发环境：代替真实发信”；`items`：发给这个邮箱的**最近一封**信（`subject`、`body`、`created_at`），没有时为空列表。发信方式是服务器配置文件设的“本机收件箱”（`dev_outbox`，只能由配置文件设，开发和测试用）时，后端发的信（找回密码、管理后台的告警信等）都存在这里，不真的发出。
- **影响**：无。
- **错误**：无业务错误（缺参数时 `request.invalid`）。
- **规则出处**：只显示最近一封是用户验收时的要求（代码注释，没有找到对应记录）；发信方式见 `vco/app/mailer.py`（管理后台发信设置见 [api-admin-ops.md](api-admin-ops.md) 7.7）。
- **示例**（模拟环境，`tests/test_auth_password.py::test_dev_outbox_shows_only_latest`）：查询 `email=user1@example.com` → 200 `{"items": [{"body": "second", "created_at": "2026-11-15T01:45:58.918976+09:00", "subject": "2"}], "notice": "仅开发环境：代替真实发信"}`；正式环境的 404 示例见 `examples/dev.json`。
- **变更记录**：2026-11-15 按当时代码补写（PLAN-028-v2 R6）。

### 5.9 对不上的地方与注意事项（R6）

按代码写说明书时发现的，不在本次改代码（PLAN-028-v2 第三节第 4 条）。

| # | 情况 | 影响 | 处理 |
| --- | --- | --- | --- |
| 1 | `DELETE /model-profiles/{profile_id}` 网站和插件都不调用：设置页只有“删除密钥”，没有“删除整份配置”的按钮 | 只有后端测试在用；接口照常可用 | 只记在这里 |
| 2 | 同一个账户同一种用途**第一次**保存配置时，两个请求同时到达：两边都没找到已有配置、都去新建，后一个撞上“每个账户每种用途一份”的唯一约束，回答 `internal`（500），没有改成别的提示 | 网站一次只发一个保存请求，正常使用遇不到；碰上时第一个已保存成功，再点一次就是修改 | 登记 ISS-217 ②；用户决定不改（2026-11-15） |
| 3 | `POST /extension/installs` 带了无效的插件令牌时当作没登录照常记下，不回答 `auth.session_expired` | 与 1.3 的通用规则不同；是有意的（报安装不该因为登录过期失败） | 写在接口说明里 |
| 4 | 安全记录 `profile.test` 的结果除 `ok` 外还有 `error`（测试失败）、`gone`（测试期间配置被删）、`changed`（测试期间配置变了），1.4 只列了 `ok` / `denied` / `disabled` / `limited` | 只是 1.4 的说明不全 | 1.4 已补一句 |
| 5 | 3.6 `GET /asr/self-hosted-spec` 的 `test_timeout_s`，原写“测试连接最多等几秒”，代码注释也这样写；实际是每个请求从连接到读完回答合计的等待时间（`vco/adapters/http_call.py` 的 `send` 每发一次请求套一个截止时间），整次测试另有 120 秒上限（`profile_test_total_s`）。另外 `vco/api/schemas.py` `SelfHostedAsrSpec` 的同一字段注释也是“测试连接最多等几秒”（合用文件，本段不清理） | 只是说明书和注释说法不准。网站说明页的文字是“送一段固定声音……最多等 20 秒”，指等这次回答，与代码相符，不用改 | 3.6 那一行和 `models.py` 的注释已改正；`schemas.py` 留给清理它的那一段 |
| 6 | 测试连接调用模型的整段时间（最长约 120 秒）占着一个数据库名额：数据库名额在进接口前拿、接口函数结束才还，测试连接的调用阶段在接口函数里（`vco/db.py` 的 `db_slot`）。每个后端进程默认 10 个名额，同时 10 个慢的测试连接（对方服务慢慢回）时，其他人要用数据库的请求等 10 秒后回答 `service.unavailable`。下载插件、安装包文件两个不用登录的接口每次读整个安装包算 sha256，也占名额 | 影响可用性；正是 ISS-135 要防的情况（ISS-184 加数据库名额后又出现） | 登记 ISS-214；用户决定修复（2026-11-15，选 B）。**已修**（PLAN-032-v1）：测试连接等模型回答时把名额暂时还回去，每个进程同时最多 20 个在等（5.4）；下载两个接口用户决定不处理（读加核对只要几十毫秒） |
| 7 | 测试连接调用阶段出了意外（不是模型服务的正常失败）时，已发出的调用不记费用（`profiles.py` 调用阶段的出错处理没把费用传给 `_clear_mark`）；确认过的 PLAN-015-v1-A2 异常矩阵写“已有的调用照记” | 费用记录可能漏记；只在程序没预料到的错误时发生，接口回答 `internal` | 登记 ISS-215；用户决定不改（2026-11-15） |
| 8 | 服务地址的域名里有连续两个点或某一段超过 63 个字时，保存配置回答 `internal`（500），网站显示“出了点问题，请稍后再试。”（`vco/domain/endpoints.py` 只接 `OSError`，这类写法抛的是 `UnicodeError`） | 用户手误多打一个点就会遇到，提示让人以为是服务器故障 | 登记 ISS-216；用户决定修复（2026-11-15，选 B）。**已修**（PLAN-032-v1）：回答 `profile.endpoint_invalid`，网站显示“请输入完整有效的服务地址。” |
| 9 | 另外几种少见情况：① 路径或查询参数带 `%00`（空字符）时回答 `internal`，其中 `/extension/files/{name}` 不用登录（数据库文本不能含空字符，全局情况，不只本段）；② 见第 2 条；③ 两种用途“模型名称不能相同”的检查没加锁，两种用途同时第一次保存同一个名称时都会通过；④ 删除密钥后 `tested_at` 保留，网站在“未测试”旁边显示上次测试时间 | 正常使用都遇不到或只影响显示 | 登记 ISS-217；用户决定不改（2026-11-15） |
| 10 | 架构文档（`docs/product-and-architecture.md` 接口表）写有 `PATCH /model-profiles/{id}`（替换配置），代码里没有（保存用 `POST /model-profiles` 按用途新建或修改）；`DELETE …/key`、`/model-options`、`/extension/download`、`/extension/files/{name}`、`/extension/installs`、`/health` 不在表里 | 只是文档不一致 | 用户决定按代码改正架构文档（2026-11-15）；已改 |

## 六、管理后台 · 账户与权限

代码位置：路由 `services/backend/vco/api/admin.py`（开头的来源检查、登录检查、菜单权限、Cookie，以及“公开”“登录后（不按菜单）”“权限管理”“操作记录”“用户管理”五段）；管理员登录、后台会话、角色、操作记录 `services/backend/vco/app/admin.py`；用户管理 `vco/app/admin_users.py`；菜单、账号与密码规则、系统生成的密码 `vco/domain/admin.py`。校验码与用户网站共用 `vco/app/captcha.py`，输错锁定与用户登录共用 `vco/app/login_attempts.py`（都见 2.4）。管理后台网站 `apps/admin/src`。

### 6.1 一览

| 接口 | 用途 | 调用方（管理后台网站） | 权限 |
| --- | --- | --- | --- |
| `GET /admin/rules` | 后台网站的规则：菜单、密码与账号规则、自动退出时间等 | 每次打开后台（`session.tsx`） | 不用登录 |
| `GET /admin/captcha` | 取一张图形校验码 | 登录页（`ui.tsx` 的校验码部件） | 不用登录 |
| `POST /admin/auth/login` | 登录 | 登录页 `pages/Login.tsx` | 不用登录 |
| `POST /admin/auth/logout` | 退出 | 顶部“退出”、改密码页“退出”（`session.tsx`） | 不用登录 |
| `GET /admin/me` | 当前管理员 | 每次打开后台（`session.tsx`） | 已登录（含必须改密码） |
| `POST /admin/me/password` | 改自己的密码 | 改密码页 `pages/Password.tsx` | 已登录（含必须改密码） |
| `POST /admin/me/ping` | “继续使用”：刷新最后操作时间 | 自动退出前的提示框（`session.tsx`） | 已登录 |
| `POST /admin/audit/denied` | 记一条“访问没有权限的菜单” | “没有权限”页（`pages/Shell.tsx`） | 已登录 |
| `GET /admin/admins` | 管理员列表 | 权限管理页 `pages/Perm.tsx` | 菜单 `perm` |
| `POST /admin/admins` | 新建管理员（系统生成初始密码） | 同上 | 菜单 `perm` |
| `PUT /admin/admins/{admin_id}/roles` | 改管理员的角色 | 同上 | 菜单 `perm`，只有超级管理员 |
| `POST /admin/admins/{admin_id}/reset-password` | 重置别的管理员的密码 | 同上 | 菜单 `perm`，只有超级管理员 |
| `POST /admin/admins/{admin_id}/disable` | 停用管理员 | 同上 | 菜单 `perm`，只有超级管理员 |
| `POST /admin/admins/{admin_id}/enable` | 启用管理员 | 同上 | 菜单 `perm`，只有超级管理员 |
| `GET /admin/roles` | 角色列表 | 同上 | 菜单 `perm` |
| `POST /admin/roles` | 新建角色 | 同上 | 菜单 `perm` |
| `PUT /admin/roles/{role_id}` | 修改角色 | 同上 | 菜单 `perm` |
| `DELETE /admin/roles/{role_id}` | 删除角色 | 同上 | 菜单 `perm` |
| `GET /admin/audit` | 管理员操作记录（只能看） | 操作记录页 `pages/Audit.tsx` | 菜单 `audit` |
| `GET /admin/users` | 注册用户列表 | 用户管理页 `pages/Users.tsx` | 菜单 `users` |
| `GET /admin/users/{user_id}` | 用户详情 | 同上（详情抽屉） | 菜单 `users` |
| `POST /admin/users/{user_id}/disable` | 停用用户 | 同上 | 菜单 `users` |
| `POST /admin/users/{user_id}/enable` | 启用用户 | 同上 | 菜单 `users` |
| `POST /admin/users/{user_id}/reset-password` | 重置用户的密码（系统生成） | 同上 | 菜单 `users` |

- 权限的写法、“后台登录类”错误、排队、操作记录见 6.3。本节接口都不调用模型、不建任务；只有停用用户会按 3.9 停掉他进行中的任务（发推送事件，见 6.10）。
- 管理后台网站调接口用 `apps/admin/src/api.ts`：页面里写的地址不带 `/admin`，发请求时加上；自动带页面凭证。

### 6.2 本节用到的设置与固定数字

| 设置 / 数字 | 值 | 用在哪里 |
| --- | --- | --- |
| `admin_origin`（设置） | `http://127.0.0.1:8720` | 来源检查（6.3）；是 https 时两个 Cookie 加 Secure。正式环境必须是 https，否则后端启动报错 |
| `admin_initial_password`（设置） | `admin` | 一个管理员都没有时建默认管理员用的初始密码。正式环境必须另设（不能是 `admin`、至少 8 位），否则后端启动报错 |
| `admin_password_min_len` / `admin_password_max_len`（设置） | 8 / 64 | 管理员新密码长度 |
| `admin_generated_password_len`（设置） | 12 | 新建管理员、重置管理员密码时系统生成的密码长度 |
| `user_generated_password_len`（设置） | 12 | 重置用户密码时系统生成的密码长度 |
| `admin_login_max_failures`（设置） | 5 | 同一账号从同一来源连续输错几次就锁这个来源 |
| `admin_login_lock_s`（设置） | 900 秒（15 分钟） | 锁多久 |
| `admin_login_fail_per_ip_hour`（设置） | 30 | 同一来源每小时后台登录最多输错几次（到了就先拒绝，不再看校验码和密码） |
| `admin_idle_s` / `admin_idle_warn_s`（设置） | 1800 秒（30 分钟）/ 60 秒 | 多久没操作自动退出；退出前多久提示“继续使用” |
| `admin_session_max_s`（设置） | 43200 秒（12 小时） | 后台登录从登录起最长多久，一直在操作也要重新登录 |
| `admin_audit_retention_days`（设置） | 365 | 操作记录保存多久 |
| `captcha_ttl_s` / `captcha_per_ip_hour`（设置） | 300 秒 / 120 | 校验码有效期；同一来源每小时最多取几张（与用户网站合用一个计数） |
| `stats_timezone`（设置） | `Asia/Shanghai` | 用户列表的“本月”、“最近用插件”按这里分 |
| 每页最多（`AUDIT_PAGE_MAX`，`vco/app/admin.py`） | 100 | 操作记录、用户列表的 `page_size` 上限 |
| 菜单（`MENUS`，`vco/domain/admin.py`） | 10 个，按左侧菜单顺序：`dashboard` 数据看板、`ops` 运行状态、`users` 用户管理、`content` 内容管理、`models` 模型管理、`usage` 用量与费用、`config` 配置管理、`release` 发布管理、`perm` 权限管理、`audit` 操作记录 | 角色能勾的菜单；每个后台接口属于其中一个（不用登录和“登录后不按菜单”的除外） |
| 账号规则（`ACCOUNT_RE`） | 3–32 位英文字母、数字、点、减号、下划线；不分大小写，存小写 | 新建管理员 |
| 密码规则（`password_problem`） | 只能用英文字母、数字和键盘符号（不含空格、汉字）；8–64 位；不能是 `admin`（不分大小写）；要同时有字母和数字；不能与当前密码相同 | 改自己的密码 |
| 系统生成的密码（`generate_password`） | 字母（去掉 `O`、`o`、`l`、`I`）和数字 `2`–`9`，至少一个字母和一个数字，顺序打乱 | 新建管理员、重置管理员 / 用户的密码 |
| 默认管理员 | 账号 `admin`；超级管理员角色的名称存为“超级管理员”（界面按 `is_super` 显示各语言的名称） | 后端启动时（6.3） |
| 维护清理 | 处理程序每 10 分钟一次 | 清理过期的输错记录、后台登录、操作记录（6.3） |

### 6.3 管理后台的通用约定

**管理员和用户完全分开**（PLAN-010-v1 D1）：管理员存在 `admin_*` 表里，用户网站的 Cookie、插件令牌都进不了后台接口（带用户网站的 Cookie 调后台接口回答 `admin.session_expired`）；后台的 Cookie 也进不了用户接口。

**来源检查（每个后台接口都做，包括不用登录的）**：请求头 `Origin` 必须与设置 `admin_origin` 逐字相同；没有 `Origin` 时看 `Referer` 的“协议://主机[:端口]”；两个都没有也算不对。不对 → `request.csrf_failed`。所以不经浏览器调用后台接口也要带这个头。开发时用户网站和后台都在 127.0.0.1，浏览器会把后台 Cookie 一起带给用户网站发出的请求，靠这一条挡住。

**后台登录**：

| Cookie | 内容 | 设置 |
| --- | --- | --- |
| `vco_admin_session` | 登录令牌（后端只存摘要） | 网页脚本读不到；路径 `/api/v1/admin`；SameSite=Strict；`admin_origin` 是 https 时加 Secure；不设有效期（关掉浏览器就没有了） |
| `vco_admin_csrf` | 页面凭证（后端只存摘要） | 网页脚本能读；路径 `/`（后台网站的页面要读到它）；其余同上 |

- 每个要登录的请求按顺序检查：没带 Cookie、登录不存在或已作废 → `admin.session_expired`；距上次操作超过 `admin_idle_s` → 当场作废（原因 `idle`，先提交），回答 `admin.session_expired`，`details.reason` 为 `idle`；从登录起超过 `admin_session_max_s` → 当场作废（原因 `max_age`，先提交），回答 `admin.session_expired`（不带 `reason`）；管理员已不存在或已停用 → `admin.session_expired`。
- 通过后刷新这份登录的“最后操作时间”，在单独的短事务里立即提交：不随请求撤回，后面的检查不过、请求出错也算一次操作。后台网站定时自动发的 GET 请求带 `x-vco-background: 1`，照样检查，但**不**刷新最后操作时间（运行状态页自动刷新、提示条查告警，不然页面开着就永远不会自动退出；ISS-181 S4 修订 4）；不是 GET 的请求带这个头不起作用。
- 修改类请求（POST、PUT、PATCH、DELETE）还要带请求头 `x-vco-csrf`，值等于 Cookie `vco_admin_csrf`，没带或不对 → `request.csrf_failed`。登录、退出两个接口不检查（只做来源检查）。
- 管理员能用的菜单 = 他全部角色的菜单合起来（有超级管理员角色就是全部菜单），**每个请求都从数据库重新算**，改了角色、改了角色的菜单，下一个请求就按新的判断，不用重新登录。

**每个接口的权限写法**（按下表从上到下依次检查；这些都通过后才检查请求内容（`request.invalid`）和业务规则。例外：请求头 `Content-Type` 是 JSON 而请求体不是合法的 JSON 时，最先回答 `request.invalid`（在来源检查之前）；不带 `Content-Type` 或是别的类型时，照常在这些检查之后回答 `request.invalid`）：

| 写法 | 要求 | 不满足时 |
| --- | --- | --- |
| 不用登录 | 只做来源检查 | `request.csrf_failed` |
| 已登录（含必须改密码） | 来源；后台登录有效；修改类请求带对页面凭证 | `request.csrf_failed`、`admin.session_expired` |
| 已登录 | 同上，并且不是“必须先改密码” | `admin.password_change_required` |
| 菜单 X | 同上，并且能用菜单 X | `admin.forbidden`（`details.menu` 是菜单名），同时记一条操作记录 `access_denied`（对象 `menu`，结果 `denied`），**先单独提交** |

- “必须先改密码”：默认管理员首次登录、新建的管理员首次登录、被重置密码之后。这时只能用 `/admin/me`、`/admin/me/password`、退出（以及不用登录的几个）。
- 下面各接口“错误”一行写的“后台登录类”，就是上表里按这个接口的权限会出现的那几个码。

**后台网站怎么处理**（`apps/admin/src/session.tsx`）：
- 打开后台时同时读 `/admin/rules` 和 `/admin/me`，两个都有结果后才显示页面；`/admin/me` 失败就当没登录，到登录页。
- 登录状态下任何请求回答 `admin.session_expired`：回登录页；`reason` 是 `idle` 时说明“太久没操作，已自动退出”，其余说明“登录已失效，请重新登录。”（改密码让别处退出、满 12 小时、被重置、被停用；PLAN-015-v1-C2，用户 2026-11-02 选 1A）。
- 自动退出：网站记最后一次收到了回答的后台请求的时间（同一浏览器的各个页签共用，存在本机；定时自动请求、断网时没送到的不算）。这比服务器算得宽：`service.unavailable`、来源不对、登录检查之前就回答的 `request.invalid` 网站也算，服务器只在登录检查通过后才刷新；所以服务器可能先判超时，下一个请求回答 `idle`，网站照样显示超时说明。距它 `idle_s − idle_warn_s` 秒时弹出提示，点“继续使用”调 `/admin/me/ping`；到 `idle_s` 秒回登录页并说明超时，**不调退出接口**（服务器按同样的时间判断；免得一个闲着的页签把别的页签正在用的登录退掉）。

**权限管理的写操作要排队**（`_perm_gate`；新建管理员、改角色、重置密码、停用、启用，新建、修改、删除角色）：先锁住超级管理员角色那一行，一个一个做，提交后才放开；轮到以后按数据库最新状态再确认一次调用者：已被停用、这份登录已作废（排队期间被重置了密码）→ `admin.session_expired`；已没有菜单 `perm` → 同上表的 `admin.forbidden`（记录并先提交）；再按最新状态判断他是不是超级管理员。所以两个管理员同时修改权限时，后一个看到的是前一个提交后的结果（ISS-134）。

**超级管理员和普通管理员能做什么**（PLAN-015-v1-A1）：

| 操作 | 超级管理员 | 有菜单 `perm` 的普通管理员 |
| --- | --- | --- |
| 看管理员、角色列表 | 能 | 能 |
| 新建管理员 | 能 | 只能选不带超级管理员的角色，并且所选角色的菜单都是自己有的；建完以后不能再管这个账号（C1） |
| 改已有管理员的角色、重置密码、停用、启用 | 能（对自己的限制见下两行） | 都不能（`admin.super_only`），对象是别人时是谁都一样（C1）；对自己停用、重置见下一行 |
| 去掉自己的超级管理员角色 | 不能（`admin.self_super`） | — |
| 停用自己、在列表里重置自己的密码 | 不能（`admin.self_disable`、`admin.self_reset`）；自己改密码只走 `/admin/me/password`（C4 第二方案；网站上只有必须先改密码时才能打开改密码页，见 6.11 第 5 条） | 同左（在排队之前就检查，先于 `admin.super_only`） |
| 新建角色 | 能 | 只能勾自己有的菜单 |
| 修改角色 | 能，超级管理员角色除外（`admin.role_locked`） | 只能改没人在用的角色（自己持有的也不行，C3），改前、改后的菜单都要是自己有的 |
| 删除角色 | 能，超级管理员角色、有人在用的除外（`admin.role_locked`、`admin.role_in_use`） | 没人在用、菜单都是自己有的（C5） |

被拒绝为 `admin.super_only`、`admin.out_of_scope`、`admin.self_super` 时：撤回这次请求还没提交的改动，只提交一条操作记录（动作就是这次的操作，结果 `denied_super` / `denied_scope` / `denied_self`，对象名称按编号查出），再回答错误；结果值见 C6；这条记录写不进去时回答 `internal`，被拒绝的操作同样没有发生（C7）。`admin.self_disable`、`admin.self_reset`、`admin.role_in_use`、`admin.role_taken`、`admin.role_locked`、`admin.account_taken`、`admin.conflict`、`admin.last_super`、`not_found`、排队后才发现的 `admin.session_expired` 和格式错误不记录（整个请求撤回）。

**操作记录**（`admin_audit_log`，只追加，没有修改、删除的接口；D15）：每条有时间、管理员编号和账号（账号另存一份，管理员以后停用了也看得懂）、动作、对象类型 / 编号 / 名称（编号最多 64 字、名称最多 200 字，超出的截掉）、结果。**不记任何密码**。本节写入的：

| 动作 | 什么时候 | 对象 | 结果 |
| --- | --- | --- | --- |
| `login` | 登录成功 | — | `ok` |
| `login_failed` | 已有的账号密码不对，或密码对但已停用（账号不存在不记，免得把输进账号框的密码写进记录） | — | `failed` |
| `logout` | 退出 | — | `ok` |
| `password_change` | 改自己的密码 | `admin`：自己 | `ok` |
| `access_denied` | 没有菜单的权限：接口拒绝，或后台网站打开了没有权限的菜单页 | `menu`：菜单名 | `denied` |
| `admin_create`、`admin_roles`、`admin_reset_password`、`admin_disable`、`admin_enable` | 管理员的各项操作 | `admin`：编号、账号 | `ok`，或被拒绝的三种 |
| `role_save`（新建和修改都记这个）、`role_delete` | 角色 | `role`：编号、名称 | 同上 |
| `user_disable`、`user_enable`、`user_reset_password` | 用户管理 | `user`：编号、邮箱 | `ok` |

管理后台其余菜单写入的动作见 [api-admin-ops.md](api-admin-ops.md) 7.3、7.4、7.6、7.7、7.9 各节的操作记录表。

服务器上的超级管理员恢复命令（[modules.md](modules.md) 1.17，不经网络接口）也写 `admin_reset_password`、`admin_enable`：管理员编号为空、账号为空字符串（后台网站显示“—”）。

**默认管理员**：后端服务每次启动时（`ensure_bootstrap`，用数据库锁保证多个进程同时启动也只建一份）：没有超级管理员角色就建一个；一个管理员都没有就建账号 `admin`、给超级管理员角色，密码用设置 `admin_initial_password`，首次登录必须改（D3、Q3）。

**定时清理**（处理程序的维护清理，`admin.purge`）：删掉 1 天没更新、没在锁定中的输错记录；删掉作废超过 30 天、或 30 天没用过的后台登录；删掉保存期（`admin_audit_retention_days`）以外的操作记录。先删输错记录再删登录，与重置密码的加锁顺序相同（ISS-153）。

### 6.4 共用的回答：当前管理员、管理员、角色

**当前管理员**（`AdminMe`；`/admin/me`、登录、改密码都回答 `{"admin": …}`）：

| 字段 | 含义 |
| --- | --- |
| `id` | 管理员编号（`adm_` 开头） |
| `account` | 账号（小写） |
| `display_name` | 名字（没填为空） |
| `roles` | 角色：`id`、`name`、`is_super`；超级管理员角色在前，其余按建立先后 |
| `menus` | 现在能用的菜单，按菜单顺序（6.2） |
| `must_change_password` | 是不是必须先改密码 |

**管理员**（`AdminOut`；列表的每一项，新建、改角色、重置、停用、启用的回答）：`id`、`account`、`display_name`、`roles`（同上）、`disabled`（已停用）、`must_change_password`、`last_login_at`（从没登录过为空）、`created_at`、`version`（每次改动 +1；改角色、重置、停用、启用都要带上看到的版本号，对不上回答 `admin.conflict`）。

**角色**（`RoleOut`；列表的每一项，新建、修改的回答）：`id`（`rol_` 开头）、`name`、`is_super`、`menus`（超级管理员角色总是全部菜单；其余按菜单顺序）、`admins`（在用这个角色的管理员账号，含已停用的，按账号排）、`version`、`created_at`。

### 6.5 规则、校验码、登录、退出

#### `GET /admin/rules` 后台网站的规则

- **调用方与权限**：后台网站每次打开（`session.tsx`）。网站用它做即时提示（密码规则、账号格式）、自动退出计时、登录页底部“连续输错几次锁定几分钟”、操作记录页“保存几年”。不用登录（只做来源检查）；不用数据库。
- **输入**：无。
- **输出**：`menus`（全部菜单，按顺序）、`password_min_len`、`password_max_len`、`password_pattern`（允许的字符，正则）、`password_forbidden`（不能用的密码，不分大小写）、`account_pattern`（账号格式，正则，按小写检查）、`login_max_failures`、`login_lock_minutes`（`admin_login_lock_s` 除以 60 取整）、`idle_s`、`idle_warn_s`、`audit_retention_days`。都来自 6.2 的设置和 `vco/domain/admin.py` 的规则（一处定义，网站不另写一份；后端提交时再检查一遍）。
- **影响**：无。
- **错误**：`request.csrf_failed`。
- **规则出处**：F18.1（PLAN-010-v1-F18.1）。
- **示例**（模拟环境，`tests/test_admin_auth.py::test_rules_endpoint`）：→ 200 `{"account_pattern": "^[a-z0-9._-]{3,32}$", "audit_retention_days": 365, "idle_s": 1800, "idle_warn_s": 60, "login_lock_minutes": 15, "login_max_failures": 5, "menus": ["dashboard", "ops", …], "password_forbidden": "admin", "password_max_len": 64, "password_min_len": 8, "password_pattern": "^[\\x21-\\x7e]+$"}`（`menus` 共 10 项）；错误示例（`request.csrf_failed`）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R7）。

#### `GET /admin/captcha` 取一张图形校验码

- **调用方与权限**：后台登录页（`ui.tsx` 的校验码部件：打开页面时取一张；点“换一张”、登录失败后再取）。不用登录。
- **输入**：无。
- **输出与处理**：与 `GET /auth/captcha`（2.4）是同一段代码（`captcha.create`）：`captcha_id`、`image`；5 分钟有效，每张只能核对一次。同一来源每小时最多取 `captcha_per_ip_hour` 张，**与用户网站取校验码合用一个计数**。开发、测试环境可用 `GET /dev/captcha-answer` 读答案（5.8）。
- **影响**：写 `captchas`；`rate_limits` 计数。
- **错误**：`auth.rate_limited`（`details.retry_after_s`）、`request.csrf_failed`。
- **规则出处**：F18.1；PLAN-009-v1 Q6（校验码）。
- **示例**（模拟环境，`tests/test_admin_auth.py::test_admin_cookie_cannot_reach_user_api`）：→ 200 `{"captcha_id": "cap_示例1", "image": "<省略>"}`；示例库里没有错误示例。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R7）。

#### `POST /admin/auth/login` 登录

- **调用方与权限**：后台登录页。不用登录（只做来源检查，不检查页面凭证）。
- **输入**：`account`（1–64 字）、`password`（1–128 字）、`captcha_id`、`captcha_answer`。
- **输出**：`admin`（当前管理员，6.4）。同时设两个 Cookie（6.3）。必须先改密码的管理员也照样登录成功，`admin.must_change_password` 为 `true`，网站带去改密码页；这份登录改密码之前只能用 `/admin/me`、改密码、退出。
- **处理顺序**（照用户密码登录 2.4 的做法）：
  1. 账号去掉首尾空白、转小写，为空 → `request.invalid`（不带 `field`）。
  2. 这个来源本小时后台登录输错次数已到 `admin_login_fail_per_ip_hour` → `auth.rate_limited`（`retry_after_s`）。这一步只看不计；与用户登录的计数分开。
  3. 核对校验码 → `auth.captcha_invalid` / `auth.captcha_expired`（校验码作废，先提交）。校验码错不算输错。
  4. 这个账号从这个来源正被锁定 → `admin.login_locked`（`retry_after_s`、`minutes`），不核对密码。
  5. 核对密码。账号不存在和密码不对同样处理、同样耗时、同样计数。密码对时锁住这个管理员再读一次，密码在核对之后刚被改过（被重置、自己改了）也按不对处理（ISS-152）。不对：已有的账号记操作记录 `login_failed`；这个账号在这个来源的输错次数 +1、这个来源本小时的输错次数 +1；连续输错到 `admin_login_max_failures` 次时锁这个来源 `admin_login_lock_s` 秒、次数清零，回答 `admin.login_locked`，否则回答 `admin.bad_credentials`。都先提交。
  6. 密码正确：清掉这个账号在这个来源的输错次数。已停用 → 操作记录 `login_failed`，提交后回答 `admin.disabled`（只有密码正确才这样说）。
  7. 记最后登录时间，新建一份后台登录，操作记录 `login`。同一个管理员可以同时有几份登录，别处的不退出。
- **锁定按“账号 + 来源”**：只锁这个来源，从别的地方照常能登录（PLAN-015-v1-C2 Q1）。
- **同时发生时**：同一账号、同一来源同时到达的登录排队，一个一个判断。与重置这个管理员的密码同时发生时（见第 5 步）：重置先提交，这里读到新密码、登录失败；这里先锁住，重置排在后面，提交后连这次新建的登录一起作废。
- **影响**：校验码作废（`captchas`）；写 `admin_sessions`、`admin_users.last_login_at`、`admin_login_failures`；输错时 `rate_limits` 计数；操作记录。
- **后台网站**（`pages/Login.tsx`）：校验码错只在校验码旁提示并换一张；网络断了、`service.unavailable`、`internal` 时提示网络问题，已填的保留；其余错误清空密码、换一张校验码。
- **错误**：`request.invalid`、`auth.rate_limited`、`auth.captcha_invalid`、`auth.captcha_expired`、`admin.login_locked`、`admin.bad_credentials`、`admin.disabled`、`request.csrf_failed`。
- **规则出处**：F18.1；PLAN-015-v1-C2 Q1；ISS-152。
- **示例**（模拟环境，`tests/test_admin_users.py::test_users_menu_alone_is_enough`）：请求 `{"account": "ops", "captcha_answer": "<占位>", "captcha_id": "cap_示例1", "password": "<占位>"}` → 200 `{"admin": {"account": "ops", "display_name": "ops", "id": "adm_示例2", "menus": ["users"], "must_change_password": true, "roles": [{"id": "rol_示例3", "is_super": false, "name": "运营"}]}}`；错误示例（`admin.bad_credentials`、`admin.disabled`、`admin.login_locked`、`auth.captcha_invalid`、`auth.rate_limited`）见 `examples/admin.json`；`auth.captcha_expired`、`request.invalid` 示例库里没有。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R7）。

#### `POST /admin/auth/logout` 退出

- **调用方与权限**：顶部“退出”、改密码页“退出”（`session.tsx` 的 `logout`：请求失败也照样回登录页）。不用登录（只做来源检查，不检查页面凭证）。
- **输入**：无（看 Cookie）。
- **输出**：`{"ok": true}`；同时删掉两个 Cookie。
- **处理**：带了后台登录 Cookie、这份登录还没作废：作废它（原因 `logout`；超过 30 分钟没操作、还没被当场作废的也是这样），操作记录 `logout`。没带、不认识、已作废：什么都不改。这个管理员别处的登录不退出。
- **影响**：改 `admin_sessions`；操作记录。
- **重复调用**：照常回答成功，第二次什么都不改。
- **错误**：`request.csrf_failed`。
- **规则出处**：F18.1。
- **示例**（模拟环境，`tests/test_admin_auth.py::test_logout`）：→ 200 `{"ok": true}`；示例库里没有错误示例。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R7）。

### 6.6 自己的账户

#### `GET /admin/me` 当前管理员

- **调用方与权限**：后台网站每次打开（`session.tsx`），据此决定去登录页、改密码页还是菜单页，左侧显示哪些菜单。已登录（含必须改密码）。
- **输入**：无。
- **输出**：`admin`（6.4）。
- **影响**：刷新最后操作时间（6.3）。
- **错误**：后台登录类。
- **规则出处**：F18.1。
- **示例**（模拟环境，`tests/test_iss134.py::test_repro_combined_calls_never_exceed_scope`）：→ 200 `{"admin": {"account": "newa", "display_name": "", "id": "adm_示例1", "menus": ["users"], "must_change_password": false, "roles": [{"id": "rol_示例2", "is_super": false, "name": "mine"}]}}`；错误示例（`admin.session_expired`、`request.csrf_failed`）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R7）。

#### `POST /admin/me/password` 改自己的密码

- **调用方与权限**：改密码页（网站上只有必须先改密码时才能打开这一页：首次登录、被重置之后）。已登录（含必须改密码）。
- **输入**：`current_password`、`new_password`（各 1–128 字）。
- **输出**：`admin`（6.4），`must_change_password` 为 `false`。
- **处理**：
  1. 锁住自己的管理员行再读一次，并看这份登录还在不在：排队期间被停用、被重置了密码（登录全部作废）→ `admin.session_expired`（ISS-151；C2 审查低-5）。
  2. 当前密码不对 → `request.invalid`（`details.field` 为 `current_password`，`reason` 为 `wrong`）。不计输错次数、不锁定、不记操作记录（6.11 第 1 条）。
  3. 新密码按顺序检查（`password_problem`，后台网站按同样的顺序即时提示）：字符（`chars`）→ 长度（`length`）→ 不能是 `admin`（`admin`）→ 同时有字母和数字（`mix`）→ 不能与当前密码相同（`same`），规则见 6.2；不过 → `request.invalid`（`details.field` 为 `new_password`，`reason` 是括号里的值）。
  4. 保存新密码，清掉“必须改密码”，版本号 +1；这个管理员**别处**的后台登录全部作废（原因 `password_change`），当前这一份保留（PLAN-015-v1-C2 Q4）；操作记录 `password_change`。
- **影响**：写 `admin_users`，改 `admin_sessions`；操作记录。
- **重复调用**：每次都要核对当前密码；改成功后再用旧密码当“当前密码”回答 `request.invalid`。
- **错误**：`request.invalid`、后台登录类。
- **规则出处**：F18.1（PLAN-010-v1 Q4：新密码不能是 admin）；PLAN-015-v1-C2 Q4；ISS-151。
- **示例**（模拟环境，`tests/test_admin_users.py::test_users_menu_alone_is_enough`）：请求 `{"current_password": "<占位>", "new_password": "<占位>"}` → 200 `{"admin": {"account": "ops", "display_name": "ops", "id": "adm_示例1", "menus": ["users"], "must_change_password": false, "roles": [{"id": "rol_示例2", "is_super": false, "name": "运营"}]}}`；错误示例（`admin.session_expired`：排队期间被停用；`request.invalid`：`reason` 为 `mix`）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R7）。

#### `POST /admin/me/ping` 继续使用

- **调用方与权限**：自动退出前弹出的提示框里点“继续使用”（`session.tsx` 的 `IdleWatch`）。已登录。
- **输入**：无。
- **输出**：`{"ok": true}`。
- **处理**：检查登录时已经刷新了最后操作时间（6.3），接口本身什么都不做。
- **影响**：刷新 `admin_sessions.last_used_at`。
- **重复调用**：随便调。
- **错误**：后台登录类（含 `admin.password_change_required`，6.11 第 3 条）。
- **规则出处**：F18.1（PLAN-010-v1 Q5：30 分钟不操作自动退出）。
- **示例**（模拟环境，`tests/test_admin_auth.py::test_idle_timeout`）：→ 200 `{"ok": true}`；错误示例（`admin.password_change_required`）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R7）。

#### `POST /admin/audit/denied` 记一条“访问没有权限的菜单”

- **调用方与权限**：后台网站地址里的菜单当前管理员没有权限时，显示“没有权限”页（`pages/Shell.tsx` 的 `Denied`），每打开一次记一条（失败不提示）。已登录。
- **输入**：`menu`：菜单名（长度不限）。
- **输出**：`{"ok": true}`（记没记都一样）。
- **处理**：菜单名存在、当前管理员确实没有这个菜单 → 操作记录 `access_denied`（对象 `menu`，结果 `denied`），随这次请求提交。其实有这个菜单、或菜单名不存在 → 什么都不记。
- **影响**：操作记录。
- **重复调用**：每调一次再记一条。
- **错误**：`request.invalid`（没有 `menu`）、后台登录类。
- **规则出处**：F18.1（A3 外框，PROTO-002-v3）。
- **示例**（模拟环境，`tests/test_admin_cross.py::test_signed_in_routes_work_for_every_role`）：请求 `{"menu": "perm"}` → 200 `{"ok": true}`；示例库里没有错误示例。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R7）。

### 6.7 权限管理 · 管理员

#### `GET /admin/admins` 管理员列表

- **调用方与权限**：权限管理页（和 `GET /admin/roles` 同时读）。菜单 `perm`。
- **输入**：无。
- **输出**：`items`：全部管理员（含已停用的），按建立先后、再按账号排，每项见 6.4。
- **影响**：无。
- **错误**：后台登录类。
- **规则出处**：F18.1（A11）。
- **示例**（模拟环境，`tests/test_admin_auth.py::test_first_login_must_change_password`）：→ 200 `{"items": [{"account": "admin", "created_at": "2026-11-15T01:40:24.983220+09:00", "disabled": false, "display_name": "", "id": "adm_示例1", "last_login_at": "2026-11-15T01:40:25.167114+09:00", "must_change_password": false, "roles": [{"id": "rol_示例2", "is_super": true, "name": "超级管理员"}], "version": 2}]}`；错误示例（`admin.forbidden`、`admin.password_change_required`、`admin.session_expired`）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R7）。

#### `POST /admin/admins` 新建管理员

- **调用方与权限**：权限管理页“新建管理员”。菜单 `perm`（普通管理员能做的范围见 6.3）。
- **输入**：`account`（1–64 字）、`display_name`（可不填，最多 64 字，去掉首尾空白保存）、`role_ids`（最多 50 个）。
- **输出**：`admin`（6.4）和 `password`：系统生成的初始密码，**只在这一次回答里出现**（不写日志、不进操作记录），网站弹窗显示一次、可复制。网站输入框比接口限得严：账号最多 32 字、名字最多 40 字。
- **处理**：
  1. 账号去掉首尾空白、转小写后要符合账号规则（6.2），否则 `request.invalid`（`field: "account"`）。
  2. 生成初始密码并算好摘要（在排队之前做，不占锁）。
  3. 排队并确认调用者（6.3）。
  4. 角色（去掉重复）：一个都没选 → `request.invalid`（`field: "role_ids"`，“至少选一个角色”）；有不存在的 → `request.invalid`（`field: "role_ids"`，“角色不存在”）。所选角色加锁，同时有人删除角色时排队。
  5. 选了超级管理员角色而调用者不是超级管理员 → `admin.super_only`；所选角色的菜单有调用者没有的 → `admin.out_of_scope`（都记录被拒绝并先提交，6.3）。
  6. 账号已存在 → `admin.account_taken`。
  7. 建管理员（必须先改密码），写角色；操作记录 `admin_create`。
- **影响**：写 `admin_users`、`admin_user_roles`；操作记录。
- **重复调用**：第二次 `admin.account_taken`。
- **错误**：`request.invalid`、`admin.super_only`、`admin.out_of_scope`、`admin.account_taken`、后台登录类（排队期间被停用、被重置时 `admin.session_expired`；排队期间被去掉菜单 `perm` 时 `admin.forbidden`）。
- **规则出处**：F18.1（A11）；PLAN-015-v1-A1 C1；ISS-134。
- **示例**（模拟环境，`tests/test_iss134.py::test_repro_every_perm_write_queues_and_still_works`）：请求 `{"account": "qnew", "display_name": "", "role_ids": ["rol_示例1"]}` → 200 `{"admin": {"account": "qnew", "created_at": "2026-11-15T01:56:07.588610+09:00", "disabled": false, "display_name": "", "id": "adm_示例2", "last_login_at": null, "must_change_password": true, "roles": [{"id": "rol_示例1", "is_super": false, "name": "usr"}], "version": 1}, "password": "<占位>"}`；错误示例（`admin.account_taken`、`admin.forbidden`、`admin.out_of_scope`、`admin.session_expired`、`admin.super_only`、`request.invalid`）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R7）。

#### `PUT /admin/admins/{admin_id}/roles` 改管理员的角色

- **调用方与权限**：权限管理页“改角色”。菜单 `perm`，只有超级管理员。
- **输入**：路径里的管理员编号；`role_ids`（最多 50 个）、`version`（看到的版本号）。
- **输出**：改后的管理员（6.4）。
- **处理**：
  1. 排队并确认调用者（6.3）。
  2. 改的是自己、自己是超级管理员、新角色里没有超级管理员 → `admin.self_super`（记录 `denied_self`）。
  3. 调用者不是超级管理员 → `admin.super_only`（记录 `denied_super`；对象是谁、存不存在都一样）。
  4. 锁住对象：不存在 → `not_found`；版本号不对 → `admin.conflict`。
  5. 检查角色，同新建第 4 步。
  6. 换成新角色，版本号 +1；这会让系统里没有能用的超级管理员时 → `admin.last_super`（按上面的规则正常走不到，是保底）。操作记录 `admin_roles`。
- **影响**：写 `admin_user_roles`、`admin_users.version`；操作记录。对方的登录不作废，下一个请求起按新角色判断。已停用的管理员也能改。
- **重复调用**：用同一个版本号第二次 → `admin.conflict`。
- **错误**：`admin.self_super`、`admin.super_only`、`not_found`、`admin.conflict`、`request.invalid`、`admin.last_super`、后台登录类。
- **规则出处**：F18.1（A11）；PLAN-015-v1-A1 C1、C2；ISS-134。
- **示例**（模拟环境，`tests/test_iss134.py::test_keep_super_manages_disabled_admins`）：请求 `{"role_ids": ["rol_示例2"], "version": 2}` → 200 `{"account": "dsup", "created_at": "2026-11-15T01:56:12.669219+09:00", "disabled": true, "display_name": "dsup", "id": "adm_示例1", "last_login_at": null, "must_change_password": true, "roles": [{"id": "rol_示例2", "is_super": false, "name": "usr"}], "version": 3}`（改一个已停用的管理员）；错误示例（`admin.conflict`、`admin.forbidden`、`admin.self_super`、`admin.session_expired`、`admin.super_only`、`request.invalid`）见 `examples/admin.json`；`admin.last_super` 示例库里没有。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R7）。

#### `POST /admin/admins/{admin_id}/reset-password` 重置别的管理员的密码

- **调用方与权限**：权限管理页“重置密码”。菜单 `perm`，只有超级管理员。
- **输入**：路径里的管理员编号；`version`。
- **输出**：`admin`（6.4）和 `password`：新密码，只在这一次回答里出现（不写日志、不进操作记录）。
- **处理**：
  1. 对象是自己 → `admin.self_reset`（不记录；自己改密码走 `/admin/me/password`，PLAN-015-v1-A1 C4 第二方案）。
  2. 生成新密码并算好摘要（在排队之前）。
  3. 排队并确认调用者；不是超级管理员 → `admin.super_only`（记录）。
  4. 对象不存在 → `not_found`。
  5. 删掉这个账号在所有来源的输错记录（解除锁定）；锁住对象，版本号不对 → `admin.conflict`。
  6. 对方的后台登录全部作废（原因 `password_reset`）；换成新密码、标记必须先改密码，版本号 +1；操作记录 `admin_reset_password`。
- **同时发生时**：加锁顺序与登录、维护清理一致（先输错记录、再管理员、最后登录），不会互等（ISS-152、ISS-153）；与同时进行的登录谁先谁后见 6.5 登录。
- **影响**：写 `admin_users`，改 `admin_sessions`，删 `admin_login_failures`；操作记录。已停用的照样能重置，仍是停用。
- **重复调用**：用同一个版本号第二次 → `admin.conflict`；每次成功都换一个新密码。
- **错误**：`admin.self_reset`、`admin.super_only`、`not_found`、`admin.conflict`、`request.invalid`、`internal`（被拒绝的那条记录写不进去，6.3）、后台登录类。
- **规则出处**：F18.1（A11）；PLAN-015-v1-A1 C1、C4；ISS-152、ISS-153。
- **示例**（模拟环境，`tests/test_admin_auth.py::test_passwords_never_stored_or_logged`）：请求 `{"version": 1}` → 200 `{"admin": {"account": "ops01", "created_at": "2026-11-15T01:40:31.682488+09:00", "disabled": false, "display_name": "", "id": "adm_示例1", "last_login_at": null, "must_change_password": true, "roles": [{"id": "rol_示例2", "is_super": true, "name": "超级管理员"}], "version": 2}, "password": "<占位>"}`；错误示例（`admin.conflict`、`admin.forbidden`、`admin.self_reset`、`admin.session_expired`、`admin.super_only`、`internal`、`request.invalid`）见 `examples/admin.json`；`not_found` 示例库里没有。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R7）；2026-12-14 “错误”补上 `request.invalid`（没带 `version` 时回答；ISS-244，PLAN-042-v1）。

#### `POST /admin/admins/{admin_id}/disable` 停用管理员

- **调用方与权限**：权限管理页“停用”（先弹确认框；对自己网站直接提示不能停用、不发请求）。菜单 `perm`，只有超级管理员。
- **输入**：路径里的管理员编号；`version`。
- **输出**：停用后的管理员（6.4），`disabled` 为 `true`。
- **处理**：
  1. 对象是自己 → `admin.self_disable`（不记录）。
  2. 排队并确认调用者；不是超级管理员 → `admin.super_only`（记录）。
  3. 锁住对象：不存在 → `not_found`；版本号不对 → `admin.conflict`。
  4. 记停用时间（已停用的再停用一次，停用时间改成这一次的），版本号 +1；对方的后台登录全部作废（原因 `disabled`）；这会让系统里没有能用的超级管理员时 → `admin.last_super`（正常走不到）。操作记录 `admin_disable`。
- **停用后**：对方用正确的密码登录回答 `admin.disabled`；正在用的后台页面下一个请求回答 `admin.session_expired`。
- **影响**：写 `admin_users`，改 `admin_sessions`；操作记录。
- **重复调用**：用同一个版本号第二次 → `admin.conflict`。
- **错误**：`admin.self_disable`、`admin.super_only`、`not_found`、`admin.conflict`、`admin.last_super`、`request.invalid`、后台登录类。
- **规则出处**：F18.1（A11：不能停用自己，停用立刻退出）；PLAN-015-v1-A1 C1。
- **示例**（模拟环境，`tests/test_iss134.py::test_keep_existing_refusals_unchanged`）：请求 `{"version": 1}` → 200 `{"account": "dis1", "created_at": "2026-11-15T01:56:11.397260+09:00", "disabled": true, "display_name": "dis1", "id": "adm_示例1", "last_login_at": null, "must_change_password": true, "roles": [{"id": "rol_示例2", "is_super": false, "name": "usr"}], "version": 2}`；错误示例（`admin.conflict`、`admin.forbidden`、`admin.self_disable`、`admin.session_expired`、`admin.super_only`、`not_found`、`request.invalid`）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R7）。

#### `POST /admin/admins/{admin_id}/enable` 启用管理员

- **调用方与权限**：权限管理页“启用”（不弹确认框）。菜单 `perm`，只有超级管理员。
- **输入**：路径里的管理员编号；`version`。
- **输出**：启用后的管理员（6.4）。
- **处理**：排队并确认调用者；不是超级管理员 → `admin.super_only`（记录）；锁住对象：不存在 → `not_found`，版本号不对 → `admin.conflict`；清掉停用时间，版本号 +1；操作记录 `admin_enable`。“必须先改密码”不变；停用时作废的登录不恢复，对方要重新登录。
- **影响**：写 `admin_users`；操作记录。
- **重复调用**：已启用的再启用也成功（版本号 +1、再记一条）；用同一个版本号第二次 → `admin.conflict`。
- **错误**：`admin.super_only`、`not_found`、`admin.conflict`、`request.invalid`、后台登录类。
- **规则出处**：F18.1（A11）；PLAN-015-v1-A1 C1。
- **示例**（模拟环境，`tests/test_iss134.py::test_repro_every_perm_write_queues_and_still_works`）：请求 `{"version": 2}` → 200 `{"account": "dis1", "created_at": "2026-11-15T01:56:07.466086+09:00", "disabled": false, "display_name": "dis1", "id": "adm_示例1", "last_login_at": null, "must_change_password": true, "roles": [{"id": "rol_示例2", "is_super": false, "name": "usr"}], "version": 3}`；错误示例（`admin.forbidden`、`admin.session_expired`、`admin.super_only`、`request.invalid`）见 `examples/admin.json`；`not_found`、`admin.conflict` 示例库里没有。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R7）。

### 6.8 权限管理 · 角色

#### `GET /admin/roles` 角色列表

- **调用方与权限**：权限管理页（和 `GET /admin/admins` 同时读）。菜单 `perm`。
- **输入**：无。
- **输出**：`items`：全部角色，超级管理员角色在前，其余按建立先后，每项见 6.4。
- **影响**：无。
- **错误**：后台登录类。
- **规则出处**：F18.1（A12）。
- **示例**（模拟环境，`tests/test_admin_auth.py::test_disabled_admin_message_only_with_right_password`）：→ 200 `{"items": [{"admins": ["admin"], "created_at": "2026-11-15T01:40:27.964855+09:00", "id": "rol_示例1", "is_super": true, "menus": ["dashboard", "ops", …], "name": "超级管理员", "version": 1}]}`（`menus` 共 10 项）；错误示例（`admin.forbidden`、`admin.session_expired`）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R7）。

#### `POST /admin/roles` 新建角色

- **调用方与权限**：权限管理页“新建角色”。菜单 `perm`（普通管理员只能勾自己有的菜单）。
- **输入**：`name`（1–64 字）、`menus`（最多 20 个）。
- **输出**：新角色（6.4），`admins` 为空。
- **处理**：
  1. 名称去掉首尾空白后为空或超过 64 字 → `request.invalid`（`field: "name"`）；有不存在的菜单 → `request.invalid`（`field: "menus"`，“菜单不存在”）；一个菜单都没勾 → `request.invalid`（`field: "menus"`，“至少勾选一个菜单”）。菜单去掉重复、按菜单顺序保存。
  2. 排队并确认调用者（6.3）；不是超级管理员而勾了自己没有的菜单 → `admin.out_of_scope`（记录）。
  3. 已有同名角色（不分大小写，包括“超级管理员”）→ `admin.role_taken`。
  4. 建角色；操作记录 `role_save`。
- **影响**：写 `admin_roles`；操作记录。
- **重复调用**：第二次 `admin.role_taken`。
- **后台网站**：提交前按界面上显示的名称也查一遍重名（超级管理员角色按当前语言的名称比），所以网站上比后端多挡一种情况；名称输入框最多 30 字（接口是 64）。
- **错误**：`request.invalid`、`admin.out_of_scope`、`admin.role_taken`、后台登录类。
- **规则出处**：F18.1（A12）；PLAN-015-v1-A1。
- **示例**（模拟环境，`tests/test_admin_config.py::test_permission_cross_check`）：请求 `{"menus": ["usage"], "name": "财务"}` → 200 `{"admins": [], "created_at": "2026-11-15T01:41:01.665566+09:00", "id": "rol_示例1", "is_super": false, "menus": ["usage"], "name": "财务", "version": 1}`；错误示例（`admin.forbidden`、`admin.out_of_scope`、`admin.role_taken`、`admin.session_expired`、`request.csrf_failed`、`request.invalid`）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R7）。

#### `PUT /admin/roles/{role_id}` 修改角色

- **调用方与权限**：权限管理页“编辑”。菜单 `perm`（普通管理员能改的范围见 6.3）。
- **输入**：路径里的角色编号；`name`、`menus`（同新建）、`version`。
- **输出**：改后的角色（6.4）。
- **处理**：
  1. 检查名称和菜单，同新建第 1 步。
  2. 排队并确认调用者（6.3）。
  3. 锁住角色：不存在 → `not_found`；是超级管理员角色 → `admin.role_locked`；版本号不对 → `admin.conflict`。
  4. 调用者不是超级管理员：这个角色有人在用（包括他自己持有的）→ `admin.super_only`；改前或改后的菜单有他没有的 → `admin.out_of_scope`（都记录）。
  5. 别的角色已用这个名称（不分大小写）→ `admin.role_taken`。
  6. 保存名称和菜单，版本号 +1；操作记录 `role_save`。
- **影响**：写 `admin_roles`；操作记录。持有这个角色的管理员下一个请求起按新菜单判断。
- **重复调用**：用同一个版本号第二次 → `admin.conflict`。
- **错误**：`request.invalid`、`not_found`、`admin.role_locked`、`admin.conflict`、`admin.super_only`、`admin.out_of_scope`、`admin.role_taken`、后台登录类。
- **规则出处**：F18.1（A12：超级管理员角色锁定）；PLAN-015-v1-A1 C3；ISS-134。
- **示例**（模拟环境，`tests/test_iss134.py::test_repro_every_perm_write_queues_and_still_works`）：请求 `{"menus": ["users"], "name": "spare2", "version": 1}` → 200 `{"admins": ["low1"], "created_at": "2026-11-15T01:56:06.849276+09:00", "id": "rol_示例1", "is_super": false, "menus": ["users"], "name": "spare2", "version": 2}`；错误示例（`admin.conflict`、`admin.forbidden`、`admin.out_of_scope`、`admin.role_locked`、`admin.session_expired`、`admin.super_only`、`request.invalid`）见 `examples/admin.json`；`not_found`、`admin.role_taken` 示例库里没有。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R7）。

#### `DELETE /admin/roles/{role_id}` 删除角色

- **调用方与权限**：权限管理页“删除”（有人在用时网站不发请求，直接提示先改掉这些管理员的角色）。菜单 `perm`（普通管理员能删的范围见 6.3）。
- **输入**：路径里的角色编号；查询参数 `version`（必填）。
- **输出**：`{"ok": true}`。
- **处理**：
  1. 排队并确认调用者（6.3）。
  2. 锁住角色：不存在 → `not_found`；是超级管理员角色 → `admin.role_locked`；版本号不对 → `admin.conflict`。
  3. 还有管理员在用（含已停用的）→ `admin.role_in_use`（`details.admins`：在用的账号，按账号排；不记录）。
  4. 调用者不是超级管理员而这个角色的菜单有他没有的 → `admin.out_of_scope`（记录，C5）。
  5. 操作记录 `role_delete`，删除角色。
- **影响**：删 `admin_roles`；操作记录。
- **重复调用**：第二次 `not_found`。
- **错误**：`request.invalid`（没带 `version`）、`not_found`、`admin.role_locked`、`admin.conflict`、`admin.role_in_use`、`admin.out_of_scope`、后台登录类。
- **规则出处**：F18.1（A12）；PLAN-015-v1-A1 C5。
- **示例**（模拟环境，`tests/test_admin_perm.py::test_roles_rules`）：查询 `?version=1` → 200 `{"ok": true}`；错误示例（`admin.conflict`、`admin.forbidden`、`admin.out_of_scope`、`admin.role_in_use`（`details.admins` 为 `["ops01"]`）、`admin.role_locked`、`admin.session_expired`、`not_found`、`request.invalid`）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R7）；2026-11-23 按重新采集的示例改正：示例改为引用 `test_roles_rules`（原来引用的 `test_delete_role_while_assigning` 是删除与分配同时进行，删除有时成功有时回答 409，不是稳定的来源）（PLAN-028-v2 R10）。

### 6.9 操作记录

#### `GET /admin/audit` 管理员操作记录

- **调用方与权限**：操作记录页（每页 15 条；按管理员、动作、日期筛选，日期按管理员浏览器所在时区的那天 0 点换算成带时区的时间再查，“到”那天取第二天 0 点）。菜单 `audit`。
- **输入**（查询参数，都可不填）：`admin_id`（最多 40 字）、`action`（最多 48 字）、`from`（含）和 `to`（不含）：时间（网站总是发带时区的时间；不带时区的按数据库连接的时区理解）；`page`（从 1 起，默认 1，没有上限，大到约 10^18 时回答 `internal`，6.11 第 7 条）、`page_size`（1–100，默认 20）。`from` 晚于 `to` 不报错，查不到记录。
- **输出**：
  - `items`：这一页的记录，新的在前（时间相同按编号倒序）；每项 `id`、`created_at`、`admin_id`、`account`、`action`、`target_type`、`target_id`、`target_label`、`result`（含义见 6.3）。服务器上恢复命令写的记录 `admin_id` 为 `null`、`account` 为空字符串（6.3），按 `admin_id` 筛选时不会出现。
  - `total`：符合条件的总条数；`page`、`page_size`：原样带回。
  - `admins`：全部管理员的 `id`、`account`（按账号排，给筛选下拉用；只有菜单 `audit` 的人也能看到全部管理员账号，与原型相同）。
  - `actions`：记录里出现过的全部动作（排好序，给筛选下拉用，不受筛选条件影响）。
- **影响**：无（看操作记录本身不记录）。
- **后台网站**：动作、结果按语言包显示（没有对应文字的动作显示原代号）；对象是菜单的显示菜单名，发信设置的按语言包写，其余显示 `target_label`。
- **错误**：`request.invalid`（参数格式、范围）、后台登录类。
- **规则出处**：F18.1（A13，PROTO-002-v3）；PLAN-010-v1 D15、Q9（保存 1 年）。
- **示例**（模拟环境，`tests/test_admin_perm.py::test_audit_list_filters_and_read_only`）：查询 `?action=role_save` → 200 `{"actions": ["login", "password_change", …], "admins": [{"account": "admin", "id": "adm_示例1"}], "items": [{"account": "admin", "action": "role_save", "admin_id": "adm_示例1", "created_at": "2026-11-15T01:42:15.026762+09:00", "id": 3, "result": "ok", "target_id": "rol_示例2", "target_label": "usage", "target_type": "role"}], "page": 1, "page_size": 20, "total": 1}`（`actions` 共 3 项）；错误示例（`admin.forbidden`、`admin.session_expired`、`request.invalid`：`page_size` 超出）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R7）；2026-12-14 补：服务器上恢复命令写的记录操作者为空（6.3 末尾同补一句；ISS-154，PLAN-041-v1）。

### 6.10 用户管理

**用户一行**（`EndUserRow`；列表的每一项，也是详情的一部分）：

| 字段 | 含义 |
| --- | --- |
| `id` | 用户编号 |
| `email` | 邮箱（没有时为空字符串） |
| `status` | `disabled` 已停用 / `mustChange` 必须改密码（管理员重置过、还没改）/ `active` 正常；停用优先 |
| `created_at` | 注册时间 |
| `last_used_day` | 最近用插件的那天：每天使用记录里开始生成或加载过字幕的最后一天（统计时区的日期，F18.1b）；从没用过为空 |
| `subtitles`、`shared` | 他名下的字幕份数、其中开了共享的份数 |
| `month_calls` | 本月已确认收费的翻译、识别调用次数。“本月”是统计时区（与每天使用记录、数据看板同一个）当月 1 日 0 点起（T1，用户 2026-10-22 定）；只算用量记录里 `operation` 为 `translate`、`asr` 的，测试连接不算；自建服务成功的调用也算次数，费用按 0（自建服务不计费，Q5） |
| `month_usd` | 这些调用的估算费用（美元，按参考价格表）；没有能算的为空 |
| `month_has_unpriced` | 有调用找不到参考价格（估算费用只算了有价格的部分） |
| `month_maybe` | 可能收费（结果不确定、不是自建服务的调用）：`calls` 次数、`usd` 能算出的参考金额（没有为空）、`no_price` 没有参考价格的次数、`no_usage` 用量不明的次数；不计入估算费用 |
| `month_free` | 确认未收费的次数（调用出错，或自建服务结果不确定） |

- 费用的分类和算法与字幕详情的参考花费相同（`vco/app/usage.py`，PLAN-015-v1-A3b；参考价格表在管理后台“用量与费用”维护，见 [api-admin-ops.md](api-admin-ops.md) 7.5、7.6）。
- 列表和详情的回答还带：`usd_to_cny`（价格表里的人民币汇率，没有为 0；网站显示人民币参考）、`last_used_since`（每天使用记录从哪天开始有，网站据此说明“最近用插件”从哪天起才有记录；还没有任何记录为空，Q7）、`stats_timezone`（“本月”“最近用插件”按哪个时区分，网站写明，T2）。

**用户详情**（`EndUserDetail`）：一行的全部字段，再加：

| 字段 | 含义 |
| --- | --- |
| `first_generation_at` | 第一次有译文出来的时间（以后不变） |
| `models` | 他的模型配置：`purpose`、`protocol`、`model`（不含地址和密钥），翻译在前 |
| `web_sessions`、`extension_sessions` | 现在有效的网站登录、插件登录份数（没作废、没过期） |
| `terms_version` | 同意过的条款版本 |
| `country` | 注册时的国家 / 地区代码 |
| `ui_language` | 界面语言（设置里的） |
| `browser_language` | 浏览器语言：关联了这个账户的插件安装里，最近关联的那一次报的 |
| `acquisition` | 获取渠道（来源域名、推广参数） |
| `signup_via` | 注册入口 `web` / `extension`；为空 = F18.1b 之前注册的，渠道未知 |

**停用、启用、重置密码共同的做法**：先取这个账户的登录锁（与这个账户正在进行的密码登录排队），再锁住账户行（与找回密码排队）；用户不存在或是平台系统账户（删除的字幕转成平台公共字幕后的所有者，4.9）→ `not_found`。两个管理员同时操作同一个用户按“目标状态”处理，不带版本号、不报冲突。都记管理员操作记录；三个接口本身不写用户的安全记录（1.4），只有停用时停掉的每个任务按 3.9 另记一条这个用户的安全记录 `job.cancel`。

#### `GET /admin/users` 注册用户列表

- **调用方与权限**：用户管理页（输入邮箱停下 0.3 秒后再查；每页 15 条）。菜单 `users`。
- **输入**（查询参数，都可不填）：`q`（邮箱里含这段文字就算，不分大小写，`%`、`_` 当普通字符；去掉首尾空白后为空就不筛；最多 320 字）、`status`（`active` / `mustChange` / `disabled`）、`page`（默认 1，没有上限，大到约 10^18 时回答 `internal`，6.11 第 7 条）、`page_size`（1–100，默认 15）。
- **输出**：`items`（用户一行，按注册时间新的在前）、`total`、`page`、`page_size`，加上 `usd_to_cny`、`last_used_since`、`stats_timezone`。不含平台系统账户。
- **影响**：无（查看不记录）。
- **错误**：`request.invalid`、后台登录类。
- **规则出处**：F18.2（PLAN-010-v1-F18.2）；T1、T2；PLAN-015-v1-A3b。
- **示例**（模拟环境，`tests/test_admin_users.py::test_never_used_and_no_usage`）：→ 200 `{"items": [{"created_at": "2026-11-15T01:43:20.054418+09:00", "email": "user1@example.com", "id": "usr_示例1", "last_used_day": null, "month_calls": 0, "month_free": 0, "month_has_unpriced": false, "month_maybe": {"calls": 0, "no_price": 0, "no_usage": 0, "usd": null}, "month_usd": null, "shared": 0, "status": "active", "subtitles": 0}], "last_used_since": null, "page": 1, "page_size": 15, "stats_timezone": "Asia/Shanghai", "total": 1, "usd_to_cny": 6.6927}`；错误示例（`admin.forbidden`、`admin.password_change_required`、`admin.session_expired`、`request.invalid`：`status` 不认识）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R7）。

#### `GET /admin/users/{user_id}` 用户详情

- **调用方与权限**：用户管理页点一行打开的详情抽屉；有菜单 `content` 时抽屉里有“查看他的字幕”（到内容管理按这个用户筛选，F18.2 Q4）。菜单 `users`。
- **输入**：路径里的用户编号。
- **输出**：`user`（用户详情）、`usd_to_cny`、`last_used_since`、`stats_timezone`。
- **处理**：用户不存在或是平台系统账户 → `not_found`。
- **影响**：无（查看不记录）。
- **错误**：`not_found`、后台登录类。
- **规则出处**：F18.2；F18.1b（获取渠道、注册入口）。
- **示例**（模拟环境，`tests/test_admin_users.py::test_numbers_match_database`）：→ 200 `{"last_used_since": "2026-10-22", "stats_timezone": "Asia/Shanghai", "usd_to_cny": 6.6927, "user": {"acquisition": {"ref": "x.com"}, "browser_language": "fr-FR", "country": "JP", "email": "user1@example.com", "extension_sessions": 0, "first_generation_at": "2026-11-15T01:43:19.399909+09:00", "id": "usr_示例1", "last_used_day": "2026-10-22", "models": [{"model": "m-translation", "protocol": "openai_compatible", "purpose": "translation"}, {"model": "m-asr", "protocol": "openai_compatible", "purpose": "asr"}], "month_calls": 3, "month_free": 1, "month_has_unpriced": true, "month_maybe": {"calls": 1, "no_price": 0, "no_usage": 0, "usd": 0.3}, "month_usd": 0.75, "shared": 1, "signup_via": null, "status": "active", "subtitles": 3, "terms_version": "1.2", "ui_language": "zh", "web_sessions": 1, …}}`；错误示例（`admin.forbidden`、`admin.session_expired`、`not_found`）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R7）；2026-12-16 协议版本升为 1.2，示例按重新采集的示例改正（PLAN-043-v1）。

#### `POST /admin/users/{user_id}/disable` 停用用户

- **调用方与权限**：用户管理页列表和详情抽屉里的“停用”（先弹确认框）。菜单 `users`。
- **输入**：路径里的用户编号；没有请求体。
- **输出**：同详情，`user.status` 为 `disabled`。
- **处理**：
  1. 加锁（见本节开头）。
  2. 没停用的记停用时间（已停用的不改时间）。
  3. 作废他的全部网站和插件登录（原因 `disabled`）、没用过的插件一次性登录码、没用过的找回密码链接（R3 的 `sign_out_everywhere`）。
  4. 操作记录 `user_disable`（对象 `user`：编号、邮箱）。**先提交**（放开账户行）。
  5. 再把他每个进行中的任务按用户自己停止的做法一个一个停掉（原因 `disabled`，已收到的声音照常处理完；3.9，F18.2 Q1）。先提交再停任务，是因为处理程序写第一句字幕时是先锁任务、再改账户行，顺序反过来可能互等。停任务出错时回答错误，但停用已经生效；再点一次停用就会补停。
- **停用后**：他用正确的密码登录回答 `auth.account_disabled`；申请找回密码照常回答“已发送”但不发信（2.5）；已登录的网站和插件下一个请求回答 `auth.session_expired`（插件刷新令牌回答 `auth.refresh_invalid`）。字幕和共享都不动（PLAN-010-v1 Q6）。
- **影响**：写 `users.disabled_at`，改 `sessions`、`extension_auth_codes`、`password_resets`；进行中的任务和字幕按 3.9 处理（任务转为 `cancelled`、字幕从生成中改为部分，发 `job.state`、`job.cancelled`，这个用户的安全记录 `job.cancel`）；操作记录。
- **重复调用**：照常成功：再作废一次登录、再记一条、停掉还在进行的任务。
- **错误**：`not_found`、后台登录类。
- **规则出处**：F18.2（D8；Q1：停任务按用户自己停止的做法）；PLAN-010-v1 Q6。
- **示例**（模拟环境，`tests/test_admin_users.py::test_disable_signs_out_and_stops_generation_keeps_sharing`）：→ 200 `{"last_used_since": "2026-11-15", "stats_timezone": "Asia/Shanghai", "usd_to_cny": 6.6927, "user": {"email": "user1@example.com", "extension_sessions": 0, "id": "usr_示例1", "shared": 1, "status": "disabled", "subtitles": 2, "web_sessions": 0, …}}`；错误示例（`admin.forbidden`、`admin.session_expired`、`not_found`、`request.csrf_failed`：从用户网站发来的请求）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R7）。

#### `POST /admin/users/{user_id}/enable` 启用用户

- **调用方与权限**：用户管理页列表和详情抽屉里的“启用”（先弹确认框）。菜单 `users`。
- **输入**：路径里的用户编号；没有请求体。
- **输出**：同详情。
- **处理**：加锁（见本节开头）；清掉停用时间（“必须改密码”不清，F18.2 Q2）；操作记录 `user_enable`。停用时作废的登录不恢复，他要重新登录。
- **影响**：写 `users.disabled_at`；操作记录。
- **重复调用**：照常成功，再记一条。
- **错误**：`not_found`、后台登录类。
- **规则出处**：F18.2（Q2）。
- **示例**（模拟环境，`tests/test_admin_users.py::test_disable_twice_and_enable_keeps_password`）：→ 200 `{"last_used_since": null, "stats_timezone": "Asia/Shanghai", "usd_to_cny": 6.6927, "user": {"email": "user1@example.com", "id": "usr_示例1", "status": "active", …}}`；错误示例（`admin.forbidden`、`admin.session_expired`、`not_found`）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R7）。

#### `POST /admin/users/{user_id}/reset-password` 重置用户的密码

- **调用方与权限**：用户管理页列表和详情抽屉里的“重置密码”（先弹确认框；新密码弹窗显示一次、可复制）。菜单 `users`。
- **输入**：路径里的用户编号；没有请求体。
- **输出**：同详情，另加 `password`：系统生成的新密码（`user_generated_password_len` 位），**只在这一次回答里出现**，不写日志、不进操作记录（F18.2 D7）。
- **处理**：加锁（见本节开头）；换成新密码，标记“必须改密码”（与停用分开记，Q2）；作废他的全部登录、没用过的插件一次性登录码和找回密码链接（原因 `admin_reset`）；删掉他各个邮箱登录方式在所有来源的输错记录（解除连续输错锁定）；操作记录 `user_reset_password`。
- **之后**：他用这个密码登录，得到“只能改密码”的网站登录（1.3），在 `POST /me/password`（2.8）改好后才能正常用。已停用的也能重置，仍是停用；启用后仍要先改密码。
- **影响**：写 `users`，改 `sessions`、`extension_auth_codes`、`password_resets`，删 `login_failures`；操作记录。
- **重复调用**：每次成功都换一个新密码。
- **错误**：`not_found`、后台登录类。
- **规则出处**：F18.2（D7；Q2）。
- **示例**（模拟环境，`tests/test_admin_users.py::test_reset_while_disabled_still_requires_change_after_enable`）：→ 200 `{"last_used_since": null, "password": "<占位>", "stats_timezone": "Asia/Shanghai", "usd_to_cny": 6.6927, "user": {"email": "user1@example.com", "id": "usr_示例1", "status": "disabled", …}}`（重置一个已停用的用户，仍是停用）；错误示例（`admin.forbidden`、`admin.session_expired`、`not_found`）见 `examples/admin.json`。
- **变更记录**：2026-11-16 按当时代码补写（PLAN-028-v2 R7）。

### 6.11 对不上的地方与注意事项（R7）

按代码写说明书时发现的，不在本次改代码（PLAN-028-v2 第三节第 4 条）。

| # | 情况 | 影响 | 处理 |
| --- | --- | --- | --- |
| 1 | `POST /admin/me/password` 当前密码输错不计次数、不锁定、不记操作记录（`vco/app/admin.py` 的 `change_own_password`）；登录则有输错锁定和来源每小时上限 | 拿到一份后台登录的人（例如别人忘了退出的电脑）可以在这份登录有效期内（最长 12 小时）不断试这个管理员的密码，试中了就能改掉密码、长期占用账号，操作记录里也看不到试过 | 登记 ISS-219；用户决定不改（2026-11-16，选 A） |
| 2 | 权限管理页重置密码后，关闭新密码弹窗时“重置的是自己就刷新页面（登录已作废）”（`apps/admin/src/pages/Perm.tsx`）。后端从 PLAN-015-v1-A1（C4 第二方案）起拒绝重置自己（`admin.self_reset`），这一支已走不到；页面上“重置密码”按钮对自己照常显示，点了在弹窗里显示“不能在这里重置自己的密码，请用‘修改密码’” | 没有影响（A1 当时定了页面代码不改） | 只记在这里；注释照实际保留 |
| 3 | 必须先改密码的管理员在改密码页闲置，弹出“即将自动退出”后点“继续使用”：`/admin/me/ping` 回答 `admin.password_change_required`，但检查登录时已经刷新了最后操作时间，网站也按“服务器收到了请求”重新计时，所以实际上照样延长了 | 结果与“继续使用”一致，只是接口回答的是错误 | 只记在这里 |
| 4 | `pages/Shell.tsx` 的 `Wip`（“还在开发中”的菜单页）：10 个菜单现在都有页面，这个页面已不会出现 | 没有影响 | 只记在这里；注释已注明“不会出现”（审查建议-3） |
| 5 | 正常状态的管理员（包括唯一的超级管理员）在网站上改不了自己的密码：改密码页只在“必须先改密码”时能打开（`apps/admin/src/main.tsx` 的 `PasswordRoute`，其余情况跳回首页），顶部栏没有“修改密码”入口；在权限管理页给自己点“重置密码”，后端回答 `admin.self_reset`，网站提示“不能在这里重置自己的密码，请用‘修改密码’。”（errors.md 这个码的处理也这样写），指向一个找不到的入口。PLAN-015-v1-A1 C2、C4 写“本人改密码走原来的‘修改密码’”，但原型 PROTO-002-v3 的改密码页（A2）本来就只在首次登录、被重置后出现 | 怀疑密码泄露的管理员不能在网站上自己换密码，只能请另一位超级管理员重置（之后还要先改密码）；唯一的超级管理员在网站上没有办法，只能直接调接口 | 登记 ISS-220（R7 审查中-2）；用户决定不改（2026-11-16，选 A） |
| 6 | 文字参数或请求体里带空字符（`%00`、`\u0000`）时回答 `internal`（500）：后台登录的 `account`、`captcha_id`（不用登录就能触发），`GET /admin/users` 的 `q`，`GET /admin/audit` 的 `admin_id`，新建角色的 `name`，新建管理员的 `display_name`（数据库文本不能含空字符） | 与 ISS-217 ① 同一类（所有拿文字参数查库的接口都一样）；正常的网站不会发空字符 | 按 ISS-217（用户 2026-11-15 选 A 不改）只记在这里（R7 审查低-1） |
| 7 | `GET /admin/audit`、`GET /admin/users` 的 `page` 没有上限，大到约 10^18 页时数据库算位置溢出，回答 `internal`（500）；管理后台运营部分有同样的写法（[api-admin-ops.md](api-admin-ops.md) 7.11 第 3 条） | 只有手工乱填页码才会碰上，网站只给出相邻页 | 只记在这里，不登记问题（R7 审查低-2；2026-11-16 用户选 A） |
