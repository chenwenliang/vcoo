# 技术说明书 · 推送事件

写法与维护规则见 [README](README.md)。本文件按 2026-11-13 的实际代码写成（PLAN-028-v2 R2）；与代码不一致时以代码为准，并登记问题。

- 推送事件是翻译任务进行中，后端主动发给正在看这个任务的调用方的消息（任务状态、新字幕、进度等）。一共 12 种任务事件，另有 1 种推送连接自己的消息 `stream.closed`。
- 字段的名称、类型、是否必填以 `packages/contracts/src/events.schema.json`（给测试核对用）和 `events.ts`（给前端用的类型）为准，本文件只说明含义，不重抄。
- 事件名和对应的字段定义见 `events.schema.json` 的 `x-event-map`；前端的对应表是 `events.ts` 的 `JobEventMap`。

## 一、怎么收到事件

### 订阅

`GET /api/v1/jobs/{job_id}/events`（接口说明见 [api.md](api.md) 第三节；订阅规则写在这里）。

| 项目 | 说明 |
| --- | --- |
| 谁能订阅 | 任务所有者（已登录、且不在“必须先改密码”状态）。不是自己的任务和不存在的任务回答相同：404 `not_found` |
| 从哪里开始 | 查询参数 `after=<序号>`，或请求头 `Last-Event-ID: <序号>`（两个都有时用 `after`）；都没有时从 0 开始（`Last-Event-ID` 不是数字时也当 0）：任务的事件都还在时，全部补发一遍；最早的事件已被清理时同样回答 410，要先读快照。`after` 是负数或不是整数时回答 422 `request.invalid` |
| 位置太旧 | 给的位置之后的事件已被清理：回答 410 `events.cursor_expired`（`details.last_event_seq` 是任务最新序号）。调用方先读快照 `GET /jobs/{job_id}/snapshot`，再从快照里的 `last_event_seq` 起订阅 |
| 回答 | `text/event-stream`，一直不结束，直到任务结束或登录失效 |

现在的调用方只有插件（`apps/extension/src/overlay/worker.ts`，用共享包 `packages/contracts/src/sse.ts` 的 `readEventStream` 读取）。网站和管理后台不订阅。

### 一条事件的样子

```text
id: 143
event: cue.finalized
data: {"schema_version":1,"job_id":"job_01","version_id":"sub_01","cue_id":"cue_12", …}

```

- `id`：事件在这个任务里的序号（`event_seq`），从 1 起每条加 1。重连时把收到的最后一个序号带回来。
- `event`：事件名。
- `data`：一行 JSON。每种事件都带 `schema_version`（现在固定为 1）和 `job_id`，其余字段见第二节。

（上面是格式示意，取自架构文档 10.3。示例库不记录推送内容，所以本文件没有采集到的真实示例，见第五节第 1 条。）

### 连接上的其他内容

| 内容 | 什么时候发 | 调用方怎么处理 |
| --- | --- | --- |
| `retry: 2000` 和注释行 `: connected` | 连接一建立 | 无需处理 |
| 注释行 `: ping` | 等了一个心跳间隔（设置 `sse_heartbeat_s`，默认 15 秒）没有新事件 | 用来判断连接还活着。`readEventStream` 的规则：30 秒（`SSE_IDLE_MS`）没有任何数据就主动断开，按断网处理 |
| 注释行 `: busy` | 后端太忙，这一轮没读成（等数据库名额超时）。连接不断，稍后自动再读 | 无需处理 |
| `event: stream.closed`，`data: {"code":"auth.session_expired"}` | 订阅用的登录已被作废或已到期。发完这条连接就结束。它的 `id` 是当前位置，不占用新的序号 | 插件按登录失效处理，不再重连 |

### 连接什么时候结束

- 发出结束事件（`job.completed`、`job.partial`、`job.failed`、`job.cancelled`）之后。
- 订阅时任务已经结束、并且位置之后没有事件：直接结束。
- 登录失效：发 `stream.closed` 后结束。
- 任务在推送期间被删除（在网站上删除正在生成的字幕）：后端补发两条和“停止任务”相同的事件（`job.state` 状态为已停止、`job.cancelled`）后结束。这两条是临时拼出来的，不存进数据库，序号是当前位置 +1、+2。

断开后由调用方负责重连：带上最后收到的序号；建议按 1、2、4…秒加长等待，最长 30 秒（`sse.ts` 的 `backoffMs`）。

### 必须一直成立的规则

1. **数据库是唯一依据**：事件先写进数据库（`job_events` 表），再通知推送连接去读（数据库通知 `vco_job_events`，内容是“任务编号:序号”）。通知丢了也不会丢事件——每次心跳都会按序号补读；监听通知的连接断开重连后，会叫醒所有推送连接补读一次。
2. **序号在任务内严格递增、不重复**：发事件的程序必须先锁住任务这一行（`emit` 的调用要求）。
3. **事件和业务改动同一个事务**：事务回滚时事件也不存在，不会出现“发了事件但数据没改”。
4. **重复收到要能正确处理**：重连时可能再次收到已处理过的事件。字幕行按 `(version_id, cue_id, revision)` 合并，重复的和更旧的不覆盖，已定稿的不再被覆盖（`events.ts` 的 `mergeCue`，有变化时返回 `true`）。
5. **事件只保留 24 小时**（设置 `event_retention_hours`），由处理程序的定时清理删除；任务被删除时它的事件一起删除。更早的内容要读快照。
6. **推送丢失不会触发新的模型调用**：推送只读数据库。
7. 每轮读取都重新确认登录还有效、任务还属于这个人；一次最多读 200 条，读满就立刻再读。

## 二、12 种任务事件

“谁发”一列是代码里实际发出的位置。所有事件都发给订阅这个任务的调用方（任务所有者）。

### `job.state`

- **什么时候发**：任务建好时发第一条（状态 `created`，由 `vco/app/jobs.py` 的 `create_job`、`_continue` 直接发）；之后任务状态每变一次发一条（`transition`），包括开始检查、等字幕或声音、进行中、需要处理、结束等所有转换。
- **字段**：`status`（新状态，10 种，见 `events.ts` 的 `JobStatus`）；`error_code`（任务错误码，没有时为 `null`，含义见 [errors.md](errors.md) 第五节）；`details`（可选，如 `{"purpose": "asr"}` 说明是哪一边的问题，`{"reason": …}` 说明字幕不合格的原因）。
- **调用方**：更新显示的任务状态。插件据此更新浮窗状态和图标。
- **顺序**：进入“需要处理”时后面紧跟一条 `configuration.required`；进入结束状态时后面紧跟一条结束事件。

### `configuration.required`

- **什么时候发**：任务进入“需要处理”（`blocked_configuration`）时，紧跟在 `job.state` 之后（`transition`）。
- **字段**：`error_code`（原因，见 errors.md 第五节）；`details`（没有时为 `{}`）。
- **调用方**：提示用户去处理（配置模型、换密钥、充值等），处理好后调用“恢复”。插件现在不单独处理这个事件，靠 `job.state` 显示状态。

### `job.completed`、`job.partial`、`job.failed`、`job.cancelled`

- **什么时候发**：任务进入对应的结束状态时，紧跟在 `job.state` 之后（`transition`）。四种共用一种字段定义。
  - `job.completed`：全部完成。
  - `job.partial`：结束了，但只有部分字幕。
  - `job.failed`：失败。
  - `job.cancelled`：已停止（用户停止、后台停用账户、自动停止，或任务被删除）。
- **字段**：`status`（与事件名对应的结束状态）；`error_code`（没有时为 `null`）；`version_id`（这个任务的字幕编号）。
- **同时发生**：任务记下结束时间；对应的那份字幕如果还是“生成中”，完成时改为“完整”，其余改为“部分”。
- **调用方**：这是推送连接上的最后一条事件，收到后可以不再重连。
- **注意（录音路径被停止时）**：用户停止录音路径的任务后（管理后台停用账户时，这个人进行中的任务也按同样方式停止），后端仍会把已经收到的声音处理完，这期间新出的字幕和进度照样写进数据库（序号排在结束事件之后），但推送连接已经结束、插件也不再重连，所以这些字幕**不会经推送送达**；要拿到它们得读快照 `GET /jobs/{job_id}/snapshot` 或读已保存的字幕。

### `cue.finalized`

- **什么时候发**：处理程序每保存一行定稿字幕发一条（`vco/app/jobs.py` 的 `upsert_cue`）。同一行已经定稿、或已有同样新或更新的版本时不写、不发。
- **字段**：`version_id`、`cue_id`、`start_ms`、`end_ms`（这一行在视频里的起止时间）、`source_text`（原文）、`revision`（这一行的版本号，同一行只有更大的才会覆盖；处理程序现在写的都是 1，而且写的都是定稿，已定稿的行不再覆盖，所以同一行写一次后就不再变）、`epoch`（录音路径：本任务里插件自己的录音段号，每个任务从插件开始录音时重新计；接着做时，上一次留下的句子这个值为负数。插件拿它和自己当前的段号比较，决定显示哪些字幕。字幕路径为 0）、`target_text`（译文；被模型并入上一句显示的行为空字符串，这时 `sentence_id` 指向上一句。没翻译成功的句子不发本事件，见 `cue.failed`）、`finalized`（固定为 `true`）、`sentence_id`（所属句子，值是该句第一行的 `cue_id`，浮窗据此整句显示；旧数据可能没有或为 `null`）。
- **调用方**：按 `(version_id, cue_id, revision)` 合并后显示。

### `cue.failed`

- **什么时候发**：视频自带字幕路径里，有句子被记为“没翻译成功”时（`vco/worker/human.py` 的 `add_failed`）。录音路径不发。
- **字段**：`version_id`；`ranges`（这些句子的时间段列表，每项是 `[开始毫秒, 结束毫秒]`）。
- **调用方**：插件开头等字幕时把这些时间段算作“已准备好”，不再等。快照里的 `failed_ranges` 是同一批数据（只含本任务）。

### `source.selected`

- **什么时候发**：插件上传的字幕被接受时（`vco/app/source_track.py` 的 `upload`，接口 `POST /jobs/{job_id}/source-track`）。
- **字段**：`source_path`（`human_caption` 作者字幕、`platform_auto` X 平台自动字幕；字段定义里还列了 `audio`，但现在的代码只在字幕路径发这个事件）；`language`（字幕语言）；`cues`（字幕行数）。
- **调用方**：插件现在不处理这个事件。

### `language.detected`

- **什么时候发**：上传的字幕被接受、并且任务的源语言是“自动”时，紧挨在 `source.selected` 之前（`upload`）。接着做时沿用原来那份字幕的情况不发。
- **字段**：`language`（字幕的语言）。
- **调用方**：插件现在不处理这个事件。

### `progress.updated`

- **什么时候发**：
  - 视频自带字幕路径：每保存一批译文、把上次没保存结果的一批记为失败时、任务收尾时（`vco/worker/human.py` 的 `apply`、`_lose_in_flight`、`_finish`）。
  - 录音路径：每保存一批译文（和字幕路径共用 `human.apply`；任务在“需要处理”时、停止后收尾期间保存已付费的译文也照样发）；“字幕已准备到哪里”有变化时（只有这一处限定任务进行中才发；`vco/worker/engine.py` 的 `_push_prepared`）；任务收尾时（`vco/worker/audio.py` 的 `_finish`）。
- **字段**（由 `job_progress` 算出）：
  - 视频自带字幕路径：`done`（已定稿的行数）、`total`（字幕总行数）、`failed`（没翻译成功的行数）、`refused`（其中被模型拒绝翻译的行数）。
  - 录音路径：`done` 和 `total` 相同，都是已出字幕的句数（没有总数）；`failed`、`refused` 同上；`received_ms`（已收到的声音长度）；`prepared_until_ms`（从 `prepared_from_ms` 这个播放位置起，字幕已连续准备到的视频时间；当前位置还没准备好时为 `null`）；`prepared_from_ms`。
- **调用方**：插件现在只用其中的 `prepared_from_ms`、`prepared_until_ms`（决定显示“正在准备字幕”、自动短暂停或继续）；其余字段供显示进度。

### `job.warning`

- **什么时候发**：模型服务限流、任务会自动等待后重试时（`vco/worker/human.py` 的 `apply`、`vco/worker/engine.py` 的 `_limited`；`vco/worker/audio.py` 的 `apply_asr` 里也写了一处，但按调用关系走不到，见第五节第 8 条）。任务进行中才发；停止后收尾期间不发。连续限流超过 8 次后不再发这个事件，任务转为“需要处理”（`model.rate_limited`）。
- **字段**：`code`（现在只有 `model.rate_limited`）；`retry_after_s`（大约多少秒后重试）。
- **调用方**：可以提示“服务商限流，稍后自动继续”。插件现在不处理这个事件；任务信息里的 `rate_limited` 字段表达同样的状态。

## 三、规则出处

- 推送协议与事件清单：[产品需求与架构](../product-and-architecture.md) 10.3；进度推送 F06.4。
- `source.selected`：F07.2；X 平台自动字幕 `platform_auto`：ISS-085。
- `sentence_id` 整句显示：F08.1-v2；`refused`（被模型拒绝的句数）：M4.5。
- 前端按事件名比较时的类型检查：ISS-165；推送没动静 30 秒就断开：PLAN-015-v1-C5（Q3 选 B）。
- 用数据库通知唤醒推送：DEC-007。
- 只推送定稿字幕、删除未定稿事件：ISS-164（PLAN-021-v1）。
- `cue.failed`：ISS-179（PLAN-023-v3）。
- “字幕已准备到哪里”：ISS-181 S2a / S2b。
- 推送等数据库名额：ISS-184（PLAN-025 S2）。

## 四、涉及的代码

| 位置 | 作用 |
| --- | --- |
| `services/backend/vco/app/jobs.py`：`emit`、`transition`、`create_job` / `_continue`（任务建好时的第一条）、`upsert_cue`、`events_after`、`gone_events`、`cursor_expired` | 写事件、读事件、判断位置是否过期 |
| `services/backend/vco/api/sse.py`：`Notifier`、`event_stream`、`format_event` | 推送连接：等通知、补读、心跳 |
| `services/backend/vco/api/main.py`：`job_events` | 订阅接口 |
| `services/backend/vco/domain/jobs.py`：`TERMINAL_EVENT` | 结束状态对应的事件名 |
| `packages/contracts/src/events.schema.json`、`events.ts` | 字段定义 |
| `packages/contracts/src/sse.ts` | 前端读取推送 |

内部约定（改这些代码时要守住）：

- `event_stream(notifier, job_id, after_seq, fetch, heartbeat_s, gate)`：`fetch(after_seq)` 由订阅接口提供，在线程里执行（同步读数据库），返回 `(ok, events, finished)`——`ok` 为假表示登录已失效；`events` 是 `(序号, 事件名, 内容)` 列表；`finished` 表示任务已结束。每次补读先拿一个数据库名额（`gate`），读完就还；等新事件期间不占名额。
- `readEventStream(o)`（前端）：读一次推送，正常结束时返回 HTTP 状态码（不是 200 时不读内容，直接返回，如 410、401、404）；从发出请求起 30 秒（`SSE_IDLE_MS`，后端心跳间隔的 2 倍）没收到任何数据（回答头、事件或心跳）就关掉连接并抛出错误，调用方按断网处理。重连和等待多久由调用方负责。带了 `authorization` 头时不带 Cookie。
- `SseParser`：能处理一行被拆在两个网络块里、`\r\n` 换行、多行 `data`、注释行、`retry`、多字节文字被切断。
- `events.ts` 的字段和 `events.schema.json` 是同一内容的两份，改一处必须同时改另一处（`events-schema.test.ts` 逐个比对；后端 `tests/test_contracts.py` 用三条真实处理路径发出的事件核对）；`ENDED_JOB_STATUSES` 和后端 `vco/domain/jobs.py` 的 `TERMINAL` 也是两份（同一个后端测试核对）。

## 五、对不上的地方（R2 核对时发现）

| # | 发现 | 说明书的写法 | 处置 |
| --- | --- | --- | --- |
| 1 | 示例库（R1 的采集工具）对推送只记状态码、类型和大小，不记内容，所以没有采集到的事件示例 | 只放格式示意并注明出处，不手写示例 | 用户 2026-11-13 交给执行者定：不改采集工具（刚验收的稳定工具，改动收益小）。实际发出的事件与字段定义一致，已有后端测试 `tests/test_contracts.py` 用三条真实处理路径逐条核对，以它为准 |
| 2 | `progress.updated` 的字段定义要求必有 `done`、`total`、`failed`；代码里有“算不出进度就发空内容”的兜底写法（`job_progress(...) or {}`）。按现在发这个事件的 6 处看，发的时候不是录音路径（总能算出）就是已有原文，这个兜底实际走不到 | 只写能算出时的字段 | 纯清单类；不改代码 |
| 3 | `stream.closed` 实际会发，`events.ts` 的 `StreamEventName` 里有，但 `events.schema.json` 的事件表里没有（它不是任务事件，不存数据库） | 单独写在第一节 | 纯清单类 |
| 4 | `source.selected` 的字段定义允许 `source_path` 为 `audio`，代码里没有任何地方在录音路径发这个事件 | 按代码写 | 纯清单类 |
| 5 | “一次最多读 200 条”在 `vco/app/jobs.py`（`EVENTS_PAGE = 200`）和 `vco/api/sse.py`（直接写 200）各写了一份 | 按代码写 | 同一规则两份副本，列在这里；不改代码 |
| 6 | 架构文档 10.3 写“慢客户端使用有界队列并要求快照恢复”，实际做法是按需读取（调用方读得慢，后端就读得慢，不堆积），没有队列 | 按代码写 | 设计文档与实现的说法不同，效果相同；列在这里 |
| 7 | `configuration.required`、`source.selected`、`language.detected`、`job.warning` 四种事件后端会发，但现在唯一的调用方（插件）不处理 | 如实写“插件现在不处理” | 纯清单类 |
| 8 | 语音识别被限流时发 `job.warning` 的代码有两处：`vco/worker/engine.py` 的 `_limited`（实际走这里）和 `vco/worker/audio.py` 的 `apply_asr`（全部调用处——含测试——里它只被 `engine.py` 的 `_apply_asr` 调用，而限流在那里已先处理并返回，所以这一分支走不到；按调用关系判断，没有运行验证） | 按实际会走到的写 | 多余代码，不影响行为；用户 2026-11-14 决定不改（“4、不用改”） |
| 9 | 删除账户时直接把这个人进行中的任务改成“已停止”，不发 `job.state` 和结束事件（`vco/app/account.py` 的 `delete_account`）。同一次操作里登录全部作废、任务随账户删除，调用方的推送会因登录失效或任务不存在而结束 | 第二节按“经 `transition` 的状态变化都发事件”写，这里单列例外 | 纯清单类 |
| 10 | 架构文档 10.3 写“进度事件包括具体覆盖区间，不只有一个百分比”；实际 `progress.updated` 没有覆盖区间，只有行数 / 句数和“已准备到哪里” | 按代码写 | 设计文档与实现不同，不影响安全和费用。用户 2026-11-14 决定：不影响当前功能，先不处理（“3、不影响当前功能，则可以先不处理”） |
| 11 | 录音路径的任务被停止后，后端继续处理已收到的声音，新出的字幕不再经推送送达（见第二节结束事件的“注意”） | 按代码写明 | 现有行为，如实写。用户 2026-11-14 决定不改（“1、不改”） |

## 六、变更记录

- 2026-11-13 按当时代码补写（PLAN-028-v2 R2）。
- 2026-11-14 第一节“订阅”改为指向 api.md 第三节（PLAN-028-v2 R4 写了这个接口的说明）。
