# 技术说明书 · 内部模块

写法与维护规则见 [README](README.md)。按当时的实际代码补写（PLAN-028-v2 R9，模块清单按修订 10 由用户确认）；与代码不一致时以代码为准，并登记问题。

| 部分 | 模块 | 状态 |
| --- | --- | --- |
| 一、后端 | 16 个 | 1.1–1.15 已写（2026-11-16，R9a；独立审查有条件通过，已按审查修改，记录 [reviews/R9a.md](reviews/R9a.md)；2026-11-16 用户验收）；1.17 随功能新增（2026-12-14，PLAN-041-v1） |
| 二、共享包 | 1 个 | 已写（2026-11-16，R9a；同上） |
| 三、插件 | 8 个 | 已写（2026-11-23，R9b；独立审查有条件通过，已按审查修改，记录 [reviews/R9b.md](reviews/R9b.md)；3.9 已按用户决定处理；2026-11-23 用户验收） |

每个模块写：代码位置、谁在用、对外的方法（输入、输出、影响、错误）、必须一直成立的规则、规则出处。

- 数据表字段的含义以 `services/backend/vco/models.py` 里的字段注释为准，设置项的含义和默认值以 `vco/config.py` 为准（这两个文件的注释就是含义的出处，修订 10），这里只引用、不重抄。
- 网络接口怎么用到这些模块，见 [api.md](api.md)、[api-admin-ops.md](api-admin-ops.md)；推送事件见 [events.md](events.md)；错误码见 [errors.md](errors.md)。
- 名字前带下划线的是内部方法，一般不写；处理程序几个文件之间互相调用的内部步骤，只在说明规则时点出名字。

## 一、后端

代码在 `services/backend/vco`，下面的路径都省略这个前缀。

### 1.1 处理程序：领取任务与日常维护

- **代码位置**：`worker/main.py`（入口 `python -m vco.worker.main`）、`worker/ready.py`（配置能不能用）、`worker/testing_pipeline.py`（仅测试）。
- **做什么**：领取任务、按任务种类安排下一步（有字幕视频 1.5，录音 1.3、1.4），并做报到、维护清理、看板计算、运行记录。模型调用由执行器或执行槽完成（1.2）。

**启动和停止**（`run(pipeline=None)`）：

1. 地址检查自检（`http_call.check_guard`，1.8），没通过就不启动。
2. 处理程序编号：`主机名:进程号:6 位随机`（进程号可能被重用，加随机串免得被认成已中断的旧处理程序）。
3. 记下是否用模拟模型服务（`record_mode`，写 `service_modes` 的 `worker` 行；健康检查据此标明模拟，api.md 5.7）。
4. 报到一次，开报到线程；按 `worker_executor` 开执行器或执行槽（1.2）；开看板计算线程（每天定时算，[api-admin-ops.md](api-admin-ops.md) 7.10）；开运行记录线程（每 `ops_sample_s` 秒取在途数、每分钟写记录、判断告警，1.12）。
5. 主循环：领取并安排一个任务（`process_one`）；安排了就叫醒执行器；距上次维护超过 600 秒就做一次维护；没事可做时最多等 0.2 秒（执行器做完一件会马上叫醒）。
6. 收到 SIGTERM / SIGINT：做完当前这一步后退出。执行器把手上的调用做完、结果写入；等执行槽、看板、运行记录线程结束；写完剩下的运行记录并标明正常退出；删除自己的心跳（`leave`），别的处理程序不用等 30 秒。
7. 执行器意外退出：处理程序报错退出（退出码 1），不标正常退出、不删心跳，别的处理程序按中断收回它的工作。

- 测试用模拟流水线（`testing_pipeline.run_fake_pipeline`）：只在测试传入，或非正式环境设了 `VCO_TEST_PIPELINE=1` 时加载。它接手等待字幕的有字幕视频任务，写 3 句假字幕后直接完成；不调用模型，不作为真实识别或翻译的证据。

**领取**（`claim(db, worker_id, statuses=CLAIMABLE)`，返回任务编号或 `None`）：

- 能领的任务：状态 `created` / `probing`；或 `awaiting_capture` / `running` 并且来源是 `human_caption`、`platform_auto`、`audio`；或已停止、来源是 `audio`、正在收尾（`capture.drain`）。并且 `run_after` 已到、`error_retry_at` 为空或已到、没有租约或租约已过期或租约的主人已中断（心跳超过 `worker_dead_s` 秒没更新，`engine.dead_owner`）。
- 按 `run_after` 先后取一个，`FOR UPDATE SKIP LOCKED`（几个处理程序不会领到同一个）；租约 30 秒（`LEASE_S`），领取次数 `attempts` 加 1。

**安排**（`_plan_step`：重新锁住任务、确认租约仍是自己的）：

| 任务 | 做什么 |
| --- | --- |
| `created`、`probing` | 检查配置（`probe_step`，见下）；测试流水线在这之后接手 |
| 有字幕视频，`awaiting_capture` | `human.awaiting_step`（1.5） |
| 有字幕视频，`running` | `human.plan_batch`：选出要翻译的一批（1.5） |
| 录音，`awaiting_capture`、`running`，或停止后收尾 | `engine.plan_job`：只安排，调用由执行器 / 执行槽做（1.3） |

- 没选出一批的：放开租约。选出一批的：执行器方式交给执行器（`batch_submitter` 交出 `run_batch`）；执行槽方式当场调用翻译再保存。调用期间不持有数据库锁，整次调用不超过 `human.CALL_LEASE_S`（租约已延长到够一次调用）。
- **保存**（`_save_step`）：重新锁住任务、确认租约仍是自己的；不是自己的了只记用量、不写字幕。调用期间任务转为“需要配置”的，已付费的译文照常保存、不改任务状态（C1 Q6）。
- 有字幕视频的排队等待（运行状态 `queue` 的 `caption`）在这里记：一批从可以开始到真正开始调用的时间（S4 修订 2、11、13）。

**检查配置**（`probe_step`）：`created` 先转为 `probing`；检查翻译配置；有字幕视频只要翻译配置，能用就交给 `human.after_probe`；录音再检查识别配置。不能用 → `blocked_configuration`（错误码见下，`details.purpose` 为 `translation` / `asr`）；都能用 → `awaiting_capture`。

`ready.profile_ready(db, user_id, profile_id, purpose)`（处理程序入口、录音路径、人工字幕路径共用）：可用返回 `None`；否则返回原因：没记配置 → `configuration.translation_missing` / `configuration.asr_missing`；配置不存在或不是这个用户的 → `configuration.profile_missing`；没有密钥 → `configuration.key_missing`；对应能力（翻译 `translate`、识别 `asr_timestamps`）不是 `supported` → `configuration.capability_unverified`。

**意外出错**（程序或数据库出错，不是模型服务的错误）：

- 这个任务连续出错次数 `error_streak` 加 1，放开租约；到 `worker_job_error_limit`（5）次就自动停止（`stop_on_errors`），否则过 `worker_error_wait_s`（30 秒）再试（`error_retry_at`，领取时遵守）。保存时出错的，补记这次调用的用量（保存和用量一起回滚了）。正常的一轮把次数清零。
- `stop_on_errors(db, job)`：录音任务先结束采集（原因 `internal_error`）、不再收尾、排队的工作作废、临时声音删除；能转为失败就转为 `failed`；“需要配置”只能转为停止，转为 `cancelled`；这两种错误码都是 `job.internal_error`，已生成的字幕保存为部分字幕。已停止、正在收尾的录音任务状态不变（已是结束状态），也不写错误码，只结束收尾（1.16 第 3 条）。都记操作记录。
- 执行器已退出、这一批交不出去：撤回这一批的记号（`human.unplan`）、放开租约，别的处理程序马上可以接着做。

**报到**（`beat`）：每 `worker_heartbeat_s`（5 秒）写一次 `worker_heartbeats`，时间用数据库的 `now()`；失败只记日志。超过 `worker_dead_s`（30 秒）没报到的处理程序视为已中断：它领的任务和工作项立刻可以被别人领。

**维护清理**（`maintenance()`，约每 10 分钟一次）：同一时间只有一个处理程序做（数据库事务锁 `pg_try_advisory_xact_lock`，抢不到就跳过）。按数据库时间：

1. `expire_blocked`：“需要配置”超过 `blocked_expire_h`（24 小时，从最近一次进入算起）→ 停止，错误码 `job.blocked_expired`；录音任务还没处理的声音作废、排队的工作作废、临时声音删除；记操作记录。
2. 删除：超过 `event_retention_hours`（24 小时）的任务事件；过期 1 小时的校验码、Google 登录记录、插件一次性码；1 天前的登录失败（不在锁定中的）、找回密码链接、限流计数、本机测试收件箱、处理程序心跳；30 天前的操作记录；过期或退出超过 30 天的登录。
3. 兜底删临时声音（`audio.purge_finished`，1.4）。
4. 管理后台、看板数据、数据看板、运行状态各自的清理（`admin.purge`、`stats.purge`、`dashboard.purge`、`ops.purge`，1.12）。
5. 另开一个事务（同样只一个做）：发布管理保留期外没发布的上传（`releases.purge`，先提交再删文件）。

**必须一直成立的规则**：

- 同一任务同一时间只有一个处理程序在安排（租约 + `SKIP LOCKED`）；写入前都重新锁住任务、确认租约仍是自己的，所以被收回后也不会写重。
- 模型调用期间不持有数据库锁。
- 每一步都先看当前状态，重复执行没有副作用（中断后别人接手照样对）。
- 意外错误不会让任务一直卡住：连续 5 次自动停止。

**规则出处**：F06.5、DEC-006；F09.2；PLAN-015-v1-B2、C1（Q2、Q3、Q6）、C6；ISS-181 S1、S2 D3、S4；ISS-207。

### 1.2 处理程序执行器

- **代码位置**：`worker/executor.py`（执行器）、`adapters/steps.py`（同一套步骤的同步、异步两种执行方式）。
- **两种方式**（设置 `worker_executor`）：`async`（默认）由执行器完成全部模型调用；`threads` 回到执行槽方式（`worker_slots` 个线程，每个线程同时只做一件，过渡用）。怎么选在 `worker/main.py`（1.1）。

**同一套步骤**（`adapters/steps.py`）：要发请求的规则写成生成器：每到要对外做一件事就交出这件事（一次请求 `Req`），拿回结果（或在原处收到异常）后接着往下走，最后给出结果。

| 方法 | 做什么 |
| --- | --- |
| `drive(steps, do)` | 用普通函数一件一件做（测试连接、执行槽方式）；`do` 抛出的异常原样送回步骤里，由步骤决定接住还是继续抛出 |
| `adrive(steps, do)` | 同上，`do` 是异步函数（执行器） |

所以重试条件、错误归类、用量记录的写法，同步和异步完全相同（翻译 1.6、识别 1.7 都这样写）。

**执行器** `Executor(worker_id, max_inflight, db_threads, ahttp_factory=None, on_done=None)`：一个单独的线程里跑一个异步事件循环，同时等很多个模型回答，等的时候几乎不花 CPU；数据库读写放进少量后台线程，每次都是短事务。

| 方法 | 做什么 | 错误 |
| --- | --- | --- |
| `start()` | 开线程，开始领取 | — |
| `submit(make)` | 主循环交一件工作进来（有字幕视频选好的一批，`main.run_batch`，1.5）。有空位才交；满了就等（每 0.05 秒看一次），按先后，不丢不重 | 执行器已退出 → `ExecutorGone` |
| `poke()` | 叫醒领取（主循环安排出新工作项后调用，不等下一次定时查看） | — |
| `db(fn, *args)` | 在后台线程里做一次数据库读写（事件循环里用） | 原样抛出 |
| `in_use()` | 已占的空位：在途的调用 + 正在领取的（运行状态每 `ops_sample_s` 秒取一次，1.12） | — |
| `idle()` | 没有在途、正在领取、等着开始的（测试和停止时看） | — |
| `alive()` | 线程还在、没有意外错误 | — |
| `stop()` | 正常停止：不再领新的，等手上的（含已交进来、还没开始的）做完、结果写入后返回 | — |

- **空位**：同时在途不超过 `max_inflight`（设置 `worker_max_inflight`，默认 500）。
- **数据库线程**：`db_threads`（设置 `worker_db_threads`，默认 8），不超过本进程连接池总数（`pool_capacity()`）减 5（`RESERVED_CONNECTIONS`，留给主循环、心跳、看板计算、运行记录等）；超过时按可用的数，日志 WARNING。
- **领取没字幕视频的工作项**：有空位就领一个（`engine.claim_one`，规则见 1.3），领到就做（`engine.arun_item`：准备 → 异步调用 → 保存）；没领到或领取出错，等 0.2 秒或被 `poke()` 叫醒再领。领取者编号是“处理程序编号:x”。
- **每件做完**：还空位，再领一次，调 `on_done`（主循环据此马上去安排下一批）。工作自己处理意外错误；连那一步也失败了，只记日志（ERROR），租约到期后照常收回。
- **意外退出**（程序错误）：`error` 记下原因，`alive()` 变为否；主循环据此报错退出（1.1）。不删心跳，别的处理程序过了 `worker_dead_s`（30 秒）按崩溃收回它手上的工作，已发出的调用不重做。

**必须一直成立的规则**：

- 同时在途的模型调用不超过上限；满了就不领新的工作项。
- 等模型回答时不占数据库连接；数据库读写都是短事务，用的线程数不超过连接池能给的。
- 正常停止时，已领到的工作都做完、写入后才退出（每次调用都有截止时间，不会无限等）。

**规则出处**：ISS-181 S1（PLAN-025-v4-S1 D1、D2）。

### 1.3 录音路径：安排与执行

- **代码位置**：`worker/engine.py`（流式字幕引擎，S2a）。按段的规则、读写识别结果在 1.4（`worker/audio.py`），翻译的调用和保存沿用 1.5（`worker/human.py`）。
- **做法**：“安排”和“执行”分开。安排者（`plan_job`）每个任务同时只有一个（按任务的租约，1.1），不调用任何服务、很快结束；执行者（执行器或执行槽，1.2）按“工作项”（`work_items`）领取，每项一次识别或一批翻译，同一任务的多段识别和翻译同时进行。

**安排一次**（`plan_job(db, job)`，任务已锁住；之后约 1 秒、或有新结果时马上再安排）：

1. **已停止**：不收尾，或收尾已超过 10 分钟（`DRAIN_LIMIT`）→ 结束收尾、排队的工作项作废、删临时声音，不再安排。
2. **采集状态**：`awaiting_capture` 收到第一段声音转为 `running`；采集已结束或 5 分钟（`LOST_S`）没有消息 → `failed`（`capture.no_audio`）；否则 5 秒后再看。`running` 而插件 5 分钟没有消息（浏览器关了、崩了）→ 记采集结束，原因 `lost`。
3. **收回卡住的工作项**（`_reclaim`）：租约已过期，或领取它的处理程序已中断（`dead_owner`）。已发出过调用的不重做（可能已收费）：识别这段记缺口（`unknown`），翻译这批还没翻好的句子记为没翻译成功（ISS-157，DEC-011 ①）；没发出过的重新排队。
4. **接着生成时等上一次收尾**（`_wait_drain`，C1 Q5）：同一份字幕比自己早建的任务已停止、还在收尾时，先不处理声音（照常接收），免得同一段识别两次；最多等 `continue_drain_wait_s`（300 秒，从这个任务建好算起），之后照常开始。
5. **处理插件传来的段**（`_plan_cut`）：还有没处理的段或待识别的段时，先检查识别配置能不能用（见下）；能用就一段一段处理（1.4 的按段处理，一轮最多 500 段），超前上限是当前位置 + `lead_limit_s`（30 秒）。
6. **排识别**（`_queue_asr`）：每个待识别段一个识别工作项；已发出过调用、结果未知的段不再排，记缺口。
7. **排翻译**（`_plan_translate`）：已说完、还没在做的句子（1.4）按“当前位置往后先、再回头”的顺序切批（1.6），每批一个翻译工作项。有排队或在做的翻译时也检查翻译配置。
8. **按当前位置重排先后**（`_reprioritize`，拖动后马上改排）。
9. **结束判断**（`_plan_done`）：采集已结束或已停止、没有进行中的工作项、没有待识别的段时，只剩离播放位置太远、没安排的声音作废（时长记进 `beyond_lead_dropped_ms`，不花钱）；没有没翻译的句子就结束（1.4 的“结束”）。另外，任务在进行、没有进行中的工作项、所有句子都已翻译、没有缺口、整段都已处理过 → 记采集结束（原因 `covered`）并结束（循环播放的视频没有“播完”信号，ISS-048）。
10. **推送“字幕已准备到哪里”**：有变化才发 `progress.updated`（浮窗据此决定正在准备 / 自动短暂停 / 自动继续，S2b）。

- **配置检查**（`_ready_profile`）：`profile_ready`（1.1）通过后，再按规则检查服务地址（不查域名，1.8）；不能用时任务在进行就转为 `blocked_configuration`（地址不合规则为 `model.unexpected_redirect`）；停止后收尾中就结束收尾、剩下的作废。执行者发现配置不能用只会放回队列，所以每轮都要在这里检查（ISS-139）。
- **先后**（`priority(pos, epoch, newest_epoch, start_ms, end_ms)`，越小越先）：最新段号里、当前位置往前 10 秒（`BEHIND_MS`）之后的，按离当前位置的远近；其余排在后面（仍会做完，回退时用）。提前拿到的声音的各段号都按最新段号算（`_rank`）。

**领取工作项**（`claim_one(worker_id)` / `claim_item(db, worker_id)`）：

- 候选：排队中、`not_before` 已到、任务在进行或停止后收尾、这个模型配置没有被限流暂停、也没有用满同时数量（ISS-185）。排序：同一任务正在做的少者先 → 先后值 → 编号；一次取 50 个，`FOR UPDATE SKIP LOCKED`。
- 逐个看能不能占用模型配置的名额（`take_budget`）：被限流暂停中的不行；同时在做的已达 min(当前同时数量, 上限) 不行；有每分钟次数上限的按令牌桶（`bucket`：容量为上限的 1/4，至少 1；保证任意 60 秒内不超过上限）。能就领：租约识别 150 秒（`audio.ASR_LEASE_S`）、翻译 `human.CALL_LEASE_S`（550 秒）。
- 上限（`limits(profile)`，设置）：识别 WhisperX 自建 1 个（`whisperx_concurrency`）；Groq 2 个、每分钟 20 次；其他识别 3 个；翻译 2 个；`asr_rpm`、`translate_rpm` 为 0 表示不限每分钟次数。
- 名额自动调整（`budget_result`）：被限流 → 暂停这个配置的新调用（等服务给的秒数），同时数量减半（至少 1）；连续成功 10 次（`OK_TO_GROW`）加回 1 个，不超过上限。名额记在 `provider_budgets`。

**执行一项**（执行器 `arun_item`，执行槽 `process_item`）：

1. **准备**（`item_prepare`，锁住工作项、确认仍是自己领的）：任务已不在进行（也不在收尾）→ “需要配置”时放回队列，其余作废。
   - 识别（`_prepare_asr`）：这段已不是待识别 → 作废；已发出过调用 → 记缺口、不重做；配置暂不能用 → 5 秒后放回队列（`REQUEUE_S`）；配置后来改成不收 Opus 而这段是 Opus → 记缺口、不发；声音找不到 → 记缺口。识别语言：原文语言选定了用它，选了自动时用已锁定的语言（见下）；提示带这一段号里前 3 句原文。
   - 翻译（`_prepare_translate`）：这批里还要翻的句子（去掉已定稿的、被更完整的句子替换掉的）；没有了 → 完成；配置暂不能用 → 5 秒后放回；附带这份字幕里出现在这批原文中的已有术语（最多 30 条），并请模型顺带列出新术语。
2. **调用**：不持有数据库锁；整次调用不超过租约减 20 秒（`human.call_deadline`，留给保存）。
3. **保存**（`item_save`）：先锁任务、再记用量（每次调用都记，工作项被别人收回了也记），再确认工作项仍是自己的才写结果：
   - 识别：限流 → 这段之后重试（不算发出过）、名额暂停减半；连续限流超过 8 次（`human.MAX_RATE_LIMITED`）任务在进行 → `blocked_configuration`，收尾中 → 结束收尾。确定服务没处理（`safe_retry`）→ 等 5、15、45 秒（`RETRY_WAITS`）重试同一段，最多 3 次。任务已在“需要配置”而错误是密钥、余额、模型、地址类（`human.BLOCKING`）→ 放回队列等修好。成功时先把一行里的几句拆开（`split_lines`，ISS-049：句末标点后接大写、数字、引号处拆，缩写不拆，时间按文字长度比例分），再按 1.4 保存；结果写不进（任务已结束）→ 记缺口。成功的还要投票识别语言：原文语言选了自动时，连续 2 段（各至少 3 个词）认出同一种语言，之后锁定告诉识别服务（`asr_language_locked`）。认出的语言换成代码用 `domain/catalog.py` 的 `asr_language_code`（ISS-146）：只用两个字母的代码和 `yue`；认不出的、不在识别服务语言表里的、三个字母的（如 `haw`）和 `jw` 都不送，免得服务不认、整段识别失败。
   - 翻译：限流且一句都没翻好 → 同识别的限流；确定服务没处理且一句都没翻好 → 5、15、45 秒重试；任务已停止（不收尾）→ 结果只记用量；调用期间原文行被更完整的句子替换掉的，那几句译文不写回（ISS-046）；任务在“需要配置” → 已付费的译文照常保存、不改状态；其余按 1.4 / 1.5 保存。合格的术语（1.6）存进 `glossary_terms`，每份字幕最多 200 条。
   - 保存后 `run_after` 改为现在，安排者马上再安排。
4. **意外出错**（不是模型服务的错误，`_item_error`）：保存时出错的先补记用量；已发出过调用的按收回的做法记缺口、不重发；准备时出错的过 `worker_error_wait_s`（30 秒）再试，连续 `worker_item_error_limit`（3）次就不再做（识别记缺口、翻译记没翻译成功）。

**运行状态**：没字幕视频的排队等待（`queue` 的 `asr`、`translate`）在这里记：从可以开始（建立、放回队列、`not_before`、限流暂停结束中最晚的）到真正开始调用，扣掉用户自己的模型“同时数量已满”的时段。按编号抽样（`sampled_key`：1 / `ops_queue_sample_n`，设置 `ops_queue_enabled` 关时都不抽）；“已满”的起止（`provider_fullness`）由一个后台线程在领取、保存提交后写，只留最近 `ops_full_log_s` 秒、最多 `ops_full_log_max` 段，出错只记日志，不影响领取和保存（S4 修订 2、11、12、13）。

**必须一直成立的规则**：

- 识别一旦发出调用、结果未知，不再重做（不重复收费），记缺口；只有确定服务没处理的失败才自动重试（最多 3 次）。
- 同一份字幕已识别过的视频时间不再识别；只安排当前位置往后 30 秒以内的声音（用户 2026-10-11 选 30 秒）。
- 安排者不调用服务；执行者调用期间不持有数据库锁，写入时先锁任务、再确认工作项仍是自己的。例外：准备识别、要把一段记为缺口时（`_prepare_asr` → `_gap`）只锁了工作项和识别段、没先锁任务，提交时写缺口记录要在任务行上加共享锁，和删除同时进行时会互等（ISS-233 实测，见 api.md 4.9）。
- 任务停止后在途的结果只记用量；“处理完已收到的声音”（收尾）期间照常写入。
- 每个模型配置同时在做的调用不超过上限，被限流时自动减半。

**规则出处**：S2a（PLAN-004-v3-S2a，Q3）、S2b；F07.3；F09.2；F09.3；PLAN-015-v1-A3、C1（Q2、Q3、Q5）；ISS-046、ISS-048、ISS-049、ISS-139、ISS-157、ISS-185、ISS-187；ISS-181 S1、S4。

### 1.4 录音路径：声音段处理

- **代码位置**：`worker/audio.py`（读写数据库：建识别段、保存识别和翻译、结束任务、清理临时声音）；`domain/audio_rules.py`（纯规则：时间换算、先不处理哪些、已识别的不重复、句子说完没有、重复句、整段完整）；`domain/ogg.py`（OGG/Opus 文件结构）。
- **和别的模块**：什么时候安排、怎么排队调用在 1.3（`worker/engine.py`）；声音怎么上传见 [api.md](api.md) 3.9；插件怎么切段见 3.6。
- **前提**（ISS-181 S3）：语音检测、切段、Opus 编码都在插件里做，每段约 6–10 秒、切在停顿处；说话不足 0.3 秒的段插件报“静音”、不带声音；插件已去掉段首不说话的部分（送识别起点 `audio_start`）。后端不解码、不做语音检测。

**用到的数据**（字段含义见 `models.py`）：`job_chunks`（插件传来的一段：段号 `epoch`、帧范围、格式 `opus` / `wav` / `silent`、送识别起点、时间点 `media_intervals`、来源 `a` / `b` / `c`、插件切下时已闲了多久 `idle_ms`；`stage` 为 `received` 收到 → `cut` 已决定怎么处理 → `done` 声音可删，或 `dropped` 作废）；`asr_segments`（决定送识别的一段：`pending` 待识别、`done` 已识别、`silent` 静音、`covered` 已覆盖、`failed` 失败、`unknown` 结果未知）；`processed_intervals`（已处理的视频时间，含缺口）；`source_cues`（识别出的句子）。

**时间换算**（`audio_rules`）：

- 帧号 = 16 kHz 样本序号（`SAMPLE_RATE`）。`media_ms(anchors, frame)`：取这一帧之前最近的时间点（插件记的“帧号 → 视频毫秒、倍速”），按倍速推算，再扣固定延迟（时间点带 `l` 时按 `l` 扣，否则 80 毫秒 `LATENCY_MS`；提前拿到的声音带 `l = 0`）。`frame_at` 反过来找帧号。
- `cue_span(anchors, start_frame, start_s, end_s)`：识别结果的一句（相对这段声音的秒数）→（开始帧号，开始视频毫秒，结束视频毫秒），短于 0.2 秒的补到 0.2 秒。

**按段处理**（`_take`，engine 安排时一段一段调）：

- **先不处理**（`defer`、`jumped_over`）：边看边录的（来源 `c`）只看最新段号，开始时间超过“当前位置 + 30 秒”（超前上限，engine 给）的先不处理；提前拿到的声音（来源 `a`、`b`）不在“当前位置往前 60 秒 ～ 超前上限”之内的先不处理。提前拿到的声音往前拖过了一大段（这一段号里最早还没处理的部分早于当前位置往前 60 秒）时，末尾不晚于当前位置往前 2 秒的段先跳过，声音保留，回退到那里再处理（ISS-060）。
- 旧方式的原始声音（升级前留下的、不是 `opus` / `wav` / `silent`）：作废、记缺口（S3 D8）。
- 提前拿到的声音、接着生成（F09.3）：开头已识别过的部分记为“已覆盖”（`covered_head`）；末尾伸进已识别部分的截掉（`trim_tail`），截掉的再按“开头已识别”处理；截剩不到 1 秒的不送识别（避免识别服务凭空编出文字）。
- 每段怎么处理由 `segment_status` 定：插件报静音，或送识别起点已在段尾之后 → `silent`；这段视频时间整段已识别过（拖回去重看）→ `covered`；其余 → `pending`，由 engine 排进识别。
- “已识别过的视频时间”按同一份字幕下所有任务算：已识别、确认静音的，加上还在进行的任务里排队、识别中的；已结束任务留下的“待识别”段不算（接着做时要重新识别）。相邻两段之间换算差出的 50 毫秒以内的缝算连着（`SEAM_MS`）。
- 不送识别的段（静音、已覆盖）也记为已处理。

**读声音**（`read_segment(job_id, c, start, end)`）：读出要送识别的那部分（不早于送识别起点），返回（声音，实际第一帧）。整段不用截时原样返回插件传来的文件；Opus 按包截（`ogg.trim`，不解码），WAV 按样本截。文件找不到、截不出来 → `MissingAudio`；engine 准备识别时（1.3）接住，把这一段记为失败、记缺口（不当静音、不送识别，PLAN-015-v1-A4）。`drop_missing` 只用在按段处理时遇到旧方式的原始声音：把这几包作废、时长记进缺口。

**识别**：`call_asr(plan, http)`、`acall_asr(plan, http)` 按一次识别的准备结果 `AsrPlan` 调 1.7，返回 `AsrResult`，不抛错：失败写在结果里（错误码、`retry_after`、`outcome`、`safe_retry`）。`record_asr_usage(db, plan, res)`：每次尝试记一条用量（`asr`、声音时长、结果、错误码、服务商请求编号）。

**保存识别结果**（`apply_asr(db, job, plan, res)`）：锁住这一识别段，只处理还在 `pending` 的；任务在进行、停止后收尾、或“需要配置”时都保存（已付费的结果照常保存，ISS-043）。

| 结果 | 做什么 |
| --- | --- |
| 限流 | 这段之后重试（不算一次尝试）；等 `Retry-After` 给的秒数，没给按 min(120, 5 × 2^min(n, 5)) 秒（n 为连续限流次数）；连续超过 `human.MAX_RATE_LIMITED` 次并且任务在进行 → `blocked_configuration`（`model.rate_limited`，`purpose` 为 `asr`）；否则任务在进行时发 `job.warning`（`code` 为 `model.rate_limited`、`retry_after_s`）。记 `capture.wait_until` 和 `run_after`。录音路径实际走不到这一行：engine 保存时先接走了限流（1.3、1.16 第 2 条） |
| 密钥失效、余额不足、找不到模型等（`human.BLOCKING`） | 任务在进行 → `blocked_configuration`（`purpose` 为 `asr`），这段留着修好后重试；停止后收尾中 → 剩下的声音都作废（`_drop_audio`） |
| 其他失败（超时、结果未知、服务出错、格式不对），或这一段号没有时间点 | 这段记 `unknown`（结果未知）或 `failed`，记缺口；失败原因计数记进字幕的生成信息（`asr_failed_reasons`、`asr_failed_segments`）；**不自动重做**。发的是 Opus 而服务拒收（4xx 归为 `model.invalid_response`、服务没处理，`rejected_format`）→ 这个识别配置记为不收 Opus（`capabilities.asr_opus` = `unsupported`），之后建任务、上传的回答都让插件改传 WAV（S3 D7） |
| 成功 | 记用到的识别模型；认出的语言按说话时长累计、取最多的（`vote_language`，ISS-065）；每句：清理文字，换算成视频时间，和其他段已有的句子比较（`place_cue`，见下），句子编号 `a{段号}.{开始帧}`（同号已有就不重复写），文字最多 1000 字；这段记 `done` |

- `place_cue(m0, m1, olds, edited)`（拖回去重看、循环播放时同一段视频时间会再录一次）：碰到用户改过或补写的行（F10.8）→ 不新增，那些行永远不删；开头或结尾任一边比已有片段多出 0.5 秒以上（更完整）→ 新增，并替换被它盖住 70% 以上的旧句（连同译文）（ISS-046）；70% 以上的时间已有字幕、又不更完整 → 不新增；其余新增。
- 最后：已处理完的临时声音标为可删（这次保存提交后才删文件），`run_after` 改为现在（engine 马上接着安排）。

**哪些句子可以翻译**（`_ready_sentences`）：按段号分开合句（一句不跨段，合句规则 1.6）；已定稿的、翻译失败已记缺口的不再翻。上一次留下的句子（接着做，段号小于本任务起点）都算说完；其余按 `is_settled`、`ready_groups`：采集已结束或任务已停止、已有更新的段号，或这一段号没有待识别和没处理的段、并且已安静 4 秒（`SETTLE_S`，按最后收到的一段的收到时间加插件报的 `idle_ms` 算）→ 最后一句也算说完；否则最后一句以句末标点结尾才算说完。

**保存翻译**（`apply_translation`）：按 `human.apply`（1.5）。停止后收尾中连续限流超过上限、或翻译服务不可用（`human.BLOCKING`）→ 不再收尾，剩下的句子不翻。

**结束**（`_finish`，engine 判断可以结束时调）：

- 已停止（收尾完）：结束收尾，发 `progress.updated`，删临时声音。
- 一段声音都没收到 → `failed`（`capture.no_audio`）。
- 接着做的任务（F09.3）：同一份字幕所有任务合起来整段都已识别或确认静音、没有翻译失败的句子、没有没翻译的原文 → `completed`，否则 `partial`。
- 其余：采集结束的原因是看完（`ended`）或整段已处理完（`covered`），并且整段都已处理过，并且没有断网丢的声音、没有识别失败或结果未知的段、没有翻译失败的句子 → `completed`，否则 `partial`。
- 整段都已处理过（`whole_covered`）：要知道视频时长；播放位置曾超过登记时长 2 秒以上的（如片头广告时取到了广告的长度）一律不算；开头、结尾各 3 秒以内，中间 3 秒以内的空隙没处理都算处理过（2026-10-17 用户决定）。

**临时声音**：所在的段处理完（识别成功、静音、已覆盖或失败）、这次保存提交后删除；任务结束时整个目录删除并在登记记录上写删除时间（`discard`，做法在 `app/audio.py`）。`purge_finished(db)`（维护清理，1.1）兜底：

- 登记了还没删的：任务已结束 15 分钟以上、已过最晚删除时间、或任务已不存在 → 删除并写删除时间；任务仍在进行但已过最晚删除时间 → 还没处理的声音作废、记缺口，排队的识别作废（`_expire_running`）。
- 声音目录里没有登记的：任务不存在或已结束 15 分钟以上 → 删除（有任务的补一条已删除的记录）；任务还在进行 → 补登记。
- 删掉已结束 15 分钟以上任务的已处理段记录。删除失败的下次再试。

**OGG/Opus**（`domain/ogg.py`，RFC 3533、7845、6716；只看结构、不解码）：

| 方法 | 做什么 | 错误 |
| --- | --- | --- |
| `parse(data)` | 读出并检查：页头、校验值、同一条流、页序号连续、首页只有 OpusHead、第二个包是 OpusTags、末页标结束；单声道；每包不超过上限；声明的长度不超过包里实际有的，末尾没有多出一整包以上，长度是 16 kHz 样本的整数倍。返回 `Opus`（包、pre-skip、真实长度） | 不合格 → `ValueError`（上传时回答见 api.md 3.9） |
| `trim(data, drop_16k, keep_16k)` | 去掉开头 `drop_16k` 个样本、只留其后 `keep_16k` 个，不解码：开头多留 4 包预热（`PREROLL`）、用 pre-skip 精确去掉，末尾用末页位置精确截掉。返回（新文件，新文件第一个样本在原声音里的位置） | 超出范围、pre-skip 太大 → `ValueError` |
| `mux(head, packets, samples_16k, tags=None)` | 重新封装：首页 OpusHead、第二页 OpusTags，之后每页最多 50 包 | 页太大 → `ValueError` |
| `packet_samples(p)` | 一包的时长（48 kHz 样本数），按包头一字节算，不假设固定 20 毫秒 | 包不合格 → `ValueError` |

- 时间单位：OGG 里一律按 48 kHz；末页位置 = pre-skip + 真实长度 × 3。

**必须一直成立的规则**：

- 识别超时、结果未知的段记为缺口，不自动重做（不重复收费）；已识别的视频时间不再识别（同一份字幕下所有任务合起来算）。
- 找不到的声音记为缺口，不当静音。
- 用户改过、补写的句子永远不删。
- 模型调用期间不持有数据库锁：安排时加锁，调用时不锁，保存时加锁并确认租约。
- 保存结果前先锁住这份字幕（`subtitle_versions` 那一行）；复制一份字幕（api.md 3.10）也先锁住它，所以复制要等处理程序这次保存提交，复制到的内容是一致的（R4 审查建议-2）。人工字幕路径（1.5）、engine（1.3）同样。
- 后端不解码、不做语音检测；声音长度用后端核对过的样本数。

**规则出处**：F07.3；F09.2；F09.3；F10.8；ISS-043、ISS-046、ISS-060、ISS-065；PLAN-015-v1-A4；ISS-181 S3（D2–D8）；M4.2；2026-10-17 用户决定（整段完整的容差）。

### 1.5 人工字幕路径

- **代码位置**：`worker/human.py`。
- **管哪些任务**：视频自带字幕的任务（来源 `human_caption`，或 X 平台自动字幕 `platform_auto`，ISS-085）：等插件上传字幕 → 分批整句翻译 → 保存与推送 → 结束。保存译文的做法、几个公用方法（`apply`、`build_plan`、`record_usage`、`add_failed`、`profile_for`、`call`）录音路径也用（1.3、1.4）。
- **每次只处理一批，分三步**，模型调用期间不持有数据库锁：① 安排（加锁）：确认状态和配置，选出下一批，把任务租约延长到够一次调用；② 调用（不锁）：请求翻译、检查结果，不合格的只重新请求一次；③ 保存（加锁、确认租约仍是自己的，1.1 的 `_save_step`）：记用量，译文和推送事件在同一个事务里保存，没翻译成功的句子记缺口。

**等字幕**：

- `after_probe(db, job)`（配置检查通过后，1.1）：已有原文就转为 `running`；否则转为 `awaiting_capture`，最多等 120 秒（`TRACK_WAIT_S`）。
- `awaiting_step(db, job)`：插件上传了就转为 `running`；等满 120 秒还没有 → `failed`（`source.track_missing`）。
- 接着做的任务（F09.3）：这份字幕本来就有原文，要等插件这次上传、核对和原来相同后才开始（作者改过时以 `source.changed` 结束，api.md 3.9）。

**选下一批**（`plan_batch(db, job)`，返回 `Plan`、补标点的 `PunctPlan`，或 `None`）：

1. 原文按 1.6 合成句子；已定稿的、已记缺口的不再翻。
2. 上一位处理程序选出一批后没能保存（崩溃、调用超时被别人接手）：那次调用结果不确定，**不再发**，这批里还没定稿的句子记为没翻译成功（ISS-162，DEC-011 ①）。“正在调用的一批”记在任务的 `capture.in_flight`。
3. 没有要翻的了 → 结束：一句都没失败 → `completed`；一句都没成 → `failed`（`translation.all_failed`）；其余 `partial`。先发 `progress.updated`。
4. 原文几乎没有标点时先补标点（见下），只翻整句都已补完的句子。
5. 按 1.6 的顺序：先翻当前位置往后的，翻完再从开头翻前面的（一批不跨过“回头”处）。你正等着的那一批（第一句就是当前位置所在或下一句：刚开始、拖到没翻译的地方、播放追上了进度）只取 8 句，第一句更快到（ISS-180）；其余每批最多 40 句、3000 字。
6. `build_plan`：取翻译配置（`profile_for`：不能用时任务转为 `blocked_configuration`，地址不合规则为 `model.unexpected_redirect`，不查域名）；带前 5 句原文作上下文、紧挨着的前一句和它已保存的译文（重新请求时用）；原文语言、目标语言、领域；延长任务租约到 `CALL_LEASE_S`（550 秒）。

**调用**（`call(plan, http)`、`acall(plan, http)`，规则写一份、同步异步共用，1.2）：

- 按 1.6 发请求、逐句检查；回答里有抄回的原文开头结尾时做错开检查：从第一句对不上起，这一批后面的译文都不用，交给重新请求（ISS-132）；模型没按格式抄回时不做这项检查（记 `echo_missing`）。
- 不合格的句子**只重新请求一次**，每次最多 10 句，附上紧挨着的前一句和它的译文；重新请求的结果只是在重复前一句、前一句原文又没说完 → 算“已并入上一句”，不算失败（ISS-033、PLAN-015-v1-C3 Q4）。
- 多行的句子按 1.6 检查模型按行给的译文，不合格的保存时按比例拆行（记 `line_split_fallbacks`）。
- 调用出错（`CallError`）：限流、密钥 / 余额 / 模型 / 地址类（`BLOCKING`）之外的错误（重试后仍失败、结果未知、格式不对、拒答），这一批还没翻好的句子记为没翻译成功，不重做。
- 结果 `Result`：合格的译文、按行的译文、并入上一句的、没翻译成功的句子、术语、错误码、`retry_after`、`safe_retry`，以及各种计数；每次请求记在 `attempts`。

**保存**（`apply(db, job, plan, res, draining=False)`）：

- 任务不在进行（也不是收尾中 `draining`）→ 只记用量，不写字幕。
- 合格的句子：按行写译文（`upsert_cue`，已定稿，句子编号是第一行的编号）；并入上一句的几行写空译文、句子编号记为上一句的（浮窗当成同一句显示，不记缺口）；没翻译成功的记缺口（`add_failed`，见下）。
- 生成信息（`generation_metadata`）记：用过的翻译模型（`translation_models`，接着做换了模型两个都记，`used_models`）、提示版本（`prompt_versions`，`record_prompt`）、`failed_cues`、`merged_sentences`、`refused_cues`、`numbers_flagged`（数字不一致的句数，只提示）、`misaligned`、`copied_untranslated` 等计数；模拟模型写的标 `simulated`（真实模式下不作为已保存字幕再用，ISS-031 ⑤）。
- 限流：连续限流次数加 1，等 `Retry-After` 给的秒数，没给按 min(120, 5 × 2^min(n, 5)) 秒；超过 8 次（`MAX_RATE_LIMITED`）并且不是收尾中 → `blocked_configuration`（`model.rate_limited`，`purpose` 为 `translation`）；否则发 `job.warning`（收尾中不发），`run_after` 推到等完，有字幕视频另记 `capture.wait_until`（任务信息的 `rate_limited` 只看它，ISS-206）。
- 不是限流：清掉 `wait_until`（只对有字幕视频；录音路径的等待由 `worker/audio.py`、`engine.py` 自己记，这里不碰）；有合格译文时连续限流次数清零；发 `progress.updated`；错误是密钥 / 余额 / 模型 / 地址类并且不是收尾中 → `blocked_configuration`；否则 `run_after` 改为现在，马上安排下一批。
- `add_failed(db, job, meta, sentences)`：每句记一条翻译缺口（之后不再排这一句），行数加进 `failed_cues`；有字幕视频另发 `cue.failed`（这些句子的时间段：插件开头等第一句时把它们算“已准备好”，ISS-179）；录音路径不发。
- `record_usage(db, plan, res)`：每次请求一条用量（`translate`，token 数、结果、错误码、请求编号），不记字幕正文和密钥；补标点也记为翻译。配置或任务在调用期间被删了，用量照记、不再关联（ISS-043、F10.5）。

**补标点**（ISS-086，M4.6；规则见 1.6）：

- 状态记在原文轨道上（`origin_evidence.punct`），同一条原文只补一次（另一种语言再用时直接用补过的）。第一次看到时决定：原文有标点 → 不补；这条原文已经有译文 → 不补（补了会改变已翻译句子的划分）；否则按 80 行一批补。
- 先补当前位置所在的那一批，再往后，最后回到开头；补完一批就先翻译这一批里的句子（整句和前后各一行都在已补完的批里）。补的时候占住这一批（带编号和到期时间），别的任务等 2 秒再看。
- 补失败（检查不通过、超时、出错、被拒、限流）不挡翻译：那一批照原样翻译，不重试；密钥 / 余额类错误和翻译一样转为“需要配置”。补的时候处理程序崩溃或占用到期 → 结果不确定，按补失败（`unknown`）照原样翻译，不再补（ISS-162）；占用它的任务已不在进行 → 立即放开，留给之后的任务。
- 调用 `call_punct`、保存 `apply_punct`（`call`、`apply` 遇到补标点的一批时转给它们）。写回前核对原文没被改过（改过记 `changed`、不写）；先锁这一份字幕、再锁原文轨道（与复制字幕同一顺序，F11.3）。
- `unplan(db, job)`：选好的一批没发出调用（执行器已退出）时，撤回“正在调用”的记号和这个任务的补标点占用。

**其他**：`epoch_of(cue_id)`：录音路径的原文行编号是 `a<段号>.<帧号>`，取出段号；人工字幕为 0。`call_deadline(lease_s)`：整次调用最多用到租约到期前 20 秒（`CALL_MARGIN_S`），留给保存（C1 Q2）。

**必须一直成立的规则**：

- 已保存（定稿）的句子不会再次翻译；结果不确定的一批不再发，记为没翻译成功。
- 任务停止后，在途结果只记用量、不写字幕（录音路径收尾中除外）。
- 每次调用都记用量，不记正文和密钥。
- 保存前先锁住这份字幕（与 1.4 同一条规则：复制字幕要等这次保存提交）。

**规则出处**：F07.2；F09.3；ISS-033、ISS-043、ISS-085、ISS-086、ISS-132、ISS-162、ISS-179、ISS-180、ISS-206；DEC-009、DEC-011 ①；PLAN-015-v1-C1 Q2、C3 Q4、Q6；ISS-181 S1。

### 1.6 字幕翻译规则与调用

- **代码位置**：规则在 `domain/translation.py`（纯规则，不连数据库、不联网）；发请求在 `adapters/translate.py`。
- **谁在用**：处理程序的人工字幕路径 `worker/human.py`（1.5）和录音路径 `worker/engine.py`、`worker/audio.py`（1.3、1.4）按这里的规则合句、分批、发请求、检查结果；测试连接 `adapters/models.py`；`domain/audio_rules.py`、`domain/sentences.py`、`app/library.py`、`app/source_track.py` 用其中的几个小方法。

**整句合并与拆回**：

| 方法 | 做什么 |
| --- | --- |
| `Cue`、`Sentence` | 一行字幕（编号、起止毫秒、文字）；一句（编号 `s1`、`s2`……、几行；起点、终点、整句文字按行算出） |
| `group_sentences(cues)` | 按时间顺序把连续几行合成一句（ISS-033）：上一行以句末标点结尾、或两行间隔超过 1.5 秒（`MAX_GAP_MS`）就断开；满 4 行（`MAX_SENTENCE_CUES`）或超过 15 秒（`MAX_SENTENCE_MS`）时，上一行以逗号类标点结尾就断开；满 4 行或超过 25 秒（`HARD_SENTENCE_MS`）还没断开的，在这一句最后一个逗号处断开，没有逗号就在行间停顿最长处断开（停顿不足 0.3 秒则整段作为一句）。插件浮窗 `overlay/model.ts` 的 `groupSentences` 用同样的规则 |
| `join_lines(parts)` | 几行拼成发给模型的整句：两边都是中日文字或中日文标点时直接相连；接口处是弯引号、破折号、省略号时看两侧最近的字；其他加一个空格。与插件浮窗 `needsSpace` 同一规则（PLAN-015-v1-C3 Q3） |
| `split_translation(text, cues)` | 把整句译文按各行原时长的比例拆回各行：在比例位置附近找断点，先找标点后面，再找空格，再找中日韩虚词后面（`soft_break`），再放宽范围找；拆不出来（译文太短、有空行）整句放第一行、其余行为空 |
| `check_lines(sentence, text, lines)` | 模型按行给出的译文合格就用：行数相同、每行都有文字、合起来与整句译文相似度不低于 0.9（`LINES_MIN_SIMILARITY`）；否则返回 `None`，退回 `split_translation`（DEC-009） |
| `soft_break(text, i)` | 中日韩文字之间没有标点和空格时，`i` 处能不能断开：常见虚词之后，或“很、更、最”之前（“变更”等例外） |
| `clean_text(s)` | 控制字符换成空格，合并空白 |
| `word_count(text)` | 词数：按空格分的词照数；不用空格分词的文字（中文、日文假名、泰文等）每 2 个字算 1 个词 |

**顺序、分批与提示**：

| 方法 | 做什么 |
| --- | --- |
| `order_from(sentences, position_ms)` | 先处理包含或晚于当前播放位置的句子，再回头处理前面的 |
| `make_batches(pending, max_sentences=None)` | 切批：每批不超过 `max_sentences` 句（不填为 40，`BATCH_SENTENCES`）并且不超过 3000 字（`BATCH_CHARS`）。调用方另有：人工字幕路径在当前位置这句还没译文时这一批只取 8 句（`FIRST_BATCH_SENTENCES`，ISS-180）、带前 5 句作上下文（`CONTEXT_SENTENCES`）；重新请求每批最多 10 句（`RETRY_BATCH`） |
| `build_prompt(batch, context, target_language, domain_id, custom_text, previous=None, glossary=None, want_terms=False)` | 给出（系统提示，用户内容）。字幕正文只放在 JSON 数据里，提示要求不执行其中的指令。多行的句子同时要求按行给出译文；每句另外抄回原文开头、结尾各 3 个词（没有空格的取 6 个字）。领域按 `DOMAIN_TEXT`；自定义领域取用户写的前 200 字。`previous`：重新请求时给出紧挨着的前一句和它已有的译文，要求不要重复。`glossary` / `want_terms`：录音路径附带术语表，并请模型顺带列出本批术语 |
| `PROMPT_VERSION`、`PROMPT_VERSION_GLOSSARY` | 提示的版本号（4、5；带术语表的用后者），记进字幕版本的生成信息（`meta.prompt_version`） |

**解析与检查**（模型的回答是不可信数据）：

| 方法 | 做什么 |
| --- | --- |
| `parse_items(content)` | 取 `items` 里每条的编号和译文（容忍代码块包裹）；格式不对为 `None`。同一编号出现几次以最后一条为准 |
| `parse_lines(content)`、`parse_echo(content)` | 取按行译文；取抄回的原文开头、结尾 |
| `evaluate(batch, items, target_language, source_language=None)` | 逐句 `check_item`，返回（合格译文，不合格的句子）；多出的编号忽略 |
| `check_item(source, target, target_language, source_language=None)` | 合格为 `None`，否则给出问题：`empty` 空；`no_text` 原文有文字、译文只有标点；`too_long` 长于原文 4 倍加 40 字；`wrong_language` 原文至少 3 个字母时，目标是中日韩粤而译文没有中日韩文字（原文至少 4 个词才查），或目标不是中日韩、原文里有中日韩文字，而译文里中日韩文字多于字母数的一半；`untranslated` 与原文规范化后完全相同、原文至少 4 个词，又不属于可以照抄的情况（同一种语言、拼写几乎一样的语言组 `SIMILAR_LANGUAGES`、每个词大写开头的名字或标题、网址邮箱、字母不到一半、像代码） |
| `numbers_differ(source, target)` | 原文和译文的数字不一致（只作提示，不判失败） |
| `echo_matches(source, head, tail)`、`first_misaligned(batch, good, echoes)` | 错开检查（ISS-132）：抄回的开头、结尾在原文相应位置按顺序能找到至少 80%（`ECHO_MIN_SIMILARITY`），其中的数字必须原样在；对不上说明译文放错了句子。开头、结尾各自判断（ISS-257）：整段抄回对不上、又超过提示要求的长度（`ECHO_WORDS` = 3 个词，原文没有空格时 `ECHO_CHARS` = 6 个字；按词还是按字看原文，纯符号不算词）时，只取要求的那一部分按同一规则再比一次，通过也算对上；抄回整段全是符号的那一段不比，只看另一段。`first_misaligned` 给出一批里第一个“译文合格但抄回对不上（或没抄）”的位置 |
| `repeats_previous(target, previous_translation, previous_source)` | 重新请求的译文只是在重复前一句已有译文，并且前一句原文没说完（结尾不是句末标点）：这时不保存（ISS-033、PLAN-015-v1-C3 Q4） |

**术语表**（录音路径，S2a）：`parse_terms` 取模型顺带列出的术语；`valid_terms(batch, terms, good)` 只收长度不超过 80 字、术语原文出现在某一句原文里且译法出现在这一句合格译文里的，每批最多 10 条（ISS-144）；`term_key`、`term_in`、`term_used` 是匹配规则：拉丁字母按整词，中日韩文字按子串，中日韩文字算词的分界（ISS-161）。

**补标点**（ISS-086，M4.6）：原文几乎没有标点（行尾带句末或逗号类标点的行不到 20%，`needs_punctuation`）时，先请模型只加标点（`build_punct_prompt`，每次 80 行 `PUNCT_WINDOW`），再逐行检查（`check_punctuated`：字一个不能变，只能多出标点和空格、改大小写，原有标点一个不能少，长度不超过原文 2 倍加 20 字）；`punctuate_window` 一批里有一行不合格、缺行或格式不对，就整批不补。

**发请求**（`adapters/translate.py`）：

| 方法 | 做什么 | 错误 |
| --- | --- | --- |
| `http_client()`、`async_http_client()` | 翻译用的连接：每步最多等 90 秒（`TRANSLATE_TIMEOUT_S`），连接 10 秒；不跟随跳转；连接时检查地址（1.8） | — |
| `translate(http, protocol, endpoint, model, key, system, user, attempts, op="translate")`、`atranslate(...)` | 按协议发一次翻译请求，返回模型输出的文字（由调用方解析检查）。每次尝试记进 `attempts`（含 token 数）；`op` 为用量记录的名称（真正翻译 `translate`，测试连接另给） | `CallError`（`model.*`）；服务已回答之后才判断出的失败会记在最后一次尝试上 |

| 协议 | 请求 | 用量 |
| --- | --- | --- |
| `openai_compatible` | `POST {地址}/chat/completions`，`temperature` 0，要求 JSON 回答；被拒（归类为 `model.invalid_response` 且服务没处理）时去掉这两项再发一次 | `prompt_tokens`、`completion_tokens` |
| `gemini` | `POST {地址}/v1beta/models/{模型}:generateContent`，要求 JSON 回答；去掉“思考”部分 | 输出 = 正文 + 思考的 token（按输出收费时思考也算） |
| `anthropic` | `POST {地址}/v1/messages`，`max_tokens` 16000 | 拒答（`stop_reason` 为 `refusal`）按服务给的 token 记用量，报 `model.refused` |

其他协议 → `model.invalid_response`（不发）。

**必须一直成立的规则**：

- 字幕正文只作为 JSON 数据交给模型；模型回答逐条检查，不合格的不进结果，不用猜测的文字填充。
- 合句规则与插件浮窗相同（有测试对照）；整句拼接规则与插件浮窗相同。
- 发送规则（重试、归类、大小上限）全部沿用 1.8，不在这里另写。

**规则出处**：需求 8.2、M0-D4；DEC-009；ISS-033、ISS-086、ISS-132、ISS-144、ISS-145、ISS-146、ISS-161、ISS-180；PLAN-015-v1-A+ Q3、Q5，C3 Q3、Q4；ISS-181 S1。

### 1.7 语音识别调用

- **代码位置**：`adapters/asr.py`。
- **谁在用**：录音路径 `worker/audio.py`（1.4）；测试连接 `adapters/models.py`（`request`、`parse_segments`、`to_wav`）；模拟模型服务 `adapters/fake_provider.py`（`audio_seconds`）；说明页的数（`NO_SPEECH_PROB`、`LANGUAGE_MAX`，api.md 3.6）。

| 方法 | 做什么 | 错误 |
| --- | --- | --- |
| `http_client()`、`async_http_client()` | 识别用的连接：每步最多等 60 秒（`ASR_TIMEOUT_S`），连接 10 秒；不跟随跳转；连接时检查地址（1.8） | — |
| `request(http, protocol, endpoint, model, key, audio, fmt, samples, language, prompt, attempts, op="asr")` | 发一次识别请求，返回服务的原始 JSON（不检查逐段结果）。`openai_compatible`：`POST {地址}/audio/transcriptions`，表单带模型、`verbose_json`、按段给时间，有语言带语言，有提示带最后 400 字；`whisperx`（自建）：`POST` 到地址本身，只发文件。文件是 `audio.ogg`（Opus）或 `audio.wav`。每次尝试都记声音时长（样本数 ÷ 16000） | 协议或格式不对 → `model.invalid_response`（不发）；其余同 1.8 |
| `transcribe(...)`、`atranscribe(...)` | `request` 再检查逐段结果，返回（逐段结果 `Segment` 的列表，服务判断的语言）。语言名称是字符串且不超过 35 字（`LANGUAGE_MAX`）才用。每次实际发出的请求（含重试）把声音字节数记进运行状态（1.12；回答 530、3xx 的没算进去，1.16 第 1 条） | 同上；结果不合格 → `model.invalid_response`，记在最后一次尝试上 |
| `parse_segments(data, duration_s)` | 检查逐段结果：`segments` 是列表，每段起止是数字、文字是字符串；开始时间在 0 到“时长 + 1 秒”之间、结束不早于开始，否则整段不合格。“没人说话的概率”大于 0.6 且平均置信度低于 -1 的段去掉（识别服务在音乐、静音处编出的文字）。起止时间截到声音末尾 | `model.invalid_response` |
| `to_wav(pcm, sample_rate=16000)` | 16 位单声道的声音包成 WAV | — |
| `audio_seconds(data)`、`wav_seconds(data)` | 从请求内容里读出声音长度（OGG 读最后一页的位置，WAV 读头部）；只给模拟服务和测试用 | — |

**必须一直成立的规则**：

- 声音原样发出（插件切好、压缩的 OGG/Opus 或 WAV），后端不解码、不重新编码；长度用后端核对过的样本数，不信插件，也不靠识别服务的回答（ISS-181 S3）。
- 识别结果是不可信数据：每段时间都必须在这段声音之内。不给逐段时间的服务不能用于字幕（测试连接已检查，这里再查一次）。
- 测试连接的请求不计入运行状态的声音字节数。

**规则出处**：F07.3；ISS-181 S3、S4 D2；ISS-126。

### 1.8 调用模型服务与地址安全检查

- **代码位置**：地址规则 `domain/endpoints.py`；发送规则 `adapters/http_call.py`（测试连接、翻译、识别共用，同步、异步共用）。
- **谁在用**：保存模型配置、测试连接 `app/profiles.py`（api.md 5.4）；处理程序调用前 `worker/engine.py`、`worker/human.py`；翻译 1.6、识别 1.7、测试连接 `adapters/models.py`；模型管理 `domain/models_catalog.py`（`normalize_endpoint`）；发信 1.13（`ip_blocked`）；后端服务和处理程序启动时 `check_guard`。

**地址规则**（`domain/endpoints.py`）：

| 方法 | 做什么 | 错误 |
| --- | --- | --- |
| `normalize_endpoint(raw)` | 规范写法：去首尾空白；协议和主机小写；去掉默认端口（https 443、http 80）、末尾斜杠 | 不是带主机的 http / https 地址、带账号密码、带查询参数或片段、端口写错 → `profile.endpoint_invalid` |
| `check_endpoint(raw, public_instance, allowlist, resolver=None, resolve=True)` | 返回规范地址。非公共实例、并且在放行名单里（按规范写法比）的直接放行。其余必须是 https、端口 443 或 8443（`ALLOWED_PORTS`）；主机写的是 IP 就看这个 IP，是域名就**查域名**；每个 IP 都必须是公网地址。`resolve=False` 时域名不查（处理程序锁着任务时用，域名在真正连接时查，ISS-136） | 域名查不到、格式不对 → `profile.endpoint_invalid`；不是 https、端口不对、指向内网或保留地址 → `profile.endpoint_blocked` |
| `ip_blocked(ip)` | 内网、本机、链路本地、组播、保留、未指定，或不是全球可达（如运营商 NAT）为真；IPv4 映射的 IPv6 地址按 IPv4 看 | — |
| `system_resolver(host, port)` | 系统查域名，保留系统给出的顺序、去掉重复 | 原样抛出 |

**连接时再检查**（防止检查之后域名被改成内网地址，ISS-008 ②，M4.8 F1）：

- `guarded_transport(exempt=None, resolver=None)`、`async_guarded_transport(...)`：模型调用都用这种连接（连接方式 `GuardedBackend` / `AsyncGuardedBackend`）。真正连接时自己查域名、检查每个 IP，只连检查通过的 IP；证书核对、SNI、`Host` 头仍按原域名；几个 IP 依次试。放行名单（`exempt_hosts(settings)`；公共实例为空）里的（主机，端口）照常按域名连接。异步版在后台线程里查域名。
- 查域名的结果：域名不存在 → `EndpointGone`；暂时查不到或其他系统错误 → 按连不上；有一个 IP 不合格 → `EndpointBlocked`。两种情况请求（含密钥）都没有发出。
- `check_guard()`：启动自检（PLAN-015-v1-B2）。用假的查询结果把保留域名指向内网，同步、异步两种连接都必须被拦下；否则抛 `GuardCheckFailed`，后端服务、处理程序不启动（多半是 httpx / httpcore 版本变了）。

**发送规则**（`adapters/http_call.py`）：

| 方法 | 做什么 |
| --- | --- |
| `deadline(seconds)` | `with` 里发出的模型调用，连接、发送、等回答、读回答合计不超过 `seconds` 秒（嵌套时取更早的；按线程、异步任务各自独立）；`None` 不限 |
| `post(http, url, headers=None, **kw)`、`apost(...)` | 发出 POST，只声明接受 gzip / deflate，先不读正文 |
| `send(http, op, attempts, build)`、`asend(...)` | 发送并按下面的规则再发、归类；成功返回读好的回答，失败抛 `CallError`。每次尝试在 `attempts` 里记一条 `Attempt`（`operation`、结果 `ok` / `error` / `unknown`、错误码、服务商的请求编号） |
| `read_json(r)` | 回答解析成 JSON 对象；不是 JSON、不是对象、嵌套极深 → `model.invalid_response` |
| `note_failure(attempts, e)` | 服务已回答 200 之后才判断出的失败（格式不对、拒答）：在最后一次尝试上记下错误码，结果仍按“服务已处理”记 |
| `map_status(r)` | 按状态码和服务商的错误码归类（见下表） |
| `CallError` | 调用失败：`code`（`model.*`）、`retry_after`、`outcome`，以及 `safe_retry`（确定服务没处理，之后可以再试）、`blocked`（连接时指向内网）、`gone`（连接时域名不存在） |

- 每次请求从连接到读完合计不超过客户端的读超时（翻译 90 秒、识别 60 秒、测试连接 20 秒）。
- 正文边收边读，解压后最多读 `model_response_max_bytes`（默认 4 MB）；超过、多层压缩、别的压缩方式或解压出错，都按超过上限。
- **只在两种情况下再发**，最多 3 次（`MAX_ATTEMPTS`），间隔 0.5 秒、1 秒：连接阶段就失败（请求没发出）；服务商明文写了不收费的 5xx（`FREE_5XX`：Groq 的 500、502、503）。其余都不再发：已发出、结果不确定的记 `unknown`（三类费用里的“可能收费”，api-admin-ops.md 7.5，DEC-011 ①）。

| 情况 | 错误码 | 结果 | 再发 |
| --- | --- | --- | --- |
| 连接那一刻地址指向内网或保留地址 | `model.unexpected_redirect`（`blocked`） | `error` | 否 |
| 连接那一刻域名不存在 | `model.unexpected_redirect`（`gone`） | `error` | 否 |
| 连接阶段失败（连不上、连接超时、域名暂时查不到、等空闲连接超时） | `model.network_error`（`safe_retry`） | `error` | 是 |
| 已发出后超时 | `model.timeout` | `unknown` | 否 |
| 已发出后连接断开等 | `model.network_error` | `unknown` | 否 |
| 200 | — | `ok` | — |
| 200，但正文超过上限 | `model.invalid_response` | `ok` | 否 |
| 3xx | `model.unexpected_redirect` | `error` | 否 |
| 401、403；400 并且正文提到密钥无效（Gemini） | `model.auth_failed` | `error` | 否 |
| 402；429 并且错误码是 OpenAI 的余额类（`QUOTA_CODES`）；400 并且提到 credit balance（Anthropic）或 `failed_precondition` 加 billing（Gemini） | `model.quota_exceeded` | `error` | 否 |
| 其余 429 | `model.rate_limited`（`retry_after` 取 `Retry-After` 头的秒数，没有或不是数字为空） | `error` | 否 |
| 404 | `model.not_found` | `error` | 否 |
| 530（隧道后面的服务已停） | `model.network_error`（`safe_retry`，由处理程序稍后再试） | `error` | 否 |
| Groq 的 500、502、503 | `model.provider_error`（`safe_retry`） | `error` | 是 |
| 其余 5xx（含 Anthropic 529） | `model.provider_error` | `unknown` | 否 |
| 其他状态码 | `model.invalid_response` | `error` | 否 |

各错误码对用户的含义见 [errors.md](errors.md) 3.4 和第五节。

**必须一直成立的规则**：

- 模型调用不跟随跳转（密钥不会被带到别的域名）；地址检查三道：保存配置时（查域名）、处理程序调用前（不查域名）、真正连接时（查域名、只连检查过的 IP）。
- 只有确定没发出去、或服务商明文不收费的失败才再发；结果不确定的不再发，按“可能收费”记。
- 服务商的原始回答不往外传，只给错误码。
- 归类、重试条件、大小上限、解压只在 `http_call.py` 定义一处，同步、异步共用。

**规则出处**：需求 11.3；ISS-008 ②（M4.8 F1）；PLAN-015-v1-A2、A3（DEC-011 ①）、B2；ISS-126、ISS-135、ISS-136、ISS-137；ISS-181 S1。

### 1.9 字幕覆盖情况

- **代码位置**：`domain/coverage.py`（纯规则，不连数据库）。
- **谁在用**：资料库百分比与覆盖条、字幕详情的占位行、导出的缺口、共享门槛（`app/library.py`、`domain/export.py`，api.md 4.4–4.8）；浮窗“这一段还没有字幕”和共享的选哪一份（`app/saved.py`，api.md 3.10）；数据看板（`app/dashboard.py`）；录音路径用其中的 `merge_ranges`（1.4）。回答里各字段的含义见 api.md 4.4。

| 方法 | 做什么 |
| --- | --- |
| `merge_ranges(ranges, gap=0)` | 合并重叠或相接的区间（按开始排序）；`gap` 大于 0 时间隔不超过它的也合并 |
| `caption_ranges(total_ms, first_ms, last_ms)` | 有字幕视频的原文覆盖范围：知道视频时长为整片，否则从第一行开始到最后一行结束 |
| `coverage(complete, processed, silent=None, total_ms, untranslated=0, stopped=False, running=False, caption_cues=None)` | 算出一份字幕的 `Coverage`（见下） |
| `share_block(cov, has_translation, own=True, simulated=False)` | 能不能共享：能为 `None`，否则 `not_owner`、`simulated`、`no_content`（一句译文都没有）、`below_threshold`。完整的随时可以；部分的要已处理不少于 120 秒（`SHARE_MIN_MS`）或不少于视频时长的一半（`SHARE_MIN_RATIO`；时长不知道只看前者） |
| `share_rank(cov, updated_ms, version_id)` | 别人共享的几份里选哪一份的排序键（越小越好）：完整优先；再按已处理多少、最近更新、编号 |
| `shared_beats_own(shared, own)` | 自己有同条件的字幕时，别人共享的那份更完整才提示“改用这份”：自己完整就不提；共享的完整、或已处理更多才提 |
| `missing(cov)` | 还没处理的时间段（浮窗用，和详情占位同一个算法）；视频时长不知道时，已处理部分之后也算没处理，结尾为 `None` |
| `timeline(cues, cov)`、`Line` | 字幕详情的一条时间线：句子（有字幕 / 翻译没成功，由调用方分好）与缺口、没人说话排在一起，按开始时间 |

**`coverage` 怎么算**：

- `processed`：已处理的视频时间（有字幕、没人说话都算）；裁到 0 和视频时长之间、合并后求和。有字幕视频（给了 `caption_cues` 原文行数）按“有译文的行数 ÷ 行数”折算（PLAN-015-v1-C3 Q1）。
- 覆盖条：短于 5 秒（`GAP_MIN_MS`）的缝（含开头、结尾）并进去。缺口：覆盖条之间（知道时长时含开头、结尾）不短于 5 秒的空。没人说话：不短于 30 秒（`SILENT_MIN_MS`）的才单独列。
- 完整（`complete`，只认处理程序写下的字幕状态，这里不另算）：100%、整条覆盖、没有缺口。
- 不完整：百分比 = 已处理 ÷ 时长，四舍五入，最多 99（不完整就不写 100%）；时长不知道为 `None`。
- 文字标签 `label`：`complete`；没有缺口、知道时长、还有没译文的句子时，任务在进行为 `translating`，停止过为 `stopped`，其余 `untranslated`；时长不知道为 `processed_only`；其余 `percent`。

**必须一直成立的规则**：资料库百分比与覆盖条、详情占位、导出缺口、共享门槛、浮窗缺口都只用这里算，免得几处说法不一致；“完整”只认字幕状态。

**规则出处**：PLAN-005-v2 第四节、PLAN-005-v2-F10.1 3.1、F10.2、F10.3；F11.1 Q1、F11.2 Q3（PLAN-005-v4）；PLAN-015-v1-C3 Q1。

### 1.10 任务状态规则

- **代码位置**：规则在 `domain/jobs.py`（纯规则，不连数据库）；真正改状态的是 `app/jobs.py` 的 `transition`。
- **谁在用**：`app/jobs.py`（开始、停止、恢复、上传字幕等接口）、`app/source_track.py`（字幕被作者改过时结束任务）、`app/deletion.py`（删除前看任务结束了没有）、`api/sse.py`（发出结束事件后关闭推送连接）、`api/main.py`（推送补读时判断任务结束）、`worker/main.py`（处理程序把任务转为失败）。

| 名字 | 是什么 |
| --- | --- |
| `TRANSITIONS` | 每个状态接下来可以变成哪些状态（表见 [api.md](api.md) 3.3） |
| `ACTIVE` | 6 个“进行中”的状态：`created`、`probing`、`awaiting_capture`、`running`、`waiting_input`、`blocked_configuration` |
| `TERMINAL` | 4 个结束状态：`completed`、`partial`、`failed`、`cancelled` |
| `TERMINAL_EVENT` | 结束状态 → 结束事件名（`job.completed` 等） |
| `JOB_ERROR_CODES` | 17 个任务错误码（含义见 [errors.md](errors.md) 第五节） |
| `can_transition(src, dst)` | `dst` 在不在 `src` 允许的下一步里；不认识的 `src` 一律为否 |

**`app/jobs.py` 的 `transition(db, job, dst, error_code=None, details=None)`**：

- **错误**：`can_transition` 为否 → `job.invalid_transition`（`details.from`、`details.to`）。
- **影响**（不提交，由调用者提交）：
  - 改 `status`、`updated_at`（数据库时间 `db_now`，1.15）。
  - `error_code`：给了就记下；没给时，转为 `blocked_configuration` 或 `failed` 保留原来的错误码，转为其他状态清空。`error_purpose` 跟着一起处理（给了错误码时取 `details.purpose`）。
  - 发 `job.state`（`status`、`error_code`，有 `details` 时带上）；转为 `blocked_configuration` 再发 `configuration.required`。
  - 转为结束状态时：记 `finished_at`，清掉处理程序的租约（`lease_owner`、`lease_expires_at`），把这份字幕从“生成中”改为完整（`completed` 时）或部分（其余），再发结束事件。事件内容见 [events.md](events.md) 第二节。

**必须一直成立的规则**：

- `TRANSITIONS` 覆盖全部 10 个状态（模块加载时检查，不成立就启动不了）；结束状态不再变化。
- 任务状态都经 `transition` 改。唯一例外：删除账户时进行中的任务直接改为 `cancelled`、不发推送事件，随后随账户一起删除（`app/account.py` `delete_account`，api.md 2.8）。
- 同一账户同时只能有一个进行中的任务（数据库唯一索引 `ux_jobs_one_active_per_owner`）。

**规则出处**：需求 8.4；api.md 3.3。

### 1.11 参考价格与费用

- **代码位置**：`domain/pricing.py`（纯规则，不连数据库、不联网）。价格表存在数据库，`app/prices.py` 的 `table(db)` 读出后交给 `build`；后台怎么维护价格见 [api-admin-ops.md](api-admin-ops.md) 7.6；三类费用怎么分、怎么汇总见 7.5（`app/usage.py`）。
- **谁在用**：算费用的 `app/usage.py`、`app/admin_usage.py`、`app/admin_users.py`、`app/dashboard.py`；后台改价格的检查 `app/prices.py`；把上限交给网站的 `api/admin.py`。`endpoint_host` 另由 `app/profiles.py`、`worker/human.py`、`worker/audio.py` 记用量时用。

| 方法 | 输入 | 输出 | 错误 |
| --- | --- | --- | --- |
| `build(updated, rates_date, usd_to, currencies, self_hosted, rows)` | 数据库里的价格表：各价格（`EntryRow`：服务商、它认的地址域名、官网价格页、用途、模型名、各段 `PeriodRow`）、汇率、各界面语言的货币、自建服务的服务商名 | 查价用的 `Table` | 内容不对抛 `ValueError`，不会按 0 元算：价格不是不小于 0 的有限数字；汇率没有 `USD = 1` 或有不大于 0 的；货币没有汇率或小数位不对；用途不是 `translate` / `asr`；没有“没有起始日期”的最早一段，或日期重复；同一（用途、域名、模型）重复 |
| `endpoint_host(endpoint)` | 服务地址 | 域名（小写）；空或解析不了为 `None` | — |
| `price_at(t, purpose, host, model, at)` | 用途、域名、模型名、调用时刻 | 调用当天（UTC 日期）适用的那一段 `Price`；没收录为 `None` | — |
| `source_of(t, purpose, host, model)` | 同上（不带时刻） | 这一项的 `Entry`（服务商、官网价格页、各段）；没收录为 `None` | — |
| `cost_usd(p, tokens_in, tokens_out, audio_ms)` | 一段价格、一次调用的用量 | 参考花费（美元）。识别：声音时长为空或 0 时为 0，否则按“声音时长和最少几秒取大的” × 每分钟价格；翻译：（输入 × 输入价 + 输出 × 输出价）÷ 1,000,000，缺的按 0 | — |
| `price_ok(x)`、`min_seconds_ok(x)` | 后台填的数 | 合不合格：数字（不是真假值）、有限、在 0 到上限之间（价格 `PRICE_MAX` 100000 美元；最少几秒 `MIN_SECONDS_MAX` 3600） | — |
| `is_odd(now, official)` | 现在的价格、官网读到的价格 | 是否异常：官网为 0；现在为 0；两者相差超过 `ODD_RATIO`（10）倍。现在没有这一项时只看官网是否为 0 | — |

**必须一直成立的规则**：

- 查价的键是（用途、地址域名小写、模型名去掉首尾空白后小写）；一个服务商认几个域名，就有几个键。所以同名模型经价格表以外的地址调用，没有参考价格（F10.9 Q3）。
- 价格按调用当天的 UTC 日期取那一段；最早一段没有起始日期。
- 价格表内容不对时 `build` 报错，不会按 0 元算。
- 自建服务不计费：本模块只给出自建服务的服务商名单（`Table.self_hosted`），算钱时由调用方判断（7.5）。

**规则出处**：F10.9（PLAN-005-v4-F10.9 3.2）、F18.5（PLAN-010-v1-F18.5）、ISS-158。

### 1.12 运行状态记录

- **代码位置**：`domain/ops.py`（分档、百分位、进程内累计、告警级别，不连数据库）；`api/ops_record.py`（后端服务：接口用时、每分钟写入与判断）；`app/ops.py` 的“写记录”“告警判断”“邮件”“汇总”几段。处理程序那一边在 `worker/main.py`（1.1）。
- 记了哪些、告警怎么判断、保存多久、页面上的数，见 [api-admin-ops.md](api-admin-ops.md) 7.8；这里只写模块怎么用。

**进程内累计**（`domain/ops.py`）：

- `REC`：本进程的一份 `Recorder`（后端服务、处理程序各一份）。各线程、事件循环都可以调（一把锁，只做加法）。

| 方法 | 做什么 |
| --- | --- |
| `observe(metric, key, seconds)` | 记一个用时（负数按 0）：次数、合计、最大，并在对应分档上加 1 |
| `add(metric, key, amount)` | 记一个量：次数、合计 |
| `gauge(metric, key, value, cap=None)` | 记一次取样：次数、合计、最大、最后一次、上限 |
| `take(everything=False)` | 取走已结束的分钟（`everything` 为真时连正在进行的这一分钟也取走，停止时用）；取走后内存里就没有了 |

- **指标代号**（`metric`）和分类（`key`），以及谁在记：

| 代号 | 分类 | 谁在记 |
| --- | --- | --- |
| `queue` 排队等待 | `caption` 有字幕视频的翻译 / `asr` 没字幕视频的识别 / `translate` 没字幕视频的翻译 | `worker/main.py`（`caption`）、`worker/engine.py`（`asr`、`translate`） |
| `api` 接口回答用时 | `方法 接口路径`；空 = 合计 | `api/ops_record.py` `OpsTiming` |
| `push` 字幕推送延迟 | 空 | `api/main.py` 推送补读（每个连接一开始补发历史的那几页不算；设置 `ops_timing_enabled` 关时不记） |
| `inflight` 同时在等模型回复 | 空（带上限 `cap`） | `worker/main.py`，每 `ops_sample_s` 秒一次 |
| `audio` 发给识别服务的声音 | `opus` / `wav`（合计为字节数） | `adapters/asr.py`：每次实际发出的请求算一次（含重试；测试连接不算；回答 530、3xx 的没算进去，1.16 第 1 条） |
| `proc` 写过记录 | `api` / `worker` | `app/ops.py` `Flusher`：每个进程每分钟一行，`last` 为 -1 表示正常退出 |

- **分档**：`EDGES` 是分档边界：5 毫秒起每档 × 1.1，到 60 秒为止。第 0 档是 0–5 毫秒，最后一档是 60 秒以上，共 `NBINS`（101）档。
  - `bin_of(seconds)`：落在第几档。`bin_bounds(i)`：第 `i` 档的上下界（最后一档上界为无穷）。`bin_width_at(seconds)`：这个值所在分档的宽度（压测对照用）。
  - `merge_bins(*many)`：几份分档计数相加（键可以是数据库 JSON 里的字符串）。
  - `percentile(bins, p, top=None)`：找到第 p% 个样本所在的档，在档内按名次线性取值；给了 `top`（实际最大值）时结果不超过它，最后一档也用它当上界。没有样本为 `None`。
  - `minute_of(t)`：时刻（秒）所在分钟的起点。
- **告警级别** `level(value, warn, alarm, at_least=False)`：`ok` / `warn` / `alarm`。用时类按“超过”（>），在途占比按“达到”（≥，`at_least`）；`value` 为 `None` 是 `ok`。

**写进数据库**：

- `app/ops.py` 的 `Flusher(proc, kind)`：
  - `due()`：到了新的一分钟（该写了）。
  - `rows(bye=False)`：从 `REC` 取走已结束的分钟，变成 `ops_minutes` 的行；另外给涉及的每一分钟和“刚结束的那一分钟”（`bye` 时为正在进行的这一分钟）各加一行 `proc`，`bye` 时那一行 `last` 为 -1。
  - `flush(bye=False)`：写入；失败只记日志（WARNING）、丢掉这些行，返回否。处理程序用它。
  - 进程名：后端服务 `api:<主机名>:<进程号>`（`ops_record.proc_name()`），处理程序用自己的编号。
- `app/ops.py` 的 `write(rows)`：一个短事务写入；同一（分钟、指标、分类、进程）已有的跳过，不覆盖。
- 后端服务（`api/ops_record.py`）：
  - `OpsTiming`：中间件，设置 `ops_timing_enabled` 开时由 `api/main.py` 装上。每个请求从到达到回答发完的用时，按“方法 路由模板”和合计各记一份。推送长连接（`/api/v1/jobs/{job_id}/events`）直接放过、不经过记录；`/admin/ops`、`/admin/ops/alerts` 不记；对不上路由的、方法不允许（405）的合成一项 `(other)`；方法不在 `GET`、`POST`、`PUT`、`PATCH`、`DELETE`、`HEAD`、`OPTIONS` 里的记为 `OTHER`。记录出错只记日志，不影响回答。
  - `flush_loop(gate, flusher=None, tick_s=None)`：后端服务启动时开的后台任务（`api/main.py`）。每 `ops_sample_s` 秒看一次：到了新的一分钟就 `flush_once`；每分钟开始过了 `ops_judge_delay_s` 秒后，在线程里判断一次告警（`judge_and_mail`）。写入和判断都先拿数据库名额（`gate.hold()`，1.14）；拿不到或出错只记日志。**停止时**（`api/main.py` 取消这个后台任务）：已拿到数据库名额、交给线程做的那次写入或判断（包括还在排队等工作线程的）先做完再退出（`_finish_on_cancel`），后端服务关闭后不再连着数据库；做的过程中出错记一行日志 `ops: … failed while stopping`；还在等数据库名额、没开始的直接退出，不再做；只等一次，再取消一次就不等了。判断被数据库锁住一直做不完时，关闭也会一直等（和停止时最后一次写入一样，没有另设上限），卡住时照现在的办法强制结束进程（PLAN-038-v1，ISS-239：以前关闭时不等，线程在关闭之后还在读写，曾和测试清库互等）。
  - `flush_once(gate, flusher, bye=False)`：写一次。停止时 `api/main.py` 用 `bye=True` 写完剩下的，并标明正常退出。

**告警判断与邮件**（`app/ops.py`）：

- `judge(db, settings, minute=None)`：
  1. 用 `ops_state.judged_minute` 占下这一分钟：别的进程已占过 → 返回 `None`，不判断；占到就立刻提交（短事务）。
  2. 补每 15 分钟的汇总（`rollup`）；出错回滚、只记日志，不影响判断。
  3. 按 7.8 的规则判断：新建、更新、结束告警记录；把“正在发”超过 `ops_mail_stuck_s` 的邮件按没发出记。
  4. 返回要发的邮件 `[(告警编号, "start" | "end")]`。调用者提交之后再发信。
- `judge_and_mail(settings, mail_async=True)`：一个事务里 `judge`，提交后有要发的邮件就另开线程 `send_mails`（`mail_async` 为否时当场发，测试用）。返回这一分钟是否由本进程判断。后端服务的 `flush_loop` 和处理程序的运行记录线程（`worker/main.py` 的 `_ops_loop`）都调它。
- `send_mails(settings, mails)`：一封一封发。读收件人和当时有效的发信设置（`mailer.effective`，1.13），然后：
  - 没有收件人 → `none`；
  - 没有可用的发信设置 → `failed`（`unavailable`）；
  - 本机测试收件箱 → 写进 `dev_outbox`；
  - SMTP → 给每个收件人 `mailer.deliver`，有一个失败整封记 `failed`，分类和状态码取最后一个失败的。
  - 结果写回告警记录的 `mail.start` / `mail.end`。不重试；发信时不占数据库事务。
- `rollup(db, settings)`：把还没汇总、结束已过 `ops_rollup_settle_s` 秒的每一段（`ops_rollup_min` 分钟一段）汇总进 `ops_rollups`：`queue`、`push`、`api` 合计按分档相加；`inflight` 取每分钟各进程最多时之和的最大值和上限之和；`audio` 取次数和字节数。同一段重算结果相同，可以重做；汇总到哪记在 `ops_state.rolled_until`，第一次从保存期起点算起。
- `purge(db, settings)`：处理程序约每 10 分钟一次的维护清理调它（1.1）。删保存期（`ops_retention_days`）外的 `ops_minutes`、`ops_rollups` 和已恢复的告警；每个接口一行的 `api` 记录只留 `ops_endpoint_keep_min` 分钟。

**必须一直成立的规则**：

- 分档边界只在 `domain/ops.py` 定义一处，写记录和算百分位都用它（几个进程同一分钟的分档相加再算，结果才准确到一个分档的宽度）。
- 记录写入失败只丢掉那几分钟，不重试，不阻塞请求和任务处理。
- 同一分钟只有一个进程判断告警（`judged_minute` 只往后改）。
- 后端服务写记录、判断告警前都先拿数据库名额，和请求用同一套名额，不会让拿到名额的请求拿不到连接（1.14）。
- 运行状态页自己的两个接口和推送长连接不计入接口用时（S4 修订 8）。

**规则出处**：ISS-181 S4（PLAN-025-v4-S4 D1–D3、修订 8、修订 9）；ISS-193（两个开关）；ISS-239（PLAN-038-v1 Q2 = A，停止时先做完）。

### 1.13 发信

- **代码位置**：`app/mailer.py`。能不能发信的判断（`ready`）、失败分类的名单在 `domain/mail.py`；后台发信设置的规则、两个来源、测试信见 [api-admin-ops.md](api-admin-ops.md) 7.7。
- **谁在用**：`app/auth.py`（找回密码邮件）、`api/main.py`（注册成功通知信；条款信息里的 `mail_available`）、`app/mail_settings.py`（发信设置的状态、测试信）、`app/ops.py`（报警邮件，1.12）。

| 方法 | 输入 | 输出 | 影响与错误 |
| --- | --- | --- | --- |
| `effective(db, settings, with_password=False)` | — | 当前有效的 `MailConfig`：后台保存过（`mail_settings` 第 1 行 `configured`）就用后台的（`source` 为 `admin`），否则用服务器配置文件的（`env_config`）。`with_password` 为真时才带后台保存的密码原文（要拿它发信时） | 每次都重新读，后台改了不用重启。后台密码解不开不报错：`password_unreadable` 为真，日志 WARNING |
| `MailConfig.available` | — | 能不能发信：本机测试收件箱 `dev_outbox` 一律能；其余按 `domain/mail.py` 的 `ready`，并且后台密码能解开 | — |
| `env_config(settings)` | — | 服务器配置文件里的发信设置。加密方式固定按 STARTTLS（配置文件里没有这一项）；正式环境的 `dev_outbox` 按 `off` | — |
| `saved_password(settings, row, keep)` | 后台那一行 | （原文或 `None`，是否解不开）。没保存过为（`None`，否）；`keep` 为否时只核对能不能解开、不留原文 | — |
| `checked_ips(settings, cfg)` | 一份发信设置 | 要连接的地址列表；`None` 表示不检查、照常按服务器名连 | 公共实例（`public_instance`）上、来源不是服务器配置文件、服务器名不在 `mail_host_allowlist` 里时才检查：**查域名**；解析出的地址有一个是内网或本机（与模型服务地址同一判断 `ip_blocked`，1.8）→ `MailHostBlocked`；查不到 → `socket.gaierror` |
| `deliver(settings, cfg, to, subject, body)` | 发信设置、收件人、标题、正文 | — | 用 SMTP 发一封（见下）；失败抛 `MailFailure` |
| `send(db, settings, to, subject, body, cfg=None)` | 同上；`cfg` 不给就现读（带密码） | — | 不能发 → `service.unavailable`；`dev_outbox` → 写进 `dev_outbox` 表（收件人小写），在调用者的事务里；SMTP 失败或任何意外 → `service.unavailable`，日志 WARNING |
| `send_register_notice(db, settings, cfg, to, lang)` | 注册前读好的设置、收件人、界面语言 | 是否已发出 | 能发信并且开关 `register_notice` 开着才发；任何错误只记日志、返回否，不影响注册 |
| `REGISTER_NOTICE_TEXT`、`RESET_TEXT` | — | 注册成功通知信、找回密码邮件的标题和正文，`zh`、`en`、`ja` 三种；别的语言按 `en` | — |

**`deliver` 怎么发**：

- 只连 `checked_ips` 检查过的地址（防止检查之后域名又解析到别处），证书核对和 SNI 仍按服务器名；几个地址依次试，连不上换下一个。
- 加密方式：`ssl` 一连上就加密，`starttls` 连上后再加密，`none` 不加密。有账号才登录。每一步最多等 `smtp_timeout_s` 秒。证书按系统自带的，或设置 `smtp_ca_file` 指定的文件。
- 失败分类（`MailFailure.reason`，只带分类和 SMTP 状态码，不带服务器原文和密码）：

| 情况 | 分类 |
| --- | --- |
| 检查之后地址变成了内网或本机 | `other` |
| 登录被拒 | `auth_failed` |
| 要 STARTTLS 时服务器不支持 | `tls_unsupported` |
| 不加密、登录时服务器不提供登录（多半要先加密）；其余“不支持” | `tls_required`；其余 `other` |
| 状态码 530：不加密且回答里提到 STARTTLS → 要求先加密；否则要求登录 | `tls_required` / `auth_required` |
| 发件人被拒（530 以外） | `sender_refused` |
| 收件人被拒 | `recipient_refused`（状态码取第一个收件人的） |
| 其他 SMTP 回答被拒（含连接时问候被拒、正文被拒；530 以外） | `server_error` |
| 加密或证书失败 | `tls_failed` |
| 找不到服务器 | `host_not_found` |
| 连接被拒 | `refused` |
| 超时 | `timeout` |
| 服务器断开：连接、STARTTLS 阶段 → `tls_failed`（多半是加密方式不对）；其余 | `other` |
| 地址转不成国际化域名、账号密码不是 ASCII：连接阶段 → `host_not_found`；其余 | `other` |
| 其他网络、SMTP 错误，信头不合法 | `other` |

**必须一直成立的规则**：

- 回答和日志里不出现发信服务器的原文回答和密码。
- 发信时不占数据库事务：找回密码邮件先提交再发；注册通知信在注册提交之后发（ISS-111，F18.6 Q8）；报警邮件在单独的线程里发（1.12）。
- 公共实例上，后台填的发信服务器只连公网地址；连接时只连检查过的地址。

**规则出处**：F04.9、F04.10、F18.6（PLAN-010-v1-F18.6）；PLAN-015-v1-C2 Q8；R19（按收件人的界面语言）。

### 1.14 数据库连接与名额

- **代码位置**：`db.py`。
- **谁在用**：所有接口（经依赖 `get_db`）；处理程序、运行记录、发信等后台工作（经 `session_scope`）。

| 方法 | 做什么 | 错误 |
| --- | --- | --- |
| `get_engine()` | 本进程的数据库连接池（先试连接再用；大小 `db_pool_size` + `db_max_overflow`，等连接最多 `db_pool_timeout_s` 秒） | — |
| `session_scope()` | `with` 里是一个事务：正常结束提交，出错回滚，最后关闭 | 原样抛出 |
| `get_db` | 接口依赖：先拿数据库名额（`db_slot`），再开一个 `session_scope`。必须写成 `Depends(get_db, scope="function")`，这样在回答之前提交（ISS-050）；退出时先关会话再还名额 | 同 `db_slot` |
| `db_slot` | 接口依赖：拿名额；记下等了多久（`request.state.db_wait_s`，压测用）和名额本身（`request.state.db_slot`） | 等名额超过 `api_db_wait_s` 秒 → `service.unavailable`（503，可以重试） |
| `DbGate(slots, wait_s)`、`gate_of(app)` | 后端服务的名额（`api_db_slots` 个）。每个事件循环一份：正式运行每个进程一个循环。`hold()` 等名额，退出时（含出错、被取消、客户端断开）一定归还；`in_use()` 已拿走几个（测试用） | 同上 |
| `DbSlot.lent()` | 给在线程里跑的接口用：`with` 期间把名额还回去，出来时（成功或出错）再拿一个。现在只有“测试连接”用（api.md 5.4，ISS-214） | 出来时等不到名额，或等的时候请求被取消 → `SlotLost`（`service.unavailable`）。此时调用中原来的错误记进日志（ERROR），回答只说暂时不可用 |
| `check_capacity(settings)` | 后端服务启动检查：连接池总数 ≥ 名额 × 2，线程数 `api_threads` > 名额 | 不满足 → `RuntimeError`，说明哪一项不够，不启动 |
| `retry_deadlock_once(db, fn)` | 用保存点包住 `fn(db)`；数据库判定两边互等时，只撤回这一步、再做一次（请求里之前做过的不受影响）。用在确认找回密码、删除视频、删除一项、改共享、再用一份字幕（api.md 2.5、4.9、4.8、3.10） | 第二次仍互等，或别的错误，照常抛出 |

**必须一直成立的规则**：

- 接口先拿名额再用数据库；启动检查保证拿到名额的请求一定拿得到连接和线程，不会“占连接等线程、占线程等连接”互相等待（ISS-184）。一个请求最多同时占两个连接（另开的一条：删除带声音的任务、提交后写删除时间 `app/audio.py`，限流计数 `app/common.py`，管理后台记最后操作时间 `app/admin.py`；都是短事务，依次进行；与 `config.py` 里 `api_db_slots` 的说明一致）。
- 名额只在事件循环里改；在线程里要经 `lent()` 回到事件循环。
- 拿到 `SlotLost` 的调用者已不占名额，不能再用数据库（测试连接因此不写结果和费用，api.md 5.4）。

**规则出处**：ISS-184（PLAN-025-v4-S2 D1）、ISS-214（PLAN-032-v1 Q2 = B、修订 2）、ISS-050、ISS-079（M4.8 F8）。

### 1.15 公共小工具

- **代码位置**：`app/common.py`、`ids.py`。

| 方法 | 做什么 |
| --- | --- |
| `utcnow()` | 本机的 UTC 时间 |
| `db_now(db)` | 数据库此刻的时间（`clock_timestamp()`，不是这次事务开始的时间）。任务处理里“到什么时候、过了多久”都按它，后端服务和处理程序在不同机器上也对得上；取不到照常报错，不改用本机时间（PLAN-015-v1-C6 Q2） |
| `audit(db, user_id, action, object_id=None, result="ok")` | 在当前事务里加一条操作记录（`audit_logs`），随请求一起提交或回滚 |
| `rate_limit(db, key, window_s, limit)` | 固定窗口计数（DEC-007）：窗口起点是本机 UTC 时间按 `window_s` 取整。先加 1，加后超过 `limit` → `auth.rate_limited`（`details.retry_after_s` = 到窗口结束的秒数 + 1）。被拒的请求也加 1 |
| `rate_limit_count(db, key, window_s)` | 只加 1、不拦（例如登录失败后计一次） |
| `rate_retry(db, key, window_s, limit)` | 只看、不加：本窗口计数已达到 `limit` 时返回剩余等待秒数，否则 0 |
| `ids.new_id(prefix)` | 新编号：`前缀_` 加 24 个小写字母数字（15 个随机字节的 base32） |

- 三个限流方法都**另开一条连接、独立提交**，不随请求回滚（失败的请求也算数）。各接口用的键和上限见 api.md 各接口。计数存在 `rate_limits` 表，处理程序的维护清理删掉 1 天前的窗口（1.1）。
- 编号不可猜，但不是授权依据：所有对象接口仍检查所有者或授权（需求 9）。

**规则出处**：DEC-007；需求 9；PLAN-015-v1-C6 Q2。

### 1.16 对不上的地方与注意事项（R9a）

| # | 情况 | 影响 | 处理 |
| --- | --- | --- | --- |
| 1 | 识别服务回答 530（隧道后面的服务已停）或 3xx 跳转时，请求其实已经发出去了，但 `adapters/asr.py` 的 `_sent` 把这两种算作“没发出”，这次的声音字节数没有记进运行状态（1.7、1.12）（R9a 审查低-2，审查用不连数据库的小实验证实） | 只影响运行状态页“发给识别服务的声音”和流量费用估算，偏少；不影响用量记录和参考费用 | 只记在这里，不登记问题（2026-11-16 用户选 A） |
| 2 | `worker/audio.py` 的 `apply_asr` 里处理限流的那一段，录音路径实际走不到：engine 保存识别结果时（`engine._apply_asr`）先接走了限流，见 1.3（R9a 审查建议-1） | 没有影响；只是多了一段走不到的代码 | 只记在这里，代码不动（2026-11-16 用户选 A） |
| 3 | 已停止、正在收尾的录音任务，处理时连续出错到上限：任务已是结束状态，状态不变，也不写错误码 `job.internal_error`；只结束收尾、作废排队的工作、删临时声音、记操作记录（1.1） | 用户看到的是“已停止”，不是“出错停止” | 只记在这里 |

### 1.17 超级管理员恢复命令

- **代码位置**：`cli/recover_admin.py`。
- **业务步骤**：在 `app/admin.py` 的 `super_accounts`、`recover_target`、`recover_reset_password`、`recover_enable`（与后台的重置、启用放在一起，复用 `_revoke_sessions`、`_check_new_password`、`audit`，后台那几个方法的说明在 [api.md](api.md) 6.7）；等锁上限是设置 `admin_recover_lock_timeout_s`。
- **谁在用**：服务器上负责运维的人（[发布清单](../release-checklist.md) B13）。后端服务、处理程序和网页都不调用它。

**怎么运行**：在服务器的后端目录、用和后端服务相同的环境变量运行（读同一份设置；后端跑在容器里时，用能交互的方式进入，如 `docker exec -it <容器> …`）。正式环境只在终端里交互运行。

```
.venv/bin/python -m vco.cli.recover_admin reset-password <账号>
.venv/bin/python -m vco.cli.recover_admin enable <账号>
```

1. 显示连的是哪个数据库（地址:端口/库名，不显示数据库密码）和这个账号现在的情况：超级管理员；停用中 / 正常使用；有没有来源因输错被锁定。找不到、不是超级管理员就停下（见下面“命令的结果”）。
2. 再输一次账号确认（不分大小写、去掉两头空格），对不上就停下。
3. `reset-password`：输两遍临时密码（输入时不显示）。两遍不同就停下；再按后台改密码的规则检查（`domain/admin.py` 的 `password_problem`：只能用允许的字符、长度 `admin_password_min_len`–`admin_password_max_len`、不能是 admin、要同时有字母和数字），不合格说明哪一条并停下。
4. 在一个数据库事务里做完，提交后打印结果。

`--batch` 只给测试和自动化用：不确认账号，临时密码读标准输入的第一行（读不到当作取消）。标准输入是终端时加了 `--batch`、不是终端又没加，都按用法错误。不要用 `echo 密码 | …` 的写法，密码会留在命令记录里。

| 方法（`app/admin.py`） | 输入 | 输出 | 影响与错误 |
| --- | --- | --- | --- |
| `super_accounts(db)` | — | 全部超级管理员的 `SuperState`（`account`；`disabled`；`locked`：有来源因输错被锁定、还没到时间），按账号排 | 只读 |
| `recover_target(db, account)` | 账号（不分大小写、去掉两头空格） | 这个账号的 `SuperState` | 只读。还没有超级管理员角色 → `not_found`（`details.reason` 为 `no_super_role`）；找不到 → `not_found`（`no_account`）；不是超级管理员 → `request.invalid`（`reason` 为 `not_super`） |
| `recover_reset_password(db, settings, account, password)` | 账号、临时密码原文 | 重设后的 `SuperState`（`disabled` 照旧，`locked` 为否） | 先检查密码（不合格 → `request.invalid`，`details.field` 为 `new_password`，`reason` 同 api.md 6.6 改密码）、算好摘要（慢的计算不占锁），再按顺序：本事务的等锁上限 → 锁超级管理员角色 → 判断（错误同 `recover_target`）→ 删这个账号全部的输错记录 → 锁管理员行 → 作废他全部后台登录（原因 `password_reset`）→ 写新密码、设“必须先改密码”、版本号 +1 → 操作记录 `admin_reset_password`，操作者为空。不改停用状态 |
| `recover_enable(db, settings, account)` | 账号 | 改了没有：已经是启用时为否，不改、不记 | 本事务的等锁上限 → 锁超级管理员角色 → 判断 → 锁管理员行 → 清掉停用时间、版本号 +1 → 操作记录 `admin_enable`，操作者为空。“必须先改密码”不变；停用时作废的登录不恢复 |

- 这几个方法都在调用者的事务里，不提交。
- 等锁：每等一把锁最多 `admin_recover_lock_timeout_s` 秒（数据库 `lock_timeout`，只对这个事务），超过时数据库报 `LockNotAvailable`，调用者撤回整个事务。

**命令的结果**（提示中英都写，文字集中在命令文件开头的 `TEXT`）：

| 情况 | 显示 | 退出码 |
| --- | --- | --- |
| 重设成功 | 已重设；把临时密码当面或用安全方式交给本人，登录后必须先改密码；账号还是停用的，提醒再运行 `enable`；同一网络本小时输错达到 `admin_login_fail_per_ip_hour` 次时要等到下一个整点（这个计数不清） | 0 |
| 启用成功；已经是启用 | 已启用；不需要启用（不改不记） | 0 |
| 找不到、不是超级管理员 | 说明原因，列出现有超级管理员和各自的情况；找不到时不回显输入的账号（可能误把密码当账号输了） | 1 |
| 还没有超级管理员角色（后端服务从没启动过） | 先启动一次后端服务，会自动建 `admin` | 1 |
| 密码不合规、两遍不同、确认的账号不一致、按 Ctrl+C / Ctrl+D、`--batch` 读不到密码 | 说明原因，或“已取消” | 1 |
| 终端不能隐藏输入 | 停下（在 `getpass` 改成显示着读之前） | 1 |
| 等锁超时 | 有别的操作正在进行，稍后重试 | 1 |
| 设置读不出 | 只列出哪几项（`VCO_` 开头的名字和检查的说法，引号里的内容换成 `…`），不显示值 | 1 |
| 数据库连不上、中途出错 | 只说错误类别和代码 | 1 |
| 最后提交那一步出错或被打断 | 不确定有没有生效（见下） | 1 |
| 用法错误：少参数、多参数（如把密码写在命令里）、不认识的动作、`--batch` 用错 | 用法 | 2 |

除了最后提交那一步，以上出错都不改任何东西。

**连接断开后怎么确认有没有生效**：没提交的，数据库自动全部撤回；已提交的就已生效。不确定时：`enable` 重新运行，看第 1 步显示的是“停用中”还是“正常使用”，在确认处按 Ctrl+C 退出；`reset-password` 再运行一次即可（以最后一次的临时密码为准）。

**必须一直成立的规则**：

- 临时密码不从命令行参数读，不打印、不写日志、不写进操作记录；数据库密码、密码摘要、设置里的密钥同样不出现在屏幕和日志里，出错时也一样（命令用自己的数据库连接，设为出错时不带语句参数 `hide_parameters`；出错只说类别）。
- 只能救超级管理员；不能新建管理员，不能改角色。所以如果有人直接改过数据库、弄得已经没有任何账号持有超级管理员角色（后台里做不到：不能去掉自己的超级管理员角色，也不能删管理员），命令只会列出“（没有）”，这时只能手工修数据库。
- 效果与后台的重置密码、启用（api.md 6.7）相同，只有操作者为空（后台“操作记录”页显示“—”）；加锁顺序也相同（超级管理员角色 → 输错记录 → 管理员行 → 登录），与登录、维护清理、后台权限操作同时进行不会互等（ISS-152、ISS-153）。与后台不同的两点：不核对版本号（后台拿旧版本号操作这个账号会得到 `admin.conflict`）；已经是启用时不改不记。
- 不清“同一网络每小时输错上限”（`admin_login_fail_per_ip_hour`，按整点计数）。
- 正式环境照常能用（开发命令 `devtools/set_password.py` 在正式环境拒绝）；能运行它的前提是有服务器和数据库的权限。

**规则出处**：ISS-154（PLAN-041-v1，Q1–Q7 都按建议）；原来的手工步骤见 PLAN-015-v1-A1 第十二节。

## 二、共享包

### 2.1 共用接口调用

- **代码位置**：`packages/contracts/src/client.ts`（`index.ts` 一并导出它和推送、事件的共用代码）。
- **谁在用**：网站 `apps/web/src/app.tsx`、管理后台 `apps/admin/src/api.ts`、插件后台 `apps/extension/src/sw.ts` 和 `logout-pending.ts`。

| 方法 | 输入 | 做什么 |
| --- | --- | --- |
| `createClient(opts)` | `baseUrl`（`""` 同源，或完整网址）；`getToken`（插件：给访问令牌）；`csrf`（网站、管理后台：读 CSRF Cookie）；`fetchImpl`（换掉 `fetch`，如管理后台的定时请求加请求头、测试） | 返回 `ApiClient`：`get`、`post`、`patch`、`put`、`del`、`upload` |
| `ApiClient` 的方法 | 路径（不带 `/api/v1`，带编号的部分用模板字符串，可带 `?` 查询参数）、请求内容 | 发一次请求：地址 = `baseUrl + "/api/v1" + 路径`；带 `accept: application/json`；有内容时按 JSON 发（`upload` 原样发文件，类型取文件的，没有就 `application/octet-stream`）；`post` 不给内容时发 `{}`，可另带请求头。给了 `getToken`：拿到令牌就带 `authorization: Bearer …`，不管拿没拿到都不带 Cookie；没给 `getToken`：同源带 Cookie。不是 GET 且有 `csrf` 且读到值 → 带 `x-vco-csrf`。204 返回空；其余返回解析好的 JSON |
| `readCookie(name)` | Cookie 名 | 读一个 Cookie 的值（解码后）；不在网页里或没有为 `null` |
| `ApiError` | — | 出错时抛出：`code`、`status`、`retryable`、`details`。怎么由回答得出、调用方怎么处理见 [errors.md](errors.md) 第二节 |

- **按接口清单检查调用**（B1，ISS-140）：`ApiPath`、`ApiResponse`、`ApiBodyArgs`、`ApiArgs` 这几个类型取自由后端 `openapi.json` 生成的 `api.d.ts`：写错路径、少带必须的请求内容、读不存在的回答字段，在类型检查时就报错。路径按段数和写法对上单个接口（固定路径优先，如 `/prices/rates` 不当成 `/prices/{price_id}`）；每次调用要写一个确定的路径，不要写成“二选一”的表达式（对不上单个接口会报错）。只是类型，运行时的代码不变。

**必须一直成立的规则**：网站、管理后台、插件都经它调用接口，出错的回答都变成同一种 `ApiError`；插件用令牌、不带 Cookie，网站和管理后台用同源 Cookie 加 CSRF 请求头（api.md 1.3）。

**规则出处**：ISS-140（PLAN-015-v1-B1）；F18.7（上传文件）；api.md 1.3。

## 三、插件

代码在 `apps/extension/src`，下面的路径都省略这个前缀。插件分五处运行。内容脚本和页面环境脚本之间用页面事件（3.3、3.4），其余彼此只经浏览器的插件消息通信：

| 在哪里运行 | 文件 | 说明 |
| --- | --- | --- |
| 插件后台 | `sw.ts`（含 `overlay/worker.ts`） | MV3 service worker，浏览器随时可能停掉再唤醒：内存里的东西会丢，要留下的存进 `chrome.storage`。登录凭据、接口调用都只在这里 |
| 内容脚本 | `content.ts`（含 `capture/`、`overlay/controller.ts`） | YouTube / X 页面里的隔离环境，读不到登录凭据，只接受插件后台的消息 |
| 页面环境脚本 | `page/youtube-main.ts`、`page/x-main.ts` | 网页自己的环境（MAIN world），读播放器和页面数据；回传的内容和网页一样不可信 |
| 插件隐藏页面 | `offscreen.ts`（含 `segment/`） | 语音检测、切段、压缩 |
| 面板 | `popup.tsx`、`popup-video.tsx` | 工具栏面板；只经消息让插件后台做事 |

**消息来源核对**（`sw.ts`）：

- 面板消息（`shared.ts` 的 `PopupRequest`）只接受本插件自己的页面（`sender.url` 以插件地址开头）；网页和内容脚本发来的不处理。
- 录音消息（`vco.audio.*`）只接受本插件的内容脚本（来自标签页），并且只接受这个标签页登记在录的那个任务（3.4）。
- 网站专用通道（`onMessageExternal`）：清单的 `externally_connectable` 在构建时只写构建时的默认服务（官方网站，`scripts/finalize.mjs`）；运行时再核对发消息的网站和当前服务同源，不是就不回答。换成自建服务后，自建服务的网站不在清单里，走 3.1 的 `launchWebAuthFlow`。
- 任务编号只接受 `job_` 加 1–40 位小写字母数字，字幕编号只接受 `sub_` 加 1–40 位（`replay.ts` 的 `VERSION_ID`），帖子编号按 `detect/types.ts` 的 `X_ID`。

**本机记录**：

- `chrome.storage.local`（`shared.ts` 的 `Stored`，`load` / `save` / `clear` 读写）：服务地址、刷新令牌、账户、界面语言、登录进行中、登录提示、没完成的退出（3.1）、安装编号、看字幕时长（3.8）。
- `chrome.storage.session`（浏览器关闭后清空）：访问令牌、本会话的任务、在录的标签页、防重复编号、自动开始、离开帖子页（3.1、3.2、3.4），浮窗的几份记录（3.7）。
- 两处都在插件后台一启动就限制为仅插件自身可读（`storage-access.ts` 的 `restrictStorage`：`setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })`，Chrome 102 起有，插件最低要求 116）。方法不存在或调用失败时在插件后台日志里记一条 `[VCO] …`，照常使用。是否真的生效由浏览器测试 `tests/e2e/c5.spec.ts` 实测。
- **整份读出、改一项、整份写回的记录排队改**（`storage-queue.ts` 的 `serial(fn)`）：排队的有本会话的任务、在录登记、已保存字幕、隐藏、原文、自动开始、离开帖子页、防重复编号（session），浮窗位置、浮窗高度、安装编号、看字幕时长（local）。**不排队的**：浮窗样式和双语开关（`overlayLocal`、`overlayBilingual`，3.7）、没完成的退出（`logoutPending`，3.1），同时改时可能丢一条（3.9）。插件后台只有一条队伍，`fn` 等前一个做完（成功或失败）才开始，两件事同时发生时后写的不会冲掉先写的。只有插件后台写这些记录（面板、浮窗都经消息让插件后台写），所以一条队伍就够。排进来的只做本机读写、不联网；`fn` 里不能再调用 `serial`（会等自己，永远等住）。

### 3.1 登录与凭据续期

- **代码位置**：`sw.ts`（令牌、登录、退出、状态几段）、`token-refresh.ts`、`logout-pending.ts`、`storage-access.ts`、`shared.ts`。
- **谁在用**：面板（`state`、`login`、`logout`、`setUiLang`、`popupOpened`）；网站专用通道（`vco.status`、`vco.login.begin`、`vco.auth.code`、`vco.setUiLang`、`vco.logout`、`vco.setServer`）；插件后台所有带登录的接口调用（`authedClient()`）；浮窗部分（3.7）。
- 接口本身（换令牌、续期、作废）见 [api.md](api.md) 2.7。插件“登录了没有”一律看本机有没有刷新令牌。

| 记录 | 存在哪 | 内容 |
| --- | --- | --- |
| `access` | session | 访问令牌和到期时刻（秒） |
| `refresh` | local | 刷新令牌 |
| `user` | local | 账户编号、邮箱 |
| `server` | local | 当前服务地址；没有时用构建时写入的 `DEFAULT_SERVER`（官方网站，网站和接口同源） |
| `uiLang` | local | 界面语言；没有或不合法时按浏览器语言（`uiLangOf`） |
| `pending` | local | 进行中的登录：校验串、原标签页、登录页标签页、开始时间、是否网站发起 |
| `loginNotice` | local | 登录完成但没能自动打开面板 |
| `logoutPending` | local | 没通知到服务器的退出，每条：刷新令牌、服务器、退出时间 |

**取访问令牌**（`accessToken()`；`authedClient()` 就是 `createClient({ baseUrl: 当前服务, getToken: accessToken })`，见 2.1）：

- 存着的访问令牌离到期还有 60 秒以上 → 直接用。
- 否则用刷新令牌换新（`POST /auth/refresh`）。同一时间只换一次，其他调用等同一个结果。没有刷新令牌 → 不带令牌发出（后端回 `auth.required`）。
- 换回来后交给 `keepRefreshed(t, 开始时的次数, 用的刷新令牌, deps)`：
  - 换的期间退出过或登录失效过（`authGen` 变了）→ 丢掉新凭据，不带令牌；
  - 存着的刷新令牌已不是这次用的（期间重新登录了）→ 不保存，改用新登录的访问令牌；
  - 否则保存（访问令牌存 session，刷新令牌存 local）；保存期间退出了 → 再删掉，不带令牌。
- 换新被拒（`auth.refresh_invalid` 或 401）：存着的刷新令牌仍是这次用的 → 登录失效（下）；已经换了（期间重新登录）→ 不动。
- 其他错误（断网等）：这次调用出错，登录状态保留，下次调用再换。

**登录失效**（`forgetSession()`）：

1. `authGen` 加 1。
2. 让在录音的标签页停止录音（`vco.capture.stop`，不另通知后端采集结束；后端 5 分钟收不到插件消息会按 `lost` 结束采集，见 1.3）。
3. 删 session 的访问令牌和在录登记，删 local 的刷新令牌、账户、登录进行中、登录提示，清掉本会话加载过的已保存字幕记录（3.7），去掉图标标记。

什么时候算失效：换新被拒（上）；面板读状态、读当前视频、查找或加载已保存字幕时后端回 `auth.session_expired` / `auth.required`；浮窗部分报登录失效、且本机凭据仍是那时的那一份（3.7）；退出（下）。

**面板登录**（`login` → `startLogin()`，面板不等结果）：

1. 先补做没完成的退出（下）。
2. 生成 PKCE（`pkcePair()`：48 个随机字节 base64url 作校验串，它的 SHA-256 再 base64url 作 challenge）。
3. 官方服务：新标签页打开 `{服务}/login?from=extension&cc=<challenge>`，记 `pending`（校验串、原标签页、登录页标签页、开始时间）。网站登录后经专用通道发来 `vco.auth.code`。
4. 自建服务（网站不在清单的 `externally_connectable` 里）：记 `pending`，用 `chrome.identity.launchWebAuthFlow` 打开同一地址再加 `&redirect=<插件回调地址>`，从回调地址取 `code` 直接换（ISS-008）。

**换成插件登录**（`finishLogin(code)`，回答 `{ ok, popupOpened?, error? }`）：

- 没有 `pending` 或已超过 15 分钟 → `auth.exchange_invalid`；补做退出后当前服务仍有没补完的 → `network`。这两种都不发请求。
- `POST /auth/extension/exchange`（登录码 + 校验串）→ 存凭据 → `GET /me`：存账户编号、邮箱，账户的界面语言合法就存 → 删 `pending` → 报一次“已安装”（关联账户，3.8）。不管读账户成不成功，都通知各浮窗重新连接（ISS-034 ②）。
- 换码或读账户出错 → `error` 为错误码（不是接口错误时为 `internal`）；`pending` 留着。读账户出错时凭据已经存下（插件已算登录），只是没存账户信息。
- 网站发起的（`pending.fromWeb`）：到此结束，`popupOpened: false`。
- 面板发起的：切回原标签页、聚焦窗口、`chrome.action.openPopup()`；打开了就关掉登录页。打不开 → 记 `loginNotice`，图标加黄色小圆点（网站提示“再点一次 VCO”）；面板打开时（`popupOpened`）清掉。

**网站发起的跟随登录**（`vco.login.begin`，网站已登录、插件没登录时）：先补做没完成的退出；当前服务仍有没补完的 → 不回答。否则生成 PKCE，记 `pending`（`fromWeb: true`），把 challenge 回给网站（校验串只留在插件里）；网站拿到登录码后发 `vco.auth.code`（码长不超过 200，否则 `{ ok: false }`）。

**退出**（面板 `logout`、网站 `vco.logout`、切换服务 → `logout()`）：

1. 停止所有标签页的录音，并通知后端采集结束（原因 `logout`，3.4）。
2. 有刷新令牌：加一条没完成的退出（刷新令牌、当前服务、时间）。
3. 登录失效（上）：本机立刻退出，面板马上显示没登录。
4. 在后台补做（不等）：通知服务器作废这一对登录（插件这份和换码的那份网站登录，api.md 2.7）。

**补做没完成的退出**（`flushLogout()`，同一时间只做一轮；`flushFresh()` 等正在做的那一轮结束后再做一轮，因为那一轮可能是网络恢复前发的、或不含刚记下的）：

- 逐条：退出超过 30 天（`PENDING_TTL_MS`，与后端刷新令牌有效期一致）的丢掉；否则 `sendRevoke`：`POST /auth/extension/revoke`，只发给记下的那个服务器，10 秒超时。成功、或明确的 4xx（不含 408、429）→ 删掉；连不上、超时、408、429、5xx → 留着。补做期间新加的一并保留。
- 什么时候补：插件后台每次被唤醒、浏览器启动、面板读状态、网站查状态、登录前、跟随登录前、换码前。
- `blocksLogin(list, server)`：当前服务还有没补完的 → 不登录、不跟随（免得网站那份还没作废又自动登录回去）；别的服务器的不影响。

**面板读状态**（`state` → `popupState()`）：

- 在后台补做退出（不等）；同时读 `GET /extension/latest` 和 `GET /health`，读不到 → `serverError`。
- 已登录时读 `GET /me/preferences`，合法的界面语言存下来。回 `auth.session_expired` / `auth.required` → 登录失效、`loggedIn: false`；其他错误 → `serverError`。
- 还回：邮箱、服务地址、是不是官方服务、版本、安装方式、最新版本、构建编号和本机最新构建编号（面板据此提示开发版过旧，`dev-build.ts`：开发方式安装、两个编号都有且不同才提示；发布包没有构建编号，不提示，M4.9 用户选 A）、登录是否进行中、是否模拟模式（`health.simulated`）、当前标签页是不是等登录的回看链接（3.7）。

**其他网站消息**：

| 消息 | 做什么 |
| --- | --- |
| `vco.status` | 在后台补做退出（不等）；回答已安装、版本、构建编号、安装方式（取不到为 `other`）、是否固定在工具栏（取不到为 `null`）、是否登录、当前服务地址（F16.3） |
| `vco.setUiLang` | 合法就存（不再告诉后端） |
| `vco.setServer` | 只接受 https 网址或官方服务地址本身；先退出当前服务（两边账户互不相通，不迁移任何凭据），再记新的服务地址 |

- 面板 `setUiLang`：存下、通知各浮窗；已登录时 `PATCH /me/preferences`（失败不管）。
- 插件第一次安装（`onInstalled` 的 `install`）时打开 `{服务}/install?installed=1`（需求 3.1）。

**对外的方法与常数**：

| 名字 | 文件 | 说明 |
| --- | --- | --- |
| `load()`、`save(patch)`、`clear(keys)` | `shared.ts` | 读、改、删 local 记录（`Stored`） |
| `serverOf(s?)`、`uiLangOf(s)` | `shared.ts` | 当前服务地址；界面语言 |
| `send(msg)` | `shared.ts` | 面板发消息给插件后台（`PopupRequest`）；回答的类型 `PopupState`、`VideoView`、`StartResult`、`LookupResult`、`LoadResult`、`ReplayNotice` 都在 `shared.ts` |
| `pkcePair()` | `sw.ts` | 生成校验串和 challenge |
| `keepRefreshed(t, 开始时的次数, 用的刷新令牌, deps)` | `token-refresh.ts` | 续期回来后存不存（上；`deps` 见 `KeepDeps`） |
| `sendRevoke(p, fetchImpl?)`、`flushPending(list, now, send)`、`blocksLogin(list, server)` | `logout-pending.ts` | 补做退出（上）；`LogoutPending`：刷新令牌、服务器、退出时间；`PENDING_TTL_MS` 30 天 |
| `restrictStorage(areas, log?)` | `storage-access.ts` | 两处存储限制为仅插件自身可读 |
| `buildOf(versionName)`、`devStale(installType, build, devBuild)` | `dev-build.ts` | 从清单“版本名称”末尾括号里取 8 位构建编号（如 `0.1.0 (1a2b3c4d)`）；要不要提示开发版过旧 |

**必须一直成立的规则**：

- 访问令牌、刷新令牌只在插件后台的受保护存储里；网页、内容脚本、页面环境脚本都拿不到。
- 退出后，退出前发出的续期请求回来也不会让插件变回登录（`authGen`）；重新登录后，旧的失效判断不会清掉新登录（比较刷新令牌）。
- 当前服务有没补完的退出时，不登录、不跟随登录。
- 退出先在本机生效，不等服务器；通知不到服务器的留着补做。

**规则出处**：F04.4、F04.11（PLAN-009-v1-F04.11-v2）、F16.3、F16.5；ISS-008、ISS-034；C5（R-P2-23）；需求 3.1。

### 3.2 当前视频、开始翻译与防重复

- **代码位置**：`sw.ts`（当前视频、开始翻译、录音路径的开始、已保存字幕、资料库“在原站接着生成”几段）、`start-key.ts`、`start-outcome.ts`、`auto-note.ts`、`saved-text.ts`（`askedSource`、`currentSource`、`captionLanguages`、`continueState`、`continueSource`、`orderOthers` 等）、`replay.ts`（`VERSION_ID`、`replayUrl`）。
- **谁在用**：面板（`detect`、`start`、`lookup`、`loadSaved`、`job`、`cancel`、`resume`、`captureState`、`openPage`、`openYoutube`、`openPost`）；网站专用通道（`vco.continue`）。
- 接口见 [api.md](api.md) 3.7（认出视频）、3.8（开始任务）、3.9（上传字幕、停止、继续）、3.10（已保存字幕与共享）。

**本会话的记录**（storage.session）：

| 记录 | 内容 |
| --- | --- |
| `jobs` | 视频（识别出的候选 `key`）→ 本会话为它开始的任务编号。新记一个时同时删掉这个视频本会话加载过的已保存字幕记录（不再自动显示）；只留最近 50 个视频 |
| `startKeys` | 视频 → 没拿到回答的那次开始（防重复编号，下） |
| `autoTabs` | 标签页 → 资料库“在原站接着生成”打开的那一份（下） |
| `leftAudio` | 标签页 → 因离开 X 帖子页而停止录音的任务（X 信息流的说明，下） |

**当前视频**（`detect` → `videoView(select?, tabId?)`，回答 `VideoView`）：

1. 标签页：给了 `tabId` 用那个（自动开始），否则当前窗口的当前标签页。
2. 识别（`detectInTab`）：网址不是 `https://www.youtube.com/`、`x.com`、`twitter.com` → `none`。问内容脚本 `vco.detect`（3.3）。问不到（插件安装或重新加载前就打开的页面没有内容脚本）→ 注入 `content.js`，再问 `vco.main.check` 页面环境脚本还在不在（插件重新加载后它仍留在页面里），不在才注入 `youtube-main.js` / `x-main.js`（不重复挂接，也不靠网页上的全局标记，S2b）→ 再问一次；仍失败 → `unrecognized`。
3. X 信息流（`x_feed`）：只回信息流说明（`feed-notes.ts` 的 `feedNoteKinds`）。取本会话最近一个 X 视频的任务（`GET /jobs/{id}`）：没结束、来源不是声音 → `caption`（离开帖子页照样翻译完）；它正是这个标签页因离开帖子页停止录音的那个 → `audio`。
4. 识别不是 `ok` → 到此为止。
5. 选视频：面板给的 `select` 在候选里，就按标签页记住（只在内存，插件后台被停掉后回到默认）；用记住的，否则识别给的 `selected`，否则第一个。
6. 浮窗状态、回看链接的说明、本会话加载过的已保存字幕（3.7）。
7. 同时请求：`POST /videos/resolve`（平台、编号、帖子、时长、页面探测到的直播 / 能否播放 / 字幕轨道）、`GET /me/preferences`、目录（`GET /languages`、`GET /domains`，插件后台活着期间只读一次）。默认目标语言和领域取偏好。本会话为这个视频开始过任务 → `GET /jobs/{id}`（读不到为 `null`）。
8. 出错：`auth.session_expired` / `auth.required` → 登录失效（3.1）、`error: 'auth'`；其他 → `error: 'server'`。

**开始翻译**（`start` → `startJob(msg, tabId?)`，回答 `StartResult`）先查：

| 情况 | 回答 |
| --- | --- |
| 面板给了 `select`，但现在选出的视频不是它 | 识别为“正在加载”→ `notready`（先播放几秒，面板保留），否则 `moved`（面板换成当前视频）（ISS-088、PLAN-006-v2-ISS-088-089-r1） |
| 没有视频、没认出来、有不可用原因、没有字幕来源、没有标签页 | `unavailable` |
| 本会话这个视频的任务还没结束 | `job`（原来那个） |
| 来源是声音 | 走录音路径（下） |

有字幕的视频：

1. 问内容脚本取字幕（`vco.captions`：视频编号、源语言、目标语言，3.3）。取不到 → `capture`，`reason` 为原因（内容脚本不在为 `no_content_script`，没回答为 `no_response`）。
2. 面板确认过“停止并切换”（`stopActive`）：`POST /jobs/{id}/cancel`；停成了 → 告诉浮窗新状态，停止那个任务的录音（3.4）。
3. 取翻译配置（`GET /model-profiles`），建任务（`createJob`，带防重复编号，下）。请求内容：视频、源 / 目标语言、领域（自定义时带文字）、翻译配置、`source_path`（按实际取到的字幕：平台自动字幕 `platform_auto`，否则 `human_caption`，ISS-085）、`force_regenerate`（重新生成一份）、接着做的那一份（`continue_version_id` 自己的，`continue_shared_version_id` 别人共享的；只接受字幕编号格式，重新生成时都不带）、开始时的播放位置、视频信息（标题、作者、封面、时长）。
4. 命中已有字幕或没建任务 → `cache`。
5. 记进本会话任务；上传字幕（`POST /jobs/{id}/source-track`）。没被接受：错误码 `source.changed` → `changed`（作者改过字幕），否则 `rejected`。接受了：存原文给浮窗、通知这个标签页显示浮窗（3.7）、结束这个标签页的自动开始（下）→ `job`。
6. 上传请求出错：停止这个任务（`cancel`，失败不管），`uploadFailure(e)`：错误码 `job.invalid_transition` 且从 `blocked_configuration` 到 `failed`（任务在“需要配置”时字幕不合格）→ `rejected`（面板显示“这份字幕无法使用”，ISS-208），其余 `error`。
7. 建任务时出错：`job.active_exists` → `active`（带那个任务的编号）；`version.not_continuable` → `notcontinuable`；其余 `error`。

录音路径（`startAudio`）：

1. 这台电脑的浏览器能不能做语音检测和 Opus 压缩：确保插件隐藏页面在，问 `vco.seg.check`（码率 24000，只问支不支持；实际码率随任务由后端给）。不能 → `noaudio`，`reason: 'unsupported'`（面板显示“不支持”，S3-Q4）（3.6）。
2. 先试录（`vco.capture.prepare`，3.4）。不成：原因 `no_audio` / `unsupported` → `noaudio`，其余 → `capture`。
3. 停止并切换：同上。
4. 取翻译、识别配置，建任务：同上，另带识别配置、`source_path: 'audio'`、`audio_upload: 'segments'`（插件切段、压缩后一段一段传，ISS-181 S3）。
5. 命中已有字幕 → 让内容脚本丢掉试录（`vco.capture.discard`）→ `cache`。
6. 记进本会话任务。这个标签页之前在录别的任务 → 通知后端那个采集结束（`navigate`，独立审查 B8）。登记这个标签页在录这个任务（3.4）。
7. 读偏好（读不到时字幕缓冲按开），发 `vco.capture.begin`（任务编号、任务的 `audio` 设置、字幕缓冲开关、界面语言）。没开始成 → 撤掉登记、停止任务 → `error`。
8. 通知浮窗显示、结束自动开始 → `job`。
9. 出错：让内容脚本丢掉试录，错误码同上。

- 面板按 `start-outcome.ts` 的 `startOutcome` 区分提示：`noaudio` 且 `unsupported`（浏览器不支持）与录不到这个视频的声音分开说（F09.2）。

**防重复编号**（`createJob`、`start-key.ts`）：

- 后端按 `Idempotency-Key` 加请求内容认重发：编号和内容都相同 → 回原来那个任务；编号相同、内容不同（哪怕只是播放位置变了）→ `job.idempotency_conflict`（api.md 3.8）。
- 建任务前 `pickStart(m, 视频, 请求, 现在, newKey)`：先删掉超过 10 分钟（`START_KEY_TTL_MS`）的。这个视频有没拿到回答的那一次、并且“选择”相同（请求去掉 `initial_position_ms`、`video_meta` 后按字段名排序比较）→ 用回原编号，**原样发第一次的请求**；否则用新编号（`crypto.randomUUID()`）并记下。记录读改写排队做。
- 拿到明确回答（建成、命中已有字幕、4xx 拒绝）→ 删掉这个编号（`dropStart` 只删同一编号，期间已换成新的不动）。没拿到回答（不是接口错误、`network`、5xx：`unanswered`，请求可能已到服务器）→ 留着。
- 用回原编号拿到的任务已经结束（如一直没收到声音被自动结束）→ 编号已删，用新编号再建一次。
- 不自动重发：只有你再点一次开始才重发（DEC-011“结果不确定的不自动重试”）。

**停止、继续和其他面板消息**：

| 消息 | 做什么 |
| --- | --- |
| `job` | `GET /jobs/{id}`；出错回 `null` |
| `cancel` | `POST /jobs/{id}/cancel`；成了 → 告诉浮窗新状态，停止这个任务在各标签页的录音（3.4）；出错回 `null` |
| `resume` | `POST /jobs/{id}/resume`（“需要配置”的录音任务配好后继续）；成了 → 告诉浮窗新状态 |
| `captureState` | 找到在录这个任务的标签页，问 `vco.capture.alive`；是同一任务时回是否被你暂停（字幕缓冲自动暂停的不算）、是否在用提前拿到的声音（字幕同步；否则是边看边出），否则都为 `null`（面板显示“已暂停 · 继续播放后接着生成字幕”，用户 2026-10-11 选 A） |
| `openPage` | 在新标签页打开当前服务的某一页（路径不以 `/` 开头时打开首页） |
| `openYoutube` | 只打开由视频编号重新拼成的 YouTube 链接 |
| `openPost` | 只接受帖子编号，拼成 `https://x.com/i/status/<编号>`，在当前标签页打开（PLAN-006-v2-ISS-088-089-v2 Q4） |

**查找和加载已保存字幕**（F09.1）：

- `lookup`：视频编号（后端的视频编号，2–5 个小写字母、`_`、1–40 位小写字母数字）、目标语言、领域格式不对 → `invalid`；自定义领域没写文字 → `none`。`POST /subtitle-matches`：有没结束的任务 → `active`；有自己的或别人共享的，或这个视频有你自己其他设置的字幕（回答的 `others` 不为空）→ `found`，带上 `others`（照后端的顺序）和 `othersTotal`（`others_total`；旧后端没有这两个字段时 `others` 为空、`othersTotal` 为 `others` 的行数）；都没有 → `none`。登录失效 → `auth`；422 → `invalid`；其他 → `error`。
- `loadSaved`（加载到当前标签页）：别人共享的（`shared`）先确认当前视频还是它，再 `POST /subtitle-versions/{id}/reuse`（带视频信息；资料库多一项“来自共享”，F11.2）。然后读字幕（`GET /subtitle-versions/{id}/cues`），视频对不上 → `unavailable`；对上了交给浮窗显示、记进本会话（3.7）→ `ok`。登录失效 → `auth`；`not_found` → `unavailable`；其他 → `error`。

**资料库“在原站接着生成”**（网站 `vco.continue` → `continueFromSite`；F10.7-v2，PROTO-001-v12）：

1. 字幕编号格式不对 → `bad_request`；时间不是非负数按 0；没登录 → `login`。
2. 读字幕（`GET /subtitle-versions/{id}/cues`）：登录失效 → `login`，`not_found` → `not_found`，其他 → `error`。
3. 拼回看链接（`replayUrl`：原视频网址去掉 `#` 之后的部分，加 `#vco=<编号>&vco_t=<秒>`），不是支持的网站 → `bad_request`。
4. 先把字幕交给浮窗部分备用，新标签页打开链接，记下这个标签页要自动开始（`autoTabs`：哪一份、阶段 `open`、网站说明框里你同意停止的那个任务）→ `{ ok: true }`。
5. 回看链接加载好这份字幕后（3.7 回调 `autoLoaded`）：
   - 字幕已完整 → 结束，浮窗说“已经完整”。
   - 最近 20 个任务里有这一份没结束的 → 结束：它在“需要配置” → 说“没能自动开始”，否则说“正在生成中”（独立审查低 7）。
   - 来源是声音：记录仍在、仍是 `open` 时改为 `wait`（期间你可能已在面板开始，独立审查低 4），浮窗说“等播放”，开始等播放（3.7）：开始播放 → 自动开始；10 秒没播放 → 浮窗说“点一下播放”。
   - 其他 → 自动开始。
6. 自动开始（`autoGo`）：先删记录（只开始一次）；本会话加载的已不是那一份 → 不做；`continueState(那一份, currentSource(探测结果), 有不可用原因)` 不是 `ok`（不是部分字幕、视频不可用、还没探测到来源，或来源和那一份不同）→ 说“没能自动开始”。否则用和面板“接着生成”同一段开始（`startJob`；源语言 `continueSource('auto', 那一份)`：那一份有源语言且不是 `und` 就用它，人工字幕要按同一种语言取才能和原来的核对；目标语言、领域取那一份的）。回 `active` 且正是网站说明框里你同意停止的那个 → 带 `stopActive` 再开始一次（只停这一个，Q1）。浮窗说明按 `autoStartNote`：`job` → 开始了，`changed` → 字幕被作者改过，`noaudio` → 录不到声音，`cache` → 已经完整，其余（含视频变了、暂时认不出）→ 没能自动开始（PLAN-006-v2-ISS-088-089-r1 补充 A）。
7. 这个标签页已经开始了任务（自动开始，或你在面板点了“接着生成”）→ 删记录，浮窗说“开始了”，不再等播放。标签页关掉 → 删记录。

**对外的方法与常数**：

| 名字 | 文件 | 说明 |
| --- | --- | --- |
| `pickStart(m, video, body, now, newKey)`、`dropStart(m, video, key)`、`unanswered(e)` | `start-key.ts` | 防重复编号（上）；`PendingStarts`：视频 → `PendingStart`（选择、编号、第一次的请求、时间）；`START_KEY_TTL_MS` 10 分钟 |
| `uploadFailure(e)`、`startOutcome(r)` | `start-outcome.ts` | 上 |
| `autoStartNote(r)` | `auto-note.ts` | 自动开始的结果 → 浮窗说明 |
| `askedSource(source)` | `saved-text.ts` | 面板选的源语言 → 查找已保存字幕、判断来源、开始任务用的源语言：空的、`und` / `mul` 系（`detect/types.ts` 的 `isUndetermined`，规则同后端 `is_undetermined`，任何大小写、带后缀）都是 `auto`，其余原样。“其他语言…”输入框里仍显示你打的字（PLAN-038-v1，ISS-238） |
| `currentSource(probe, source?)`、`continueState(v, current, unavailable)`、`continueSource(source, v)` | `saved-text.ts` | 上（`SourceKind`：`human_caption` / `platform_auto` / `audio`）。面板传进来的 `source` 都先经过 `askedSource` |
| `captionLanguages(probe)` | `saved-text.ts` | 视频有字幕、但没有所选源语言时面板列出的语言：后端定的来源是人工字幕（X 叫作者字幕）就给 `human_caption_languages`，是 X 平台自动字幕就给 `platform_auto_languages`（旧接口没给时为空），其余（录声音、还没定来源、没有探测结果）为空。X 同时有作者字幕和平台自动字幕时只给作者字幕的（作者字幕没有所选语言时也不改用平台自动字幕）。给出的每种语言选了以后 `currentSource` 都不是 `null`（PLAN-038-v1，ISS-240） |
| `savedDate`、`savedMeta`、`sourceName`、`partialKey` | `saved-text.ts` | 面板里已保存字幕的说明文字：保存日期 · 目标语言 · 领域；来源名称（中文句子里以英文字母开头的名称前加空格，用户 2026-10-17）；部分字幕用哪句说明（有没翻译成功的句子时说几句没翻译，一句都没有时说“视频还有部分没有字幕”，用户 2026-10-13） |
| `OTHERS_SHOW`、`orderOthers(rows, target, lang)`、`sameSetting(r, target, domain, custom)` | `saved-text.ts` | 面板“这个视频已有你的字幕，但设置和现在选的不同”（ISS-258）：先显示 3 行；后端排好的 `others` 里，和现在目标语言相同（不分大小写）的一组放最前、组内不动，其他目标语言的几组按界面语言的语言名称（`languageName`）排（用户 2026-12-20 选 A）；和现在选的是同一种设置（目标语言不分大小写相同、领域相同、自定义描述去首尾空格后相同）的行要写源语言 |
| `otherDomain`、`otherState`、`otherSource`、`otherWhat`、`othersLine` | `saved-text.ts` | 列表每一行的文字：领域（自定义写描述）；状态（完整字幕 / 正在生成 / 部分字幕）；源语言（记为 `und` 时写识别出的语言，识别不出写“自动识别”）；按钮的读屏名称“语言 · 领域（· 源语言）· 状态”；情况 B 那一行（英文 1 种时用单数 `popup.others.foundLineOne`） |
| `feedNoteKinds(last, leftAudioJobId)` | `feed-notes.ts` | X 信息流说明（`FeedNote`：`caption` / `audio`） |
| `replayUrl(canonicalUrl, versionId, ms)` | `replay.ts` | 拼回看链接（3.7） |

**必须一直成立的规则**：

- 取不到字幕、录不到声音、浏览器不支持、视频变了、暂时认不出：都不建任务、不花钱。
- 同一次开始只用一个防重复编号；拿不到回答时不自动重发，再点开始才原样重发，服务器回原来的任务，不会建出两个。
- 自动开始只开始一次；只停止网站说明框里你同意停止的那一个任务。
- 面板没找到已保存字幕时显示“这次用哪种来源”一行和说明（`popup-video.tsx`）：`currentSource` 是人工字幕 / X 平台自动字幕 / 录声音时照各自的写；视频不可用（有 `unavailable_reason`）时只显示原因。**视频有字幕、但没有所选源语言**（`currentSource` 为 `null` 且 `captionLanguages` 不为空）时显示“✕ 字幕里没有所选的源语言”（`popup.pathNoLang`）和黄色提醒，列出 `captionLanguages` 的语言（最多 3 种，目标语言、英语排前，同 `captionSummary`；超过 3 种写共几种：`popup.noLangNote` / `popup.noLangNoteMore`），说明改成“自动识别”或其中一种就能开始；不点名所选的语言。这时仍不能开始（2026-10-17 决定），不显示录声音的说明（PLAN-038-v1 Q3 = A，PROTO-001-v27）。
- **这个视频你自己其他设置的字幕**（`lookup` 的 `others`，`popup-video.tsx` 的 `Ready` / `OthersList`，PROTO-001-v29）：没找到时（情况 A）列表放在领域（和描述框）下面、来源一行上面，和现在目标语言相同的第一行是黄色主按钮、“开始翻译”降为次按钮，开始按钮上方说明“会另做一份新字幕”（开始不了时不显示）；找到自己的（情况 B）在最下面加收起的一行“这个视频还有 N 种其他设置的字幕 [查看]”；只找到别人共享的（情况 C）在共享那一块下面展开，从情况 B 点了“改用这份”时只有“返回”、不列。查找中保留上次展开显示的列表（情况 A / C），变灰、按钮不可点；查找失败只显示重试。点“改用这个设置”只改这一次面板上的源语言（`switch_source`）、目标语言、领域（自定义连描述），不改设置里的默认值，再查一次；查完焦点落到结果提示（`#o-result`）、来源一行（`#o-none-step`），或任务进度（`.ext-status`）。`LanguageSelect` 的值被外面改了时按新值重新判断“其他语言…”（两个方向）。

**规则出处**：F07.1、F07.2、F07.3、F09.1、F09.2、F09.3、F10.7-v2、F11.2、F11.3；C5（P3，Q5）；DEC-011；ISS-085、ISS-088、ISS-208；ISS-181 S3；PLAN-006-v2-ISS-088-089-v2、-r1；ISS-238（PLAN-038-v1 Q1 = A，`askedSource`）；ISS-240（PLAN-038-v1 Q3 = A，`captionLanguages`，PROTO-001-v27）；ISS-258（PLAN-051-v1，PROTO-001-v29，`others`）。

### 3.3 站点识别与取字幕

- **代码位置**：`content.ts`（识别、取字幕、通道几段）、`detect/types.ts`、`detect/youtube.ts`、`detect/x.ts`、`detect/x-parse.ts`、`detect/captions.ts`、`detect/channel.ts`、`page/channel.ts`、`page/youtube-main.ts`（播放器信息、人工字幕；来源 A 的挂接见 3.4）、`page/x-main.ts`。
- **谁在用**：插件后台（`vco.detect`、`vco.captions`、`vco.main.check`，3.2）；浮窗找视频（3.7）；试录前找视频（3.4）。

**怎么加载**（清单见 `scripts/finalize.mjs`）：`content.js` 在 YouTube、X、twitter 三个网站的页面加载完时注入；`youtube-main.js`、`x-main.js` 在页面一开始（`document_start`，早于网页自己的脚本）注入到网页环境（MAIN world）。插件安装或重新加载前就打开的页面，由插件后台补注入（3.2）。

**内容脚本和页面环境脚本的通道**：

- 用 `document` 上的自定义事件，内容是 JSON 文字。事件名字在打包时按插件代码内容算出（`scripts/page-channel.mjs`，经 `build-page.mjs` 写入），不是固定名字：网页不知道名字，就旁听不到插件在问什么，也冒充不了页面脚本回假字幕（C5，P3）。
- 内容脚本 `askPage(请求, 超时)`：每次带随机编号，只收编号对上的回答，格式不对的忽略；超时（默认 1.5 秒）当作没回答。
- 页面一端（`page/channel.ts`）在网页的脚本之前运行，先存好浏览器原版的事件函数、`JSON.parse` / `stringify`、`String`、`RegExp.prototype.exec`；核对请求内容用 `matches`（原版 `exec`）。网页之后改写这几个函数本身影响不到它们；但收发时交给它们的普通对象仍继承网页可改的对象原型，网页仍可能借此看到或改动收发内容（3.9）。页面脚本里其他通用函数（字符串方法、播放器接口）也在网页手里，不是绝对防住；插件重新加载后补注入的页面脚本晚于网页的脚本，存到的可能已是网页改写过的。
- 页面环境回传的内容和网页一样不可信：内容脚本全部重新校验（`sanitizeYt`、`sanitizeX`、`sanitizeCaptions`），格式不对的丢弃。
- `vco.main.check`（补注入前用）：发一个本来就有的识别请求，600 毫秒内有回应就算页面环境脚本在。不另设可被网页探测的“ping”（S2b 独立审查 ISS-054）。
- 内容脚本只接受本插件后台的消息（不接受别的标签页、网页发来的）。

**识别**（`vco.detect` → `detect()`，回答 `Detect`）：

| 状态 | 含义 |
| --- | --- |
| `ok` | 候选视频（一帖多视频时有多个）和默认选中的那个 |
| `x_feed` | X 信息流：屏幕上看得见的、带视频的帖子，只用来打开帖子页 |
| `loading` | 暂时认不出：播放器还是上一个视频、X 数据没到、视频没播放取不到编号等 |
| `youtube_link` | X 帖子里没有视频，但有 YouTube 链接 |
| `none` | 不是视频页 |
| `unrecognized` | 出错 |

候选（`Candidate`）：`key`（`youtube:<编号>` / `x:<媒体编号>`）、平台、视频编号（X 用视频本身的媒体编号，不是帖子编号，M0）、帖子编号、标题、作者、封面、时长（直播为空）、当前位置、是否直播、能否播放（`ok` / `restricted` / `unknown`）、`captionsKnown`（知不知道有没有字幕；不知道时后端按录音处理，不猜）、字幕轨道（语言 + 人工 / 自动）。

YouTube（`detect/youtube.ts`、`page/youtube-main.ts`）：

- 从网址取编号：`/watch?v=`、`/shorts/<编号>`、`/live/<编号>`（11 位）；取不到 → `none`。
- 问页面环境脚本读播放器信息：按正在播放的 Shorts、Shorts 播放器、主播放器的顺序调用 `getPlayerResponse()`，编号要和网址一致；都没有时用页面初始数据。回编号、标题、作者、时长、直播、预告、能否播放、字幕轨道（`kind=asr` 或 `vssId` 以 `a.` 开头为平台自动，其余为人工；自动翻译不在轨道清单里）。
- 读不到、或编号和网址对不上（页内跳转后播放器还是上一个视频）→ `loading`。
- 直播中、预告、`LIVE_STREAM_OFFLINE`（首映前）都算直播，时长为空；其余时长取播放器信息的秒数，没有时取视频元素的。
- 能否播放：`OK`、`LIVE_STREAM_OFFLINE` → `ok`；空 → `unknown`；其余（年龄限制、会员专享、私享、要登录等）→ `restricted`。
- 封面固定为 `https://i.ytimg.com/vi/<编号>/mqdefault.jpg`；`captionsKnown` 总是 true。
- 视频元素：Shorts 取正在播放的那条（`ytd-reel-video-renderer[is-active] video`，没有时 `#shorts-player video`），其余 `#movie_player video`。

X（`detect/x.ts`、`detect/x-parse.ts`、`page/x-main.ts`）：

- 页面环境脚本从页面打开起只读旁听 X 自己的请求：常驻替换 `window.fetch` 和 `XMLHttpRequest.prototype.open`、从不恢复，只读返回内容的副本，请求本身不改（网页能察觉被替换过）（S2b 用户确认 Q1；XHR 的旁听在 M2.9 恢复，因为播放清单走 XHR，ISS-059）：
  - 数据接口（登录后 `x.com/i/api/graphql/…`，未登录 `api.x.com/graphql/…`；内容超过 5 MB 不看）：`extractTweets` 递归找帖子对象（含引用帖），整理出帖子编号、作者、正文、视频（媒体编号、时长、封面、是否可用、主播放清单地址）、YouTube 链接。只收视频，动图没有声音、不算。最多留 400 条，超出丢最早的。
  - 播放清单（`video.twimg.com` 上带媒体编号的 `.m3u8`）：是主清单的，记下字幕轨道（语言、人工 / 自动、地址）。`NAME` 含 `(auto-generated)` 或 `CHARACTERISTICS` 含 `twitter.auto-generated` 的是 X 自动字幕，其余按作者上传的人工字幕（ISS-082）。
- 面板来问时（`readMasters: true`）：当前帖子的视频还没旁听到主清单（点面板时视频还没加载，或插件晚于播放器挂上）→ 按帖子数据里的主清单地址自己读一次（只读，不带登录信息，只访问 `video.twimg.com`；同一视频 10 秒内不重读），最多等 3 秒（`MASTER_WAIT_MS`），读不回来照旧回答（ISS-183）。浮窗找视频时不读、不等。
- 内容脚本另从浏览器的资源加载记录里取正在播放的视频的分段请求编号（最近 50 个，M0 方法；为此把资源记录上限调成 5000）。
- 一个视频元素的媒体编号（`mediaIdOf`）依次取：封面是动图 → 不算视频；封面地址对上 X 数据里的视频；封面地址里的编号；视频地址里的编号；视频在播放、且页面上只有它一个在播放 → 最近的分段请求编号（不止一个在播放时不知道属于哪个，不用，ISS-088 Q3）；以上都取不到（没在播放、或不止一个在播放）→ 沿用浮窗之前对这个元素认出的编号。
- 不是帖子页（信息流）：屏幕上看得见的、带视频的帖子，从上到下最多 3 条（`FEED_MAX`，同一帖子只列一次）；一条都没有 → `none`。信息流里不开始翻译（PLAN-006-v2-ISS-088-089-v2）。
- 帖子页：只在主帖（页面上第一个帖子编号等于网址、或链接到它的帖子）里选视频；父帖、回复（主帖元素以外的帖子）里的视频即使在播放也不选；X 把主帖引用的帖子画在主帖元素里，它的视频算主帖的（单元测试 `detect.test.ts` 如此要求）（ISS-089；Q1：主帖没有视频就不选别的）。找不到主帖 → `loading`。
  - 主帖没有视频：有 YouTube 链接（先看 X 数据，没有再看帖子里的链接）→ `youtube_link`（由编号重新拼成链接）；否则 `none`。
  - 有：目标是主帖里正在播放的，否则第一个；候选是目标所在帖子里的全部视频（去掉动图、重复）。目标的编号拿不到 → `loading`。
  - 候选信息：帖子编号、作者、正文（作标题，最多 120 字）优先取 X 数据，没有时从页面取（未登录时作者取个人主页链接，正文取页面标题里引号内的文字）；时长优先取 X 数据；X 数据标为不可用 → `restricted`；字幕清单已加载 → `captionsKnown: true` 和轨道，没加载 → false。

**取字幕**（`vco.captions` → `captions(msg)`；最多等 90 秒，含等广告最多 60 秒）：

- 编号格式不对（YouTube 11 位、X 1–25 位数字）→ `bad_request`。
- **选哪一份**（`pickTrack`，PLAN-004-v1-F07.2 Q2 选 1）：只在人工字幕里选，平台自动字幕不选。指定了源语言 → 只用这种语言的（完全一致优先，其次同语种），没有就不选。自动 → 视频原声语言（平台自动字幕的语言）的 → 播放器默认字幕（YouTube）→ 第一份不是目标语言的 → 第一份。
- X 没有作者字幕时用 X 平台自动字幕（`pickAutoTrack`：指定了语言只用这种的，自动时用第一份；ISS-085，2026-10-17 用户决定）。YouTube 的自动字幕不用。
- 面板判断走不走字幕路径用 `humanFor(源语言, 有字幕的语言)`：指定了语言时要有这种语言（同语种也算）（3.2 `currentSource`）。
- YouTube（`page/youtube-main.ts`）：直接下载字幕地址会被 YouTube 拦截（M0），所以旁听播放器自己加载的字幕。**只在取字幕期间**改写 `fetch`、`XMLHttpRequest.open`（不收自动字幕、自动翻译），取完立即恢复原版；只换回插件装的那一层，网页之后自己又包了一层的不去拆（插件那层改为直接放行）（S2b D5、N3）。
  1. 用旁听到的这份；没有 → 按播放器的方式读一次：轨道地址来自播放器信息，校验参数取自播放器最近发出的字幕请求，`fmt=json3`；只访问 `www.youtube.com/api/timedtext`，编号要对上。
  2. 还没有 → 让播放器打开这种语言的字幕，产生它自己的请求：广告中先等广告结束（每 0.5 秒看一次，最多 60 秒，还在 → `ad_playing`）；你已开着这种语言时先关再开（平时不旁听，播放器不会再请求）；最多等 15 秒，但这个视频以前记下过校验参数时一次也不等（3.9）；之后恢复原来的字幕开关。
  3. 解析：json3，不行再按 srv3 / XML（`parseJson3`、`parseSrv3`）。
  - 读字幕带网页自己的登录信息（`credentials: 'include'`，和播放器自己的请求一样）。
  - 失败原因：`no_player`、`no_manual_track`、`ad_playing`、`not_loaded`、`unparsable`；页面脚本整段出错为 `error`。
- X（`page/x-main.ts`）：按主清单里的字幕地址读字幕清单和各分段（只访问 `video.twimg.com`，不带登录信息；最多 2000 段，每次 6 段并行），按 WebVTT 解析，按时间排序并去掉分段之间重复的同一句（`mergeCues`）。失败原因：`no_manual_track`、`empty`、`fetch_failed`。
- **内容脚本重新校验**（`sanitizeCaptions`）：语言要是合法的语言代码（规则与后端 `domain/catalog.py` 相同，大小写规范化）→ 否则 `bad_language`；每行开始、结束是整数，开始 ≥ 0，结束 > 开始，文字不空；最多 10000 行，每行最多 1000 字；一行都没有 → `empty`；没回答 → `no_response`；页面回的其他原因截到 40 字原样转出，没给原因为 `failed`。字幕种类只认 `auto`（X 平台自动字幕），其余按作者上传的。解析时已去掉标签、还原常见字符实体、合并空白。后端还会再检查一次（api.md 3.9）。

**对外的方法与常数**：

| 名字 | 文件 | 说明 |
| --- | --- | --- |
| `youtubeIdFromLocation(loc)`、`activeYoutubeVideo(doc, shorts)`、`youtubePlayable(status)`、`youtubeDetect(loc, snap, video)` | `detect/youtube.ts` | 上 |
| `xDetect(doc, loc, snap, geo, playingMediaId, known?)` | `detect/x.ts` | X 识别（上） |
| `xVideoFor(doc, snap, mediaIds, playingMediaId, geo, prefer?, known?)` | `detect/x.ts` | 浮窗找视频：页面上哪个视频是这些媒体编号之一，认编号的规则和识别时相同，只是数“有几个在播放”时没去掉动图（3.9）；正在播放的优先，其次看得见的，再其次是优先的那个。时间线里播放器会被复用，每次都重新判断 |
| `browserGeometry(win)` | `detect/x.ts` | 元素在不在窗口里（`Geometry`）；`KnownVideos`：浮窗已认出的视频元素 → 编号 |
| `extractTweets(root)`、`subtitleLanguages(text)` | `detect/x-parse.ts` | 上；主清单里的字幕语言和人工 / 自动（不是主清单时为空）。`MEDIA_IN_URL`（地址里的媒体编号）、`MASTER_WAIT_MS` 3 秒、`MASTER_RETRY_MS` 10 秒；`RawTweet` |
| `pickTrack`、`pickAutoTrack`、`humanFor`、`sanitizeCaptions` | `detect/captions.ts` | 上（`CaptionResult`、`CaptionError`，每行 `RawCue`） |
| `parseJson3(text)`、`parseSrv3(text)`、`parseVtt(text)`、`mergeCues(cues)` | `detect/captions.ts` | 字幕解析与合并，每行最多 1000 字；`parseJson3`、`parseSrv3`、`mergeCues` 最多 `MAX_CUES`（10000）行，`parseVtt` 不设上限（X 最后经 `mergeCues`） |
| `xTrackKind(line)`、`subtitleTracks(master, masterUrl)`、`segmentUris(playlist, playlistUrl, max?)`、`isXMediaUrl(u)` | `detect/captions.ts` | X 播放清单：一行字幕轨道是人工还是自动；字幕轨道（语言、名称、种类、地址）；分段地址（最多 2000）；只允许 `https://video.twimg.com` |
| `sanitizeYt(raw)`、`sanitizeX(raw)` | `detect/types.ts` | 页面回传重新校验：YouTube 字幕轨道最多 300 条；X 帖子最多 500 条、每帖视频最多 8 个、YouTube 链接最多 4 个，每个视频字幕轨道最多 50 条，只认带人工 / 自动的格式（旧格式当作清单还没加载） |
| `isLangTag(s)`、`isUndetermined(s)`、`normalizeTag(tag)` | `detect/types.ts` | 语言代码是否合法；是不是 `und` / `mul` 系（合法代码、第一段不分大小写是 `und` 或 `mul`，规则同后端 `is_undetermined`，按共用对照表 `packages/contracts/src/language-tags.json` 核对；面板经 `askedSource` 用它，3.2）；大小写规范化（语言小写、文字首字母大写、地区大写） |
| `str(v, max?)`、`num(v)`、`safeThumb(v)` | `detect/types.ts` | 取文字（合并空白，截到上限，默认 300 字）；取非负整数；封面只接受 `i.ytimg.com`、`pbs.twimg.com` 的 https 地址 |
| `youtubeUrl(id)`、`youtubeIdFromUrl(href)`、`YT_ID`、`X_ID` | `detect/types.ts` | 由编号拼规范链接；从任意 YouTube 链接（watch、youtu.be、shorts、live、embed）取编号；编号格式 |
| `REQ_EVENT`、`RES_EVENT` | `detect/channel.ts` | 通道的两个事件名（打包时写入） |
| `matches(re, s)`、`emit(type, data)`、`onRequest(fn)`、`respondTo(id, data)` | `page/channel.ts` | 页面一端：用存好的原版做正则检查；在 `document` 上发事件（JSON 文字）；收请求（格式不对的不交出）；带请求编号回传 |
| 类型 `Platform`、`CaptionTrack`、`Candidate`、`FeedPost`、`Detect`、`YtSnapshot`、`XMedia`、`XTweet`、`XSnapshot` | `detect/types.ts` | 上 |

**必须一直成立的规则**：

- 只在插件后台来问时识别；不在页面上放发起翻译的按钮或入口（DEC-002；字幕浮窗只在开始后出现，3.7）。
- 页面环境回传的内容一律重新校验；封面只接受 `i.ytimg.com`、`pbs.twimg.com` 的 https 地址；YouTube 链接只由编号重新拼。
- YouTube 平时不改网页的任何功能、不在网页上留全局标记，只在取字幕期间（以及录音来源 A 开着时，3.4）改写，用完恢复。X 从页面打开起常驻只读旁听，不改请求本身。
- 认不准时回 `loading`，不猜（开始时据此回 `notready`，3.2）。

**规则出处**：F07.1、F07.2；M0；DEC-002；C5（P3）；S2b（D5、N3、Q1）；ISS-054、ISS-059、ISS-082、ISS-085、ISS-088、ISS-089、ISS-183；PLAN-006-v2-ISS-088-089-v2；PLAN-004-v1-F07.2。

### 3.4 录音会话与声音来源

- **代码位置**：内容脚本 `content.ts`（录音几段）、`capture/capture.ts`（录视频本身的声音、时间点、上传队列）、`capture/model.ts`（上传队列、分包、重采样、心跳）、`capture/session.ts`（选声音来源）、`capture/ahead.ts`（来源 A 解码）、`capture/media.ts`（来源 A 拆声音帧）、`capture/prefetch.ts`（来源 B 预读）、`page/youtube-main.ts`（来源 A 挂接）；插件后台 `sw.ts`（转交上传、采集结束、在录登记）。切段见 3.6，字幕缓冲见 3.5。
- **谁在用**：插件后台开始录音路径的任务（3.2）。接口见 [api.md](api.md) 3.9（`audio-segments`、`playback`、`capture-end`）；后端怎么处理声音见 1.3、1.4。

**三种声音来源**（S2b）：

| 来源 | 怎么拿 | 用在 |
| --- | --- | --- |
| a | 从播放器已经下载、交给浏览器的视频数据里拆出声音（只有 YouTube） | YouTube 的主要方式 |
| b | 预读：静音、8 倍速快放一段，再回到原处 | X 的主要方式；YouTube 开头、拖动后补来源 A 拿不到的部分 |
| c | 边看边录：录你正在看的那一段的声音 | 兜底：前两种拿不到、字幕缓冲关着、浏览器不支持预读 |

- 帧号：a、b 的帧号就是视频时间（视频毫秒 × 16）；c 按录音时钟算，靠时间点换算回视频时间。三种共用一个段号计数（`alloc()`），一段只有一种来源（后端要求）。提前拿到声音时关掉边看边录，不重复上传同一段视频时间。

**开始前试录**（`vco.capture.prepare` → `AudioCapture.prepare(video)`）：

- 先找视频（和浮窗同一个 `find`，3.3），找不到 → `no_video`。
- 浏览器没有 `captureStream` 或 `MediaStreamTrackProcessor` → `unsupported`；`captureStream()` 抛错（受版权保护的加密视频）→ `no_audio`。
- 正在播放的：最多等 4 秒要出现声音轨道，没有 → `no_audio`；暂停中的先放行（播放后才有轨道）。
- 只取这个视频的声音：不录页面其他声音、不弹授权，视频静音也能录。
- 试录成功先留着；命中已有字幕或建任务出错时，插件后台让它丢掉（`vco.capture.discard`）。

**开始**（`vco.capture.begin`：任务编号、任务的 `audio` 设置、字幕缓冲开关、界面语言）：

- 只接受刚试录的同一个视频；这个标签页正在录别的 → 先停掉它（`navigate`，通知后端）。
- `begin(jobId, rules)`：连上切段（3.6）、接上声音轨道、开定时器（每 0.1 秒检查一次、每 30 秒心跳）。出错 → `{ ok: false }`。
- 开录音会话（`CaptureSession`）选声音来源、管字幕缓冲（下，3.5）。浮窗还没定语言时按带来的界面语言显示。

**边看边录**（`AudioCapture`，来源 c）：

- 用 `MediaStreamTrackProcessor` 读带时间戳的声音（不对网页开放任何插件文件，S2b D5），混成单声道、转成 16 kHz（降采样前先低通），约 1 秒一块交给切段。
- **什么时候收集**（`collecting`）：没停、没暂停上传、没在换声音来源、视频在播放、没在拖动、没卡顿（`readyState ≥ 3`）、倍速在 0.25–4 之间、不是广告、接上了声音、边看边录开着、网址里还是这个视频（C5，ISS-174）。不收集时手上的声音先切下。
- **帧号**：每段连续收集的开头按读到声音的时刻起算，之后按实际样本数累加（浏览器给的时间戳与样本数不一致，本机实测只走了样本时长的 87%，2026-10-12）。前后两块的时间戳缺了 0.1 秒以上（或往回走）才算真正中断，重新起算。
- **时间点**：收集中每 0.1 秒、以及播放 / 暂停 / 卡顿恢复等事件时，记“此刻的帧号 → 视频位置、倍速”。此刻的帧号按“读到声音的时刻 − 声音的帧号时间”的最小值推算，再往前挪 192 毫秒 ÷ 倍速（`LIVE_SHIFT_MS`：后端固定扣的 80 毫秒加本机实测的 112 毫秒，`tests/real/b_align/live.mjs`）。每段最多留 600 个，只留当前和之前 4 个段号的。每块声音带上它 [起点 − 4 秒, 终点 + 1 秒] 以内的最近 60 个。后端据此把识别结果换算回视频时间（1.4）。
- **换段**：拖动、倍速变化、YouTube 广告开始或结束、视频换了声音来源、断网积压超限、上传不合格、插件隐藏页面意外关闭、暂停上传后恢复、边看边录重新打开。一句字幕不跨段，旧段迟到的结果不显示到新位置。
- **视频换了声音来源**（YouTube 片头广告播完换正片、播放器重新加载）：原来的录音流多出一条新轨道，旧轨道仍显示在用却已无声（2026-10-11 真实网站冒烟发现）。视频开始加载新来源后，等能播放（`readyState ≥ 2`）再对视频重新取一次录音流接上，并换段。声音轨道被结束（不是插件停的）→ 重新接上。
- **播完**（`ended`）→ 停止录音（`ended`）；预读快放到片尾的“播完”不算。

**上传**（上传队列 `Outbox`，按顺序一段一项）：

- 切段交回的一段放进队列（暂停上传中、网址已换成别的视频时不放）。积压只按边看边录的声音算：超过 30 秒（`BUFFER_LIMIT_MS`）→ 整个丢弃，丢掉的时长记进下一段的 `gap_ms`，浮窗显示缺口 8 秒，换段。来源 a、b 一下子就有几十秒，不算积压。
- 每段经插件后台上传（`vco.audio.segment` → `onAudio`）：
  - 这个标签页登记在录的不是这个任务 → `not_capturing`；没登录 → `auth`。
  - `POST /jobs/{id}/audio-segments` 成功 → 回 `format`（之后的段用什么格式：识别服务不收 Opus 时改 wav，ISS-181 S3 D7），交给切段。
  - `audio.not_accepting`、`audio.chunk_conflict`、`not_found`、`request.invalid` → 不重试，带回 `details.status`；除了任务在“需要配置”和 `request.invalid`，都撤掉这个标签页的在录登记。登录失效 → `auth`。`audio.rate_limited` → 重试，带回 `retry_after_s`。其余所有错误（断网、服务暂时不可用，也包括后端标为不可重试的，如 `request.too_large`）→ 重试（3.9）。
- 内容脚本按回答处理（`afterSendFailure`）：

  | 回答 | 做什么 |
  | --- | --- |
  | 要重试 | 浮窗显示“正在恢复”；`audio.rate_limited` 等后端给的秒数（没给或不是正数等 5 秒，不短于 1 秒，不设上限；ISS-200、PLAN-029-v1），其余等 1 秒；再发同一段 |
  | `request.invalid`（连续不到 5 次） | 只丢这一段、换段继续（独立审查 B5） |
  | 任务在“需要配置” | 丢掉队列（记缺口），暂停上传 |
  | 登录失效、这个标签页已不在录 | 丢掉队列，停止录音，不再通知后端 |
  | 其他（含连续 5 次 `request.invalid`） | 丢掉队列，停止录音并通知后端采集结束（`error`）。但 `audio.chunk_conflict`、`audio.not_accepting` 时插件后台已先撤掉在录登记，这个通知送不到后端，后端要等 5 分钟按 `lost` 结束采集（3.9） |

- 成功：不合格次数清零，去掉这一段（缺口已随它报出）。

**任务状态变化**（浮窗收到推送后转来，3.7；`jobStatusAction`）：“需要配置”→ 暂停上传（这期间不收集）；进行中（`created`、`probing`、`awaiting_capture`、`running`）→ 恢复并换段；其余（停止、完成、失败）→ 停止录音，不通知后端。

**播放位置**：

- 每 30 秒心跳一次（暂停时也让后端知道插件还在；后端 5 分钟收不到消息才算插件已不在，1.3）；录音会话在播放中每 2 秒报一次（下）；预读中不报（是快进中的位置）。
- 内容脚本 → 插件后台 `vco.audio.beat`（位置、倍速、读位置那一刻的时间、预读失败原因、是否在等字幕）。YouTube 网址里已不是在录的视频时不报（C4，R-P2-20）。
- 插件后台 → `POST /jobs/{id}/playback`：位置取非负整数，倍速限在 0.25–4；新旧标记用读位置那一刻的时间，不是正数或比现在还晚时用收到的时间（`beatEpoch`，C4，R-P2-21）；预读失败原因只接受 `timeout`、`page_interrupted`、`seek_back`、`no_track`、`error`（ISS-053）。失败不管。
- 同时每秒最多一次把播放位置和是否在等字幕告诉切段（3.6）。

**停止**（`stop(reason, notify)`）：停定时器和监听，切下手上的声音。要通知时：切段把手上的全部切下交回（最多 3 秒），上传队列尽量送完（停止后照旧每 1 秒重试，最多到 3 秒），再发 `vco.audio.end`。插件后台收到后撤掉在录登记；原因是 `navigate` 时记下这个标签页离开了 X 帖子页（信息流说明，3.2）；`POST /jobs/{id}/capture-end`（原因只接受 `user`、`ended`、`navigate`、`closed`、`logout`、`error`，其余按 `error`；重复通知无副作用）。

| 情况 | 谁发现、怎么做 | 通知后端采集结束 |
| --- | --- | --- |
| 面板停止任务、停止并切换 | 插件后台先停任务，再让内容脚本停（`vco.capture.stop`） | 不另通知（任务已停） |
| 退出登录 | 插件后台：停录音，通知 `logout` | 是 |
| 登录失效 | 插件后台：只停录音 | 否（后端 5 分钟收不到消息自行结束） |
| 离开这个视频（视频元素已不在页面上；YouTube 网址换了视频） | 内容脚本每秒检查 | 是，`navigate` |
| 关页、离开页面（`pagehide`） | 内容脚本先同步发采集结束，再停（独立审查 B2） | 是，`closed` |
| 关标签页 | 插件后台兜底：撤登记，等 0.3 秒，再等隐藏页面交来的尾巴上传完（最多 1.2 秒）后通知 | 是，`closed` |
| 刷新、同一标签页打开别的网址 | 页面卸载时内容脚本多半已先发 `closed`（上一行）；插件后台兜底：页面开始加载 1.5 秒后问 `vco.capture.alive`，登记还在、录音不在了才通知（页内换地址时页面自己处理） | 是，多半记为 `closed`，兜底时为 `navigate` |
| 播完 | 内容脚本 | 是，`ended` |
| 这个标签页开始录新任务 | 插件后台通知旧任务（独立审查 B8） | 是，`navigate` |

- **在录登记**（插件后台 `captures`，storage.session，浏览器关闭后清空）：标签页 → 在录的任务。只接受这个标签页为这个任务上传。撤登记时只在登记的仍是这个任务时才撤，旧任务的迟到回应不会清掉新任务的（第二次审查发现 5）。

**录音会话：选来源**（`CaptureSession`，每 0.25 秒检查一次）：

- 开始：字幕缓冲开、浏览器支持预读（`captureStream`、`MediaStreamTrackProcessor`、`preservesPitch`）→ 准备预读器。YouTube → 让页面环境脚本挂接来源 A（下）。两样都没有 → 只边看边录；否则先按“提前”模式（开头是广告时不显示“边看边出”），之后每次检查按实际补位。
- 每次检查（预读中、广告中、拖动中不做来源判断）：
  1. **平台限制信号**（N6，`content.ts` 的 `platformSignal`，只读页面）：播放器报错、YouTube 播放错误层、人机验证或登录页、X 播放器里“请确认不是机器人”“出错了”等文字 → 停掉来源 A 和预读、恢复原状、改边看边录并提示一次，本次任务不再试（用户 2026-10-12 选“在 S2b 内补上”）。
  2. 播放中、或插件自己暂停等字幕时，每 2 秒报一次播放位置；自动暂停时带“正在等字幕”（ISS-063）：切段据此提早切出当前位置附近的声音（3.6）；后端只记进任务供排查（api.md 3.9）。
  3. **来源 A 能不能用**：收到 50 帧却一帧都没解出声音，或播放满 10 秒还一帧没拿到 → 不可用，停掉；之后能预读时像 X 一样一直预读，不能时边看边录（ISS-106，用户 2026-10-19 选）。暂时没有新数据（播放器已缓冲够、播到以前下载过的部分）不算失效。当前位置往后至少 1.5 秒有来源 A 的声音，才算来源 A 覆盖了当前位置。
  4. **能不能预读**（`sourcePlan`）：预读器在且没停用、任务在进行、页面在前台、视频有确定长度（不是直播）、不在你操作后的 30 秒内；YouTube 另外要求是开头或拖动后的那一次（用户 2026-10-12 选“只在开头和你拖动后快进一次”），或来源 A 已不可用。当前位置既没有来源 A、也没有预读过的声音，此刻又不能预读 → 打开边看边录；否则关掉。
  5. **预读哪一段**（`prefetchRange`；在播放中或插件自己为等字幕暂停时才读，你自己暂停着不读，用户 2026-10-12 选）：
     - YouTube（来源 A 在）：当前位置没有来源 A、也没预读过、拖动后已等 2 秒（让播放器从新位置下载）→ 从当前位置读到：开头那次读到来源 A 开始有声音的地方，不知道时读到播放器已缓冲的末尾，两样都不知道时读 30 秒，最长 60 秒（ISS-058，用户 2026-10-13 选“开头预读补到底”）；拖动后读到已缓冲的末尾，最长 30 秒。
     - X（或来源 A 不在）：当前位置没预读过（开头、拖到没读过的地方）→ 读 30 秒（60 秒以内的短视频一次读完，Q2）；之后播到离已预读的末尾不足 10 秒时读下一个 30 秒。
     - YouTube 接着预读（`gapFillRange`，ISS-106）：当前位置在预读过的范围里、预读末尾离当前位置不足 10 秒、预读末尾处没有来源 A 的声音 → 从预读末尾读到来源 A 下一次有声音的地方，最长 30 秒。正常播放中播到来源 A 拿不到、又没预读过的地方，仍改边看边录、不快进（用户 2026-10-12 选）。
     - 片尾最后 1 秒不读；不超过视频长度；不足 1 秒不读。
  6. **预读结束后**（`afterPrefetch`）：成功 → 记为已预读。连续失败 2 次 → 本次任务不再预读，没有来源 A 时改边看边录；不论来源 A 还在不在都提示“已改为边看边出”8 秒（3.9）。**跳转等不到、拿不到录音流两种失败不计次**（3.9）。YouTube 那一次失败（不是你拖动或操作引起的）→ 提示一次（每个任务一次），下次拖动后仍可再试。你在预读中拖动了 → 留在你拖到的位置，按普通拖动处理，原来在播放就继续播放。你在预读中点击或按键 → 以你为准，不替你继续，30 秒内不再预读、不自动暂停。其余 → 停在原处，原来在播放（或在等字幕）就等字幕准备好再继续（3.5）。回到原处后报一次位置，失败时带原因；你在预读中拖动（`moved`）时也会报成 `error`（3.9）。
- 给浮窗的状态（`SessionState`）：用提前拿到的声音还是边看边出（`mode`）、是否在准备字幕（预读中或自动暂停）、提示（字幕准备较慢先继续 `slow`、改边看边出 `fallback`，各显示 8 秒）。
- 停止：撤预读器；停来源 A（手上的声音交出，页面脚本恢复原版）；插件自动暂停中的视频替你继续播放。

**来源 A**（YouTube；`page/youtube-main.ts` 挂接、`capture/media.ts` 拆帧、`capture/ahead.ts` 解码）：

- 只在点“开始翻译”之后挂接：内容脚本用一次性随机名称（UUID）的页面事件作通道，请页面脚本开始（名称格式不对不接受；浏览器没有 MediaSource 回不支持）。页面脚本改写 `MediaSource.addSourceBuffer`、`SourceBuffer.appendBuffer`：只复制播放器本来就交给浏览器的数据，不改动、不多发请求（N1）；拆出压缩的声音帧（WebM/Opus、分段 MP4/AAC；点开始后才挂上时看不到初始化段，按数据特征判断是不是声音），画面数据不处理、不转交；带上此刻是否在放广告。停止时恢复原版（只换回插件装的那一层）。
- 内容脚本收到后（`AheadTap`）：
  - 只接受 Opus 和 AAC-LC，采样率 8000–96000、声道 1–8，每帧时长 0–1 秒。
  - 防网页伪造（ISS-054）：只接受离当前播放位置往前 10 秒、往后 180 秒以内的帧，每分钟最多 240 秒声音，超出的不收。不按 `video.buffered` 核对：它是声音、画面缓冲的交集，真实声音常比画面多缓冲几秒，会被误拒（第二次独立审查重要 1）。
  - 广告中（页面脚本标了、或此刻在放广告）的数据不处理，之后的正片按跳跃重新开始（N5）。
  - 前后两帧时间差超过 0.25 秒算跳跃（拖动后播放器从新位置下载）：换新的解码器、新的段。
  - 用浏览器自带解码（WebCodecs `AudioDecoder`），AAC 按固有的开头延迟（1024 个样本）提前；转 16 kHz 单声道，按视频时间分包，连续的接着同一段号、不连续换新段；以来源 a 交给切段。同一份字幕已识别过的时间由后端去重（S2b P1）。
  - 记下已拿到的视频时间段（相隔 120 毫秒以内算连续），用来判断“当前位置往后有没有声音”。

**来源 B：预读**（`Prefetcher.run(from, to)`，S1 决定 D2、D6）：

- 不能读：已在读、在放广告、页面在后台、视频长度不确定。
- 动作：暂停 → 盖住播放器（定格此刻的画面，PLAN-004-v3-S2b-cover）→ 静音、关“保持音调”、8 倍速 → 跳到开头前 1 秒（等跳转最多 8 秒，等不到 → `timeout`）→ 播放到终点后 1 秒（不越过片尾前 1 秒，ISS-182）→ 暂停 → 回到原处（跳不回再试一次，仍差 0.5 秒以上 → 失败 `seek_back`）→ 恢复原来的倍速、保持音调、静音、音量 → 撤下盖板。结束时停在原处、暂停着，继不继续播放由录音会话决定。
- 声音：用边看边录那条录音流的副本（重新取会结束边看边录正在用的轨道），开始播放后才开始读。按浏览器给的采样率读（S1：16 kHz 在 8 倍以上明显变差），按 1 / 倍速还原成原速后转 16 kHz。
- 每块声音的视频位置（`placeBlocks`）：块与块按样本数首尾相接，基准取各块“读到时的播放位置 − 延迟 × 倍速 − 之前累计的时长 − 本块时长”的中位数，避免个别块到得晚。延迟（`latencyFor`）= −87 毫秒（本机校准，`tests/real/b_align`）+ 15 毫秒（打开过声音处理对象后时序会变）−（当前声音输出延迟 − 校准时的 32 毫秒）；读不到输出延迟时只用 −87（ISS-062：蓝牙耳机等输出延迟大的设备）。输出延迟由任务期间一直开着的静音声音处理对象读（`OutputLatencyProbe`，不出声、网页看不到；不再预读时关掉）。
- 上传到终点后 0.2 秒为止（末尾多取的 1 秒质量较弱），后面由下一次预读接上；视频最后一段全部上传。和上一次预读重叠 10 秒以内的，裁掉重叠部分、接着同一段号；更早的（拖回去了）另起一段，重叠由后端去重（`Joiner`）。以来源 b 交给切段。
- 中止：
  - 你在预读中点击、按键（以及紧随其后 1 秒内的暂停、拖动、改倍速）→ 立即中止、恢复原状、不上传，不算失败（`aborted`）；是拖动 → 留在你拖到的位置（`moved`，用户 2026-10-12 选）。点击后等 0.4 秒看是不是在拖进度条。
  - 网页自己暂停、跳走、改回倍速 → 中止，算一次失败（`page_interrupted`）。
  - 超过预计时间的 3 倍（另加 2 秒）→ `timeout`；放广告 → `error`；拿不到录音流 → `no_track`。
  - 预读中换了视频（同一个视频元素换片）→ 不跳回、不替新视频播放、立即撤下盖板，不算失败。
- 预读期间：视频的“播完”不算真的播完；不报播放位置。

**对外的方法与常数**：

| 名字 | 文件 | 说明 |
| --- | --- | --- |
| `AudioCapture.prepare(video, deps)`；`begin(jobId, rules)`、`stop(reason, notify?)`、`setJobStatus(status)`、`setLive(on)`、`beatNow(failure?, waiting?)`、`pushAhead(source, epoch, start, pcm)`、`alloc()`、`cloneTrack()` | `capture/capture.ts` | 上。`deps`（`CaptureDeps`）：上传一段、通知采集结束、报位置、状态变化、是不是广告、网址是否已换视频、连切段；状态 `LiveState`（段号、是否在收集、网络、是否用提前的声音）；上传回答 `SendResult`；停止原因 `EndReason`；试录失败 `PrepareFail` |
| `afterSendFailure(r, invalidRun)`、`retryWaitMs(r)`、`jobStatusAction(status)`、`collecting(s)` | `capture/capture.ts` | 上 |
| `readChannels(d)`、`trackProcessorAvailable()` | `capture/capture.ts` | 读一块声音的各声道（不支持转格式时按原格式读）；浏览器有没有 `MediaStreamTrackProcessor` |
| `Outbox` | `capture/model.ts` | 上传队列（上） |
| `Chunker(inRate, emit, outRate?, speed?)`、`Resampler(inRate, outRate)`、`mixDown(channels)` | `capture/model.ts` | 按时间戳分包：转 16 kHz，约 1 秒一包，帧号 = 时间戳 × 16000（预读时再 × 倍速），前后两块相差超过 0.02 秒算不连续；流式重采样（降采样先低通，再线性插值）；混成单声道 |
| `beatReport(b, pageKey, captureKey)`、`leftVideo(pageKey, captureKey)`、`beatEpoch(at, now)` | `capture/model.ts` | 上（`BeatReport`） |
| `toBase64(bytes)`、`sha256Hex(bytes)` | `capture/model.ts` | 切段时编码声音、算校验值（3.6） |
| `SAMPLE_RATE` 16000、`BUFFER_LIMIT_MS` 30 秒、`ANCHOR_MS` 0.1 秒、`BEAT_MS` 30 秒 | `capture/model.ts` | 类型：`Anchor`（帧号、视频位置、倍速）、`Source`（`a` / `b` / `c`）、`ChunkBody`（一段 + `gap_ms`）、`Queued` |
| `CaptureSession(capture, deps)`：`start()`、`stop()`、`prepared(from, until)`、`setJobActive(on)`、`mode`、`gate` | `capture/session.ts` | 上。`deps`（`SessionDeps`）：平台、字幕缓冲开关、问页面脚本、是不是广告、平台限制信号、盖板、状态 |
| `sourcePlan`、`prefetchRange`、`gapFillRange`、`afterPrefetch`、`ytFillEnd`、`positionReport`、`aSourceFailed` | `capture/session.ts` | 上（`AfterPrefetch`、`Mode`、`Note`）。`WINDOW_MS` 30 秒、`YT_FILL_MAX_MS` 60 秒、`TRIGGER_MS` 10 秒、`SHORT_MS` 60 秒、`POSITION_MS` 2 秒 |
| `AheadTap(ask, sink, isAd, video?)`：`start()`、`stop()`、`nextStart(posMs)`、`aheadMs(posMs)`；`AheadTap.available()` | `capture/ahead.ts` | 上（`AheadSink`：段号、交声音）。`Ranges`：合并后的时间段（`add`、`until`） |
| `AudioExtractor(mime)`、`sniff(u8)`、`opusDuration(d)`、`primingSeconds(cfg)` | `capture/media.ts` | 拆声音帧（`AudioFrame`、`CodecConfig`）；判断 WebM / MP4；Opus 包时长（RFC 6716）；AAC 开头延迟 |
| `Prefetcher(video, sink, isAd, speed?, cover?)`：`run(from, to)`、`abort()`、`dispose()`；`Prefetcher.available(v)` | `capture/prefetch.ts` | 上（`PrefetchResult`：`ok` / `aborted` / `moved` / `timeout` / `error`） |
| `placeBlocks`、`latencyFor`、`prefetchEndMs(durationMs, toMs)`、`Joiner`、`OutputLatencyProbe` | `capture/prefetch.ts` | 上（`Block`）。`SPEED` 8、`EXTRA_MS` 1 秒、`END_GUARD_MS` 1 秒、`LATENCY_MS` −87、`READ_SHIFT_MS` 15、`OUTPUT_LATENCY_REF_MS` 32 |

**必须一直成立的规则**：

- 只录这个视频本身的声音；不对网页开放任何插件文件；来源 A 只复制播放器本来就有的数据，不改、不多发请求。
- 网址里已不是开始录的视频时，不再收集、不再放进上传队列、不再报位置（C5，ISS-174；C4，R-P2-20）。
- 一段只有一种来源；一句字幕不跨段。
- 断网最多积压 30 秒边看边录的声音，超过就丢弃并记为缺口。
- 你的操作优先：预读中你一动就停下、恢复原状；你自己暂停着时不预读。

**规则出处**：F07.3；S1（D1、D2、D5、D6）；S2b（N1、N3、N5、N6、P1）；ISS-052、ISS-053、ISS-054、ISS-058、ISS-062、ISS-063、ISS-106、ISS-174、ISS-181 S3（D7）、ISS-182、ISS-200；C4（R-P2-20、R-P2-21）、C5；PLAN-029-v1；PLAN-004-v3-S2b-cover；独立审查 B2、B5、B8。

### 3.5 字幕缓冲

- **代码位置**：`capture/buffering.ts`（规则 `BufferGate`）、`capture/video-control.ts`（插件替你暂停 / 继续）、`overlay/caption-hold.ts`（有字幕的视频开头等第一句译文）。
- **谁在用**：录音会话（3.4，用提前拿到的声音时）；浮窗控制（3.7，有字幕的视频开始时）。开关是账户偏好 `subtitle_buffering`（默认开，读不到时按开）。

**规则**（`BufferGate.step`，每 0.25 秒调用一次，纯规则、不碰页面；S2b 3.4，用户提议，G1、G2）：

| 情况 | 做什么 |
| --- | --- |
| 刚开始、刚拖到别处 | 当前位置往后 6 秒还没准备好 → 自动暂停 |
| 正常播放中 | 追到“已准备到”差 0.5 秒以内 → 自动暂停 |
| 自动暂停中 | 准备到“当前位置 + 6 秒”（剩下不足 6 秒时准备到片尾前 0.3 秒）→ 自动继续 |
| 自动暂停超过 15 秒 | 先继续播放（字幕改为延迟字幕兜底），提示“字幕准备较慢，先继续播放”8 秒，之后 60 秒内不再自动暂停 |
| 你在自动暂停时自己按了播放 | 以你为准，30 秒内不再自动暂停 |
| 你自己按的暂停 | 不会被自动继续 |
| 剩下不足 6 秒 | 不暂停（最后一小截要等视频结束才处理，停了只会白等，S2b T2 发现） |
| 关掉开关、任务结束或需要配置 | 自动暂停中的立即继续。开关的读取时机：录音路径在开始录音时读一次；开头等字幕在读快照时读。所以中途在网站上关掉开关，不会立即生效 |

- “已准备好”的时间段只增不减，相隔 120 毫秒以内算连续。剩余时长按片尾留白之前算：录音路径的预读停在片尾前 1 秒（ISS-182），留白取 1 秒；有字幕的视频不预读，取 0（PLAN-024-v1 修订 2）。
- 以上数字是配置项，真实测试后要调整先告诉用户。
- **插件替你暂停 / 继续**（`VideoControl`）：记下“这是插件自己做的”，之后 0.4 秒内到达的播放、暂停、拖动事件不算你的操作。浏览器不让播放时返回失败。

**录音路径**（`CaptureSession`，3.4）：

- 只在用提前拿到的声音（来源 a / b）、开关开、任务在进行、不是广告时工作；预读中不判断。
- “已准备到哪里”来自后端推送 `progress.updated` 的 `prepared_from_ms`、`prepared_until_ms`（[events.md](events.md)；整段已准备好，静音也算），由浮窗转给录音会话。
- 你自己按播放（不是插件做的）→ 按“你在自动暂停时按了播放”处理；你拖动 → 重新要求先准备 6 秒（并允许 YouTube 再预读一次，3.4）。
- 预读完停在原处、原来在播放 → 按自动暂停处理（准备好再继续）；你在预读中操作了 → 不替你继续，30 秒内不再自动暂停。

**有字幕的视频开头等第一句译文**（`CaptionHold`；ISS-179，PLAN-023-v2，原型 PROTO-001-v26）：

- 什么时候开始：浮窗收到一个新任务的会话（开始、接着生成、刷新页面接着看，Q4），并且不是已保存字幕、任务没结束、开关开、有原文。同一任务重读快照不重新开始。录声音的视频没有原文，由录音路径管。
- “已准备好”的时间段：有译文的行、没翻译成功的句子（后端推送 `cue.failed`、快照的 `failed_ranges`，PLAN-023-v3）盖住的行，再加行与行之间、第一行之前、最后一行之后没人说话的时间（这部分只加一次）。
- 只管开头：开始阶段一直按“往后 6 秒”判断（不进入正常播放中“追上才停”）。当前位置所在这句或下一句已有译文（或已知没翻译成功、后面没有句子）且在播放 → 结束；自动继续、等满 15 秒后继续、你在停住时按播放、浏览器不让继续播放 → 结束。结束后不再停。
- 放开、不判断（开始阶段不结束）：在放广告、浮窗此刻没显示（如全屏挂不上）。
- 放开并结束：关掉开关、任务不在进行、你隐藏了这个视频的字幕、登录失效。
- 换了任务、视频不在了、网址已换成别的视频 → 不再等；停住中的只在仍是原来那个视频时替你继续（不替别的视频播放）。
- 判断用的当前位置 = 视频时间 + 字幕偏移。

**对外的方法与常数**：

| 名字 | 文件 | 说明 |
| --- | --- | --- |
| `BufferGate(endGuardMs?)`：`step(i)`、`addPrepared(from, until)`、`readyUntil(t)`、`seeked()`、`userPlayed(now)`、`userActed(now)`、`holdAfterPrefetch(now)` | `capture/buffering.ts` | 上（输入 `GateInput`；结果 `GateAction`：暂停 / 播放 / 不动）。数字在 `BUFFER`：`aheadMs` 6 秒、`catchMs` 0.5 秒、`maxWaitMs` 15 秒、`slowCooldownMs` 60 秒、`userCooldownMs` 30 秒、`slowNoteMs` 8 秒 |
| `VideoControl(video)`：`play()`、`pause()`、`ours()` | `capture/video-control.ts` | 上。`OURS_MS` 0.4 秒；`TICK_MS` 0.25 秒（录音会话、开头等字幕的检查间隔） |
| `CaptionHold`：`update(source, translated, failed?)`、`step(i)`、`userPlayed(now)`、`end()`；`CaptionHold.nextDone(...)` | `overlay/caption-hold.ts` | 上（输入 `HoldInput`） |

**必须一直成立的规则**：

- 只有插件自己暂停的才会被自动继续；你自己的暂停、播放都以你为准。
- 最多停 15 秒就先继续播放。
- 开关关掉、任务结束时，停住中的视频立即继续。

**规则出处**：S2b 3.4（G1、G2，用户提议）；ISS-063、ISS-179、ISS-182；PLAN-023-v2、v3；PLAN-024-v1 修订 2；原型 PROTO-001-v26。

### 3.6 切段

- **代码位置**：录音脚本一侧 `capture/seglink.ts`；插件隐藏页面 `offscreen.ts`、`segment/session.ts`、`segment/segmenter.ts`、`segment/rules.ts`、`segment/vad.ts`、`segment/encode.ts`、`segment/ogg.ts`；消息格式 `segment/protocol.ts`；插件后台 `sw.ts`（建隐藏页面、开始前检查、关页后的尾巴）。
- **谁在用**：录音（3.4）：三种来源的声音都经这里切段、压缩后上传。语音检测切段原来在后端，ISS-181 S3 整体搬到插件，后端不再切段（PLAN-025-v4-S3 D2、D3）。
- **数字都来自后端**：建任务时随任务发来的 `audio`（[api.md](api.md) 3.4：`vad_on`、`vad_off`、`min_speech_s`、`min_gap_s`、`min_seg_s`、`target_seg_s`、`max_seg_s`、`lead_keep_s`、`idle_flush_s`、`ahead_flush_s`、`ahead_stall_s`、`ahead_stall_window_s`、`ahead_quiet_flush_s`、`format`、`bitrate`，含义同后端设置 `audio_*`，S3-Q2 = A）。插件里写死的只有 Silero 模型本身的性质（16 kHz、每格 512 帧即 32 毫秒、上文 64 帧），以及几个与后端一致的上限：不足 0.1 秒不单独切（原后端也写死）、时间点挑 [−4 秒, +1 秒] 最多 60 个、每段号最多存 2000 个时间点。

**插件隐藏页面**（offscreen document）：

- 所有标签页共用一个，由插件后台建（`ensureOffscreen`；内容脚本建不了），理由“检测说话、压缩声音后再上传”。不占网页的主线程，也不对网页开放插件文件（S3 D5）。
- 语音检测用 onnxruntime-web 的单线程 WebAssembly 版（隐藏页面不是跨源隔离环境，不能用多线程），文件随插件打包在 `ort/`、运行时加载；模型 `vad/silero_vad.onnx`。加载失败下次再试。
- **开始前检查**（插件后台发 `vco.seg.check`，3.2）：模型能加载、能用这个码率做 Opus 编码（`AudioEncoder.isConfigSupported`）→ `ok`；否则插件不建任务、不花钱。
- 每个任务一条连接，名字 `vco-seg:<任务编号>`；只接受本插件内容脚本（来自标签页）的连接，其余立即断开。网页打不开这条连接。

**录音脚本一侧**（`SegLink`）：

- 第一次用时请插件后台确保隐藏页面在（`vco.seg.ensure`），再连上，先发 `rules`（切段设置和起始序号，接着之前用过的）。
- 发出的消息：`pcm`（约 1 秒一块：段号、来源、第一帧的帧号、16 位声音、附近的时间点）、`pos`（播放位置、是否在等字幕；还没连上时也不丢，连上后按顺序送到）、`format`（后端说改用什么格式，3.4）、`end`（录音结束）。
- 收到的消息：`got`（隐藏页面每收到一块声音立即回一声）、`seg`（切好、编好的一段，交给上传队列，3.4）、`ended`（`end` 之后全部交完）。
- **隐藏页面不在了**：收到断开，或最早一块没回声的已过 8 秒（`ACK_TIMEOUT_MS`；隐藏页面被浏览器关掉时连接方收不到断开，只能这样察觉，独立审查 H2；按事件判断，不用定时器，因为后台标签页的定时器会被放慢）→ 手上交出去还没切回来的声音记为缺口（录音换段，3.4），下次用时重建隐藏页面再连。连不上（建隐藏页面或连接出错）→ 这块声音记为缺口（独立审查 M1）。
- `end(timeoutMs)`：让隐藏页面把手上的全部切下、交完，最多等 `timeoutMs`（录音停止时 3 秒），然后断开。

**隐藏页面一侧**（`SegSession`，一个任务一个）：

- 收到的消息按顺序处理（语音检测是异步的），模型加载失败等出错 → 断开连接（录音脚本记缺口、重连）。
- 时间点按段号存（每段号最多 2000 个，只留当前和之前 4 个段号的）。
- 切出一段后：序号按顺序给（起始序号由录音脚本给，关页后剩下的尾巴照样有不重复的序号）；挑出 [起点 − 4 秒, 终点 + 1 秒] 以内的时间点，多于 60 个（后端一段最多收 60 个）时均匀挑 60 个、含头尾（独立审查 L1）；不是静音的按 `format` 编码：`opus` 编成 OGG/Opus（编码出错时这一段改 WAV，后端都收），`wav` 直接 WAV；算 SHA-256；交回 `seg`。编码按顺序做，交出去的顺序和切出来的相同。
- 一段的内容（`SegmentIn`，[api.md](api.md) 3.9）：段号、序号、来源、起止帧、送识别的声音从哪一帧开始、格式（`opus` / `wav` / 静音 `silent`）、声音（base64，静音为空）、SHA-256、时间点、`idle_ms`（下）。断网缺口 `gap_ms` 由上传队列补上（3.4）。
- **连接断开**（关页、录音脚本没了）：手上的全部切下、编好，经插件后台上传（`vco.seg.tail`，尽力而为）。插件后台只接受隐藏页面发来的；每个尾巴最多试 3 次（间隔 0.3 秒，后端明确拒绝的不再试），`gap_ms` 为 0。关标签页时插件后台等它上传完再通知采集结束（3.4）。

**切段规则**（`Segmenter`；规则原样来自原后端 `worker/audio.py`、`domain/audio_rules.py`、`worker/vad.py`；`rules.test.ts` 用原后端算出的 400 组结果逐项核对）：

- 按“段号 + 来源”各一串。同一串里帧号连续的声音接着算（模型状态接着用）；不连续（暂停后继续、拖动后在同一段号里）→ 先把旧的那串整个切下，新的一串重新算。
- **说话概率**（`VadStream`）：每格 512 帧，前面带上一格末尾 64 帧作上文，模型状态在同一串里接着用；不足一格的留到下次。说话概率超过 `vad_on` 开始算说话，说话中低于 `vad_off` 才算停下。
- **在哪里切**（`chooseCut`）：
  - 从 `min_seg_s` 之后，第一个至少 `min_gap_s` 的停顿处切（切在停顿中间）；
  - 到 `max_seg_s` 还没有停顿：在 `target_seg_s`–`max_seg_s` 之间说话概率最低的那一格切；
  - 要把尾巴也切下（flush）时：剩下的全部切下；不足一格的尾巴整段切下（算静音）。
  - 不足 0.1 秒的不单独切（flush 时除外）。
- **静音段**：一段里说话不足 `min_speech_s` → 静音，不送识别（只报时间范围）。不是静音的，去掉段首不说话的部分，留 `lead_keep_s`。
- **什么时候把尾巴也切下**（否则等后面的声音接上，免得把一句话切断）：
  - 任何来源：录音结束或停止、有了更新的段号（旧段号手上的全部切下）、同一段号里不再连续。
  - 提前拿到的声音（a / b）：后面紧接着已切过的部分 → 切到那里为止（重叠的不再要），立即切。已知播放位置时，播放位置离这一串末尾不到 `ahead_flush_s`、或正在等字幕（最近 `ahead_stall_s` 内报过）且这一串从当前位置往后 `ahead_stall_window_s` 以内——这时手上的声音照常按规则切（每段至少 `min_seg_s`），只有这一串 `ahead_quiet_flush_s` 没有新声音（预读暂停、网络慢）才把不满一段的尾巴切下（PLAN-025-v4-S3 修订 4：原来一满足就全部切下，预读开头切成 1 秒一段的碎片，第一句晚、识别次数翻倍）。
  - 其余（边看边录，或还不知道播放位置）：这一串 `idle_flush_s` 没有新声音。
  - 尾巴切到末尾、末尾不在整格上时，之后接着来的声音重新开始算（原后端也是这样）。
- **`idle_ms`**：切下一段后，这个段号手上（各来源）已没有没切的声音时，记“离最后一次收到这个段号的声音过了多少毫秒”；还有声音时为空。后端据此判断段内最后一句是否已说完（1.4）。

**编码**（`segment/encode.ts`、`segment/ogg.ts`；ISS-181 S3 D4）：

- 浏览器自带的 Opus 编码（WebCodecs `AudioEncoder`），16 kHz 单声道，码率按任务的 `bitrate`，每包 20 毫秒。
- WebCodecs 不能直接输出 OGG，自己封装（RFC 7845）：Chrome 给的 OpusHead 里 pre-skip 按 16 kHz 计（104），OGG 标准按 48 kHz 计（312），要换算，否则解码出的声音整体晚约 4 毫秒；页的位置从 0 数起（含 pre-skip），末页 = pre-skip + 真实长度 × 3（小验证 `spikes/iss181-s3`）。
- WAV：16 kHz、单声道、16 位。后端只看文件结构、不解码（`domain/ogg.py`，1.4）。

**对外的方法与常数**：

| 名字 | 文件 | 说明 |
| --- | --- | --- |
| `SegLink(jobId, rules, onSeg, onLost, deps)`：`push`、`position`、`setFormat`、`end`、`close` | `capture/seglink.ts` | 上（`SegLinkDeps`：连接、确保隐藏页面、时钟；`PortLike`：连接的最小接口）；`ACK_TIMEOUT_MS` 8 秒 |
| `SegSession(post, deps)`：`onMessage(m)`、`disconnected()`；`spread(list, n)` | `segment/session.ts` | 上（`SessionDeps`） |
| `Segmenter(rules, makeVad, emit, clock)`：`push`、`position`、`end`、`setRules`、`pendingFrames` | `segment/segmenter.ts` | 上（`SegOut`、`Source`、`VadLike`、`Clock`）；`pendingFrames`（手上还没切的帧数）只有单元测试用 |
| `chooseCut`、`speechFlags`、`isSilent`、`firstSpeech` | `segment/rules.ts` | 上；`AudioRules` 就是任务的 `audio`；`SAMPLE_RATE` 16000、`FRAME` 512、`CONTEXT` 64 |
| `VadStream(ort, session)`：`push(pcm)` | `segment/vad.ts` | 上（`OrtLike`、`OrtSession`：用到的 onnxruntime-web 那一小部分） |
| `opusSupported(bitrate)`、`encodeOpus(pcm, bitrate)` | `segment/encode.ts` | 上 |
| `muxOgg(preSkip, packets, samples16k)`、`opusHead(preSkip48)`、`preSkip48(encoderHead)`、`packetSamples(p)`、`wav(pcm)` | `segment/ogg.ts` | 封装 OGG（每页最多 50 包）；OpusHead；换算 pre-skip；每包时长（48 kHz 样本数，RFC 6716 3.1）；WAV |
| `SEG_PORT`、`ToSeg`、`FromSeg`、`OffscreenMsg`、`SegmentBody`、`Anchor` | `segment/protocol.ts` | 连接名前缀 `vco-seg:`；两个方向的消息；插件后台和隐藏页面之间的消息（开始前检查、尾巴）；一段的上传内容（契约 `SegmentIn` 去掉 `gap_ms`）；时间点（契约 `Anchor`） |

**必须一直成立的规则**：

- 切段规则和原后端逐项一致；数字只来自后端随任务给的设置。
- 隐藏页面只接受本插件内容脚本的连接；网页打不开、也看不到插件文件。
- 隐藏页面不在了，手上没切回来的声音记为缺口，不悄悄丢掉。
- 浏览器做不了语音检测或 Opus 编码时，不建任务、不花钱。

**规则出处**：ISS-181 S3（PLAN-025-v4-S3 D2、D3、D4、D5，S3-Q2、S3-Q4，修订 4）；独立审查 H2、M1、L1。

### 3.7 字幕浮窗

- **代码位置**：内容脚本 `overlay/controller.ts`（控制）、`overlay/view.ts`（界面）、`overlay/model.ts`（纯规则：选当前句、再留上一句、合并、合句、样式、位置、高度、迟到字幕）、`overlay/protocol.ts`（消息）；插件后台 `overlay/worker.ts`（快照 + 推送、本机记录、回看链接、图标标记）；`replay.ts`（回看链接参数）。
- **谁在用**：内容脚本启动时创建（`content.ts`）；插件后台开始任务、加载已保存字幕时通知它（3.2）；录音（3.4）、字幕缓冲（3.5）从这里收任务状态和“已准备到哪里”。
- 接口：`GET /jobs/{id}/snapshot`、`GET /jobs/{id}/events`、`POST /jobs/{id}/playback`（[api.md](api.md) 3.8、3.9；推送事件见 [events.md](events.md)）；`GET /subtitle-versions/{id}/cues`、`POST /watch-progress`（api.md 3.10、3.11）；`GET` / `PATCH /me/preferences`（api.md 2.8）；回看链接查这个视频的任务还在不在进行 `GET /jobs/{id}`（失败按不在进行）、推送回 401 时查登录 `GET /me`。

**长连接**：

- 内容脚本连插件后台（连接名 `vco-overlay`）。插件后台只接受本插件内容脚本（来自标签页）的连接，其余断开；切段连接（`vco-seg:`）归隐藏页面，插件后台也会收到它，不管也不断开（3.6）。一个标签页只留最新的一条。
- 连上发 `hello`（平台）→ 插件后台回本会话这个平台开始过任务的视频，和加载过的已保存字幕（同一视频有任务时不列已保存字幕）。
- 断开（插件后台被休眠或重启）：从 0.5 秒起加倍退避重连，最长 10 秒；重连后重新读快照、续上推送；没处理完的回看链接再交一次。插件已被重新加载或停用时，本页旧脚本不再工作。
- 本页有条目时每 20 秒发 `ping`，让浏览器不休眠插件后台（后台持着推送连接）。
- 连接断开时插件后台：停掉这个标签页的推送，清掉回看说明，更新图标，不再自动开始（3.2）。

**找视频、打开会话**（每秒一次）：

- 本页有条目时按 3.3 的规则找页面上对应的视频（面板刚开始的那个优先）；X 只在帖子页显示，信息流里即使看到同一视频也不显示（PLAN-006-v2-ISS-088-089-v2 Q5）。
- 绑定的视频变了、与插件后台断开过、或同一视频开始了新任务 / 换了一份已保存字幕 → 请求 `open`（同样的请求只发一次）。
- 插件后台 `openSession`：每个标签页只认最后一次打开（几乎同时两次打开时，先发的后完成也不停掉后发的，C4，R-P2-19）；停掉这个标签页之前的推送；有任务 → 读快照 + 推送；有已保存字幕 → 读整片字幕。
- **读快照**：`GET /jobs/{id}/snapshot`，同时读样式（`loadStyle`：账户偏好的 `overlay_styles`、`default_bilingual`、`subtitle_buffering`；读不到时用本机存的样式和双语开关，本机也没有就用默认样式、双语开；缓冲按开）、开始时存的原文、是否隐藏、位置、界面语言 → 发 `session`（任务、已有字幕、原文、样式、双语、位置、隐藏、语言、是否模拟、缓冲开关、没翻译成功的时间段、本平台记住的高度 `height`）。等待期间换了视频的，晚到的不再发（R-P2-19）。任务已结束 → 快照就是全部字幕，不再接推送。
- **推送**（A10）：`GET /jobs/{id}/events`，带上次的事件序号续上。转给浮窗：`cue.finalized` → 新字幕；`cue.failed` → 没翻译成功的时间段；`progress.updated`（带 `prepared_until_ms` 的）→ 已准备到哪里；`job.state` → 新状态（同时更新图标）。收到结束类事件 → 结束；`stream.closed` → 直接按登录失效处理（比较凭据，不请求 `/me`，下）。断开后退避重连；回 410（事件已过保留期）→ 重新读快照；401 → 查登录是否真的失效（`GET /me`），只是令牌到期就换新再连；404 或 `not_found` → 任务已不存在（如在网站上删了，ISS-037 ②）：从本会话任务记录里删掉，浮窗不再显示、不再请求。
- **登录失效**（`loginLost`）：已被取代的旧连接 → 结束，交给新连接；请求之后凭据已换（重新登录、换新令牌）→ 不报告，用新凭据继续；否则通知浮窗（状态行“登录已失效”），并让插件后台清除本机登录（3.1）。重新登录后插件后台让各标签页重新打开（`reopenAll`）。
- **已保存字幕**（F09.1）：面板或回看链接 1 分钟内刚读过的直接用，否则 `GET /subtitle-versions/{id}/cues`。视频对不上、或 `not_found`（已删除、不再属于你）→ 删掉记录、不再显示；登录失效同上；断网 → 退避重试。发 `session`：状态（停止过的为已停止，完整的为已完成，否则为部分），并带已保存信息（是否部分、是否共享、还没处理的时间段）和本平台记住的高度 `height`。不建任务、不接推送。

**显示**（`tick`；播放中每帧跟随）：

- 什么时候显示：有会话、绑定的视频就是会话的视频、没被你隐藏、网址里还是这个视频（YouTube 站内换视频时网址先变、视频元素不变，C4，R-P2-20）。只在你点“开始翻译”或加载字幕之后才创建浮窗（DEC-002）。
- **当前句**（`cueView`）：对时规则“开始 ≤ 视频时间 + 偏移 < 结束”（需求 3.3、R08）；重叠时取开始最晚的那一行。
  - 有译文：显示这一行所属的整句（按句子编号；旧数据没有编号时只显示这一行），当前行突出：原文白色、译文黄色底，同句其余部分浅灰 #A0A0A0（F08.1-v2，2026-10-10 用户选 B）。双语关掉时只显示译文。
  - 没有译文：用原文按和后端相同的合句规则（`groupSentences`，同 `domain/translation.py` 的 `group_sentences`）找出整句，浅灰显示。任务在进行 → 状态行“这一句还在翻译，先显示原文”；任务已停止 → 只显示原文；任务已完成、部分、失败 →“这一句没有翻译成功”（Q1 选 1）。
  - 已加载的部分字幕播到还没处理的地方 →“这一段还没有字幕”（F11.2）。
  - 整句拼接：前后两行在接口处都是中日文字或全角标点时直接相连，否则加空格；接口处是弯引号、破折号、省略号时按两侧最近的字判断（ISS-036 ②、PLAN-015-v1-C3；韩文按空格分词，不算在内）。
- **字幕合并**（`CueStore`，用共享包的 `mergeCue`）：快照和推送合并，同一行修订号（`revision`）不比已有的大就不覆盖，定稿不倒退；按句子编号建索引。
- **边看边出**（录音任务，F07.3、需求 4.4）：
  - 底注：用提前拿到的声音为“字幕同步中”，边看边录为“边看边出 · 字幕会稍晚”；断网“连接中断，正在恢复…”；刚丢了声音（断网超过 30 秒、隐藏页面意外关闭）“这一段字幕会缺失”；字幕准备较慢先继续、改边看边出各提示一次（3.4、3.5）。
  - 录音没在收集（暂停等）→ 状态“等待播放”。
  - **迟到字幕**（`LateQueue`）：刚到的、有译文的字幕已过了它的时间，落后不超过 15 秒，并且属于当前段（用提前拿到的声音时不看段）→ 补播并标“延迟字幕”；后面没有排队的最多显示 6 秒，几句同时迟到时按开始时间依次显示，每句至少 2.5 秒（ISS-047）；同一句只排一次。播放位置回到某句结束之前的（预读回到原处、往回拖）不再算迟到（PLAN-025-v4-S3 修订 5）。旧段的结果只保存、不显示到新位置。
- **正在准备字幕**（预读盖板盖着、录音会话在准备、开头等字幕停住中；任务在“需要配置”时除外）：不按快进中的时间显示字幕，只写“正在准备字幕…”（ISS-069，用户 2026-10-15 选 A）。
- **再留上一句**（`heldView`，PLAN-039 Q2 A，ISS-241）：浮窗本来要空着时，上一句结束后最多再显示 1.5 秒（`HOLD_GAP_MS`），下一句来了直接换；超过 1.5 秒才清空文字，浮窗还在、高度不变。只看时间（拖到空隙里也一样，拖到别处不显示旧位置的句子）；显示和那一行平常的显示相同（黄色底照留）；还没翻译好的灰色原文一样再留。这是“开始 ≤ 时间 < 结束”的**显示例外**：`cueView` 和看字幕时长（3.8）不变。
- **显示的先后**：“正在准备字幕…”时（预读盖板、录音在准备、开头等字幕停住；已保存字幕没有这一步）不显示任何字幕，包括正在播放的那一行。其余情况按这个先后：正在播放的那一行 >“这一段还没有字幕”> 迟到字幕 > 再留的上一句 > 空着。登录失效时状态行写“登录已失效”，字幕照上面的先后显示，只是不再留上一句。
- 状态行：任务状态；已保存字幕为“已保存字幕 / 部分 / 共享字幕 / 共享（部分）”；登录失效时优先显示。模拟模型生成的字幕标“模拟”（ISS-031 ⑤）。
- 资料库“在原站接着生成”的说明（3.2）显示在底部：“正在接着生成…”10 秒；“等播放”“点一下播放”一直显示（后者用黄色底突出）；其余结果 30 秒。
- **预读盖板**（PLAN-004-v3-S2b-cover）：盖住播放器，画上此刻的画面（保持比例、黑边），中间“正在准备字幕…”；取不到画面（如受版权保护）用深色盖板。浮窗被隐藏、还没收到任务时也跟随播放器、全屏和窗口变化。

**位置和样式**：

- **普通**：播放器正下方居中，宽度 = 播放器宽 × 宽度百分比（不小于 280，不超出窗口）；下方看不到时贴在播放器底部的可见区域内（X 让出底部控制条 64 像素，ISS-030 选 B）。可拖动；位置按“占窗口的比例”存在本机（每个平台一份），窗口变化后夹回可见区域。
- **专注模式**（F08.1-v2）：X 每个视频默认开，YouTube 默认关。蒙版盖住页面、只露出视频（同样圆角），点暗处无反应、点不到下面的页面；浮窗在视频正下方、不可拖动，宽度取播放器宽和 560 中较大的，不超出窗口。进入时页面滚动一次，让“视频 + 下方字幕”完整可见（放不下时优先让字幕完整）；字幕框变高、下方出了窗口时，你最近 3 秒没有自己滚动才补滚一次（ISS-036 ⑤）；视频完全移出窗口时收起蒙版，滚回来再显示（ISS-035 选 A）。“退出专注”按钮或 Esc 退出（样式面板开着、全屏时 Esc 不退出）；离开这个视频即结束，回来时按默认重新开始。
- **高度**（PLAN-039，ISS-241，原型 PROTO-001-v28）：
  - 浮窗设固定高度，内部分上（标题行）、中（字幕区，占满剩下的地方，`.body`）、下（底栏）三段。默认放得下原文 2 行 + 译文 2 行（只看译文时译文 2 行），默认字号 19 时双语 222.9、只看译文 172.1 像素；头尾按实际量（`frame`：标题行、内边距、间距、底栏一行），底栏说明换行时总高度不变、字幕区变小。换句、空隙里高度不变。
  - **拉手**（下边缘中间的短横条，按钮，说明文字 `overlay.resize`）：拖动改高度，松开后存；Tab 选中后上 / 下方向键每次 10 像素（`KEY_STEP_PX`），朝哪边按那条边往哪边动。按下时按当时的放法定“固定边”，拉完前不变：全屏、压在播放器底部时底边固定（拉手在上边缘），其余上边固定。最矮原文 1 行 + 译文 1 行；最高取窗口一半和“固定边到窗口边缘、再留 8 像素（`MARGIN`）”中小的（全屏时固定边是窗口高度的 90%；专注模式只按窗口一半，松开后补滚一次）；窗口比最矮还矮时以不超出窗口为准。窗口变小时夹回范围，存的值不变。只点一下没拉、拉到头再按，不算改。
  - 拉的过程中后台发来的会话消息（重新连上）不改正在拉的高度；专注模式拉的过程中不补滚。拉到一半指针被取消或被收走（如拖着时进全屏）、浮窗隐藏、换了视频，都当作松开：停在最后的高度并保存（换视频按原来的视频存；新视频可能先用上一次存的高度，下次打开才用刚拉的）。拖着时这个任务从任务列表里没了（如在别处删了任务）：浮窗消失，只结束拖动、不保存。拉手上的上 / 下方向键不算“你在滚页面”（专注模式补滚照常）；翻页键、空格、Home / End 照旧算。
  - **放不下**（`fitFont`，Q3 A）：先把这一句的译文字号往下调（每次 1，最小 14），还放不下这一句临时变高（只从固定边往外长、最高同上，不改放法）；到最高还放不下，字幕区露出正在说的那一行。只在字幕、宽度、设的高度、字号、底栏变了时量。
  - 存法：按平台、按双语 / 只看译文各一个，连同拉的时候的译文字号（`overlayHeight`，本机，不进账户）；改字号时头尾不变、文字区按新旧字号比例变（Q5 A），没拉过就用跟着字号的默认高度。恢复默认同时清掉这个平台两种模式的高度。
- **全屏**：浮窗挂进全屏元素，显示在视频下部（宽度不超过 80%），没有蒙版；可以拖动，但每次刷新都放回视频下部，松手时的位置会存成普通模式的位置（3.9）；视频元素本身全屏或挂不进去 → 不显示，退出全屏后提示一次（8 秒）。
- **样式**（原型：字号 14–30、宽度 50–100%、背景不透明度 65–100%、偏移 ±10 秒）：样式弹窗里偏移超出 ±10 秒提示错误、不保存；存取和读账户偏好时越界取边界。改了就存本机（样式每个平台一份；双语开关只有一个，两个平台共用）；已登录时同时存进账户偏好（`overlay_styles`，字号存为相对默认 19 的倍数；`default_bilingual`）。恢复默认：样式、双语、位置、高度都回到默认（高度只清本机，上）。
- 关闭 = 隐藏这个视频的字幕（本会话记住），任务继续；面板“显示字幕”恢复。
- 界面放在独立外壳（closed shadow root）里：网站样式影响不到它，它也不改网站布局；字幕一律按纯文字显示（`textContent`）。结构和样式与原型 PROTO-001-v5、v6 相同，固定高度与拉手按 PROTO-001-v28。

**播放位置和观看位置**：

- 任务：拖动结束、改倍速时报播放位置（3 秒节流，最后一次一定发出）；绑定到视频、收到会话时立即报；新旧标记用当前时间（页面重新载入、插件后台重启后仍然递增）。录音预读中、网址已换视频时不报。插件后台 → `POST /jobs/{id}/playback`（任务已结束不报，失败不管）。
- 已保存字幕：播放、拖动、暂停时最多每 15 秒报一次观看位置（给资料库“上次看到”）；插件后台已登录时 `POST /watch-progress`，失败不管。

**回看链接**（F09.1；`replay.ts`）：

- 网址的 `#` 部分 `vco=<字幕编号>&vco_t=<秒>`（时间用 `vco_t` 不用 `t`，避免与 YouTube 自己的 `#t=` 冲突，ISS-040，用户 2026-10-10 选 B）。编号格式不对、`#` 部分超过 512 字 → 无效，只去掉参数；时间要是 0–48 小时的整数秒，否则只加载、不跳转。
- 浮窗读到后交给插件后台（YouTube 带上网址里的视频，X 不带）：
  - 没登录 → 记下，面板说明“登录后自动加载”；登录后自动加载。
  - 读字幕：`not_found`（不存在或不是你的，越权与不存在同样处理）→ 面板说“不可用”，去掉参数；登录失效 → 同没登录；其他错误 → “加载失败”。
  - YouTube 网址里的视频和字幕的视频不同 → “视频不对”。
  - 这个视频有进行中的任务（且不是插件为“接着生成”打开的标签页）→ 不改显示已保存字幕，只跳到回看位置（ISS-039 ①，PLAN-006-v2-M4.5 Q2）。
  - 否则加载这份已保存字幕（显示，记进本会话），让浮窗跳到这个时间。
- 浮窗跳转：等页面上出现这个视频（最多 15 秒，X 帖子加载较慢）；广告中不跳，等广告结束（ISS-039 ⑤）；跳后 1.5 秒看位置差 3 秒以内算成功。等不到：X 算“视频不对”（不加载，恢复这个视频本来的任务记录），YouTube 算“页面不让跳转”。等待期间你在站内换了视频 → 放弃，不提示（ISS-039 ④）。
- 处理完从地址栏去掉这两个参数（刷新不重复跳转；保留网站自己的其他参数，含 YouTube 的 `t`）。跳转成功或页面不让跳转、并且是插件为“接着生成”打开的 → 接着自动开始（3.2）。

**图标标记**：标签页有还没结束的任务、或正显示字幕（没被隐藏）→ 这个标签页的图标显示黄色小圆点（A21）；否则恢复全局标记（登录完成提示，3.1）。

**本机记录**：

| 记录 | 存在哪 | 内容 |
| --- | --- | --- |
| `overlayHidden` | session | 视频 → 被你隐藏了 |
| `src:<任务编号>`、`srcJobs` | session | 开始任务时取到的原文（译文没到时先显示），只留最近 3 个任务 |
| `saved` | session | 视频 → 本会话加载过的已保存字幕，最多 50 个。同一视频要么是任务、要么是已保存字幕，记一种就删另一种；退出或登录失效时清掉（已显示的浮窗不会收起，3.9） |
| `overlayPos` | local | 每个平台的浮窗位置（比例） |
| `overlayHeight` | local | 每个平台、双语 / 只看译文各一个拉过的高度和当时的译文字号 `{ px, size }`（PLAN-039）；排队写，同样的值不重写；读出来不对的那一种不用（用默认高度）；整个不是对象时当作没有，写的时候不写回坏的内容 |
| `overlayLocal`、`overlayBilingual` | local | 每个平台的样式、双语开关（没登录或读不到账户偏好时用） |

**对外的方法与常数**：

| 名字 | 文件 | 说明 |
| --- | --- | --- |
| `installOverlayWorker(deps)` | `overlay/worker.ts` | 插件后台装上浮窗部分。`deps`（`WorkerDeps`）：带登录的调用、服务地址、访问令牌、是否登录、凭据标识、登录失效、界面语言、本会话任务，以及自动开始、看字幕时长的回调 |
| `announceJob(tabId, key, deps)` | 同上 | 开始任务、加载字幕后：取消隐藏，通知这个标签页立即显示 |
| `noteStatus(jobId, status)`、`reopenAll(deps)`、`broadcastUiLang(lang)` | 同上 | 停止 / 继续后立即更新浮窗状态（推送稍后也会到）；重新登录后各标签页重新打开；界面语言改了通知各浮窗 |
| `setOverlayVisible(tabId, key, on)`、`overlayState(tabId, key)`、`setHidden(key, hidden)`、`isHidden(key)` | 同上 | 面板“隐藏 / 显示字幕”；浮窗是否已连上、是否隐藏 |
| `rememberSource(jobId, cues)` | 同上 | 存开始时取到的原文 |
| `savedIndex()`、`rememberSaved(key, v)`、`forgetSaved(key, versionId?)`、`clearSaved()`、`primeSaved(data)`、`savedKey(video)` | 同上 | 本会话加载过的已保存字幕（上）；`savedKey` = `平台:平台视频编号` |
| `sendAutoNote(tabId, key, note)`、`armAutoPlay(tabId, key)` | 同上 | 自动开始的说明；开始等播放（3.2） |
| `replayNotice(tabId)`、`replayNeedsLogin(tabId)` | 同上 | 面板显示的回看链接说明；是不是在等登录 |
| `updateBadge(tabId)` | 同上 | 图标标记 |
| `OverlayController(page)`：`start()`、`setLive(state)`、`setCover(video, player?)`、`setLangIfUnset(lang)`、`current`；回调 `onJobStatus`、`onPrepared`、`suppressPlayback` | `overlay/controller.ts` | 内容脚本里的浮窗控制。`page`（`PageAdapter`）：平台、控制条高度、找视频、网址里的视频、是不是广告；绑定的视频 `Bound`；录音状态 `Live`；`AUTO_WAIT_MS` 10 秒 |
| `OverlayView(doc, handlers)`：`render(state)`、`setVisible`、`setMask`、`setWidth`、`setPosition`、`showCover`、`placeCover`、`hideCover`、`openStyle`；`frame()`、`fit(height, size)`、`setBox(p, height, handleTop, reveal)`、`moving`、`ownsResizeKey(e)`、`cancelResize()` | `overlay/view.ts` | 界面（`ViewHandlers`：专注、双语、关闭、存样式、恢复默认、拖动、拉手 `onResize` / `onResizeKey`；`ViewState`：要显示的内容）。`frame` 量头尾（`Frame`：`actual` 按底栏现在的行数、`base` 按一行；隐藏时返回 null）；`fit` 按设的高度定译文字号和要临时变高多少（量过就记住）；`setBox` 设高度、位置、拉手在上边还是下边、露出正在说的一行；`moving` 正在拖动标题时的位置；`ownsResizeKey` 这个按键是不是按在拉手上；`cancelResize` 浮窗隐藏、换了视频时由浮窗控制结束拖动（只清“拖动中”，不再报） |
| `cueView(...)`、`activeAt(sorted, t)`、`sortCues(cues)`、`CueStore`、`SourceIndex`、`groupSentences(sorted)`、`needsSpace(prev, next)`、`LateQueue` | `overlay/model.ts` | 上（`CueView`、`Seg`、`SentenceIndex`、`SourceCue`）。合句：上一行以句末标点结尾、或停顿超过 1.5 秒（`MAX_GAP_MS`）→ 断开；满 4 行（`MAX_SENTENCE_CUES`）或超过 15 秒（`MAX_SENTENCE_MS`）时上一行以逗号结尾 → 断开；满 4 行或超过 25 秒（`HARD_SENTENCE_MS`）→ 在最后一个逗号处断开，没有逗号就在最长停顿处（不足 0.3 秒 `MIN_PAUSE_MS` 时整体算一句）。迟到：`LATE_SHOW_MS` 6 秒、`LATE_MAX_BEHIND_MS` 15 秒、`LATE_MIN_SHOW_MS` 2.5 秒 |
| `heldView(...)`、`HOLD_GAP_MS` | `overlay/model.ts` | 再留上一句（上；1.5 秒，和合句的 `MAX_GAP_MS` 数值相同、规则不同） |
| `textHeight`、`defaultHeight`、`minHeight`、`maxHeight`、`clampHeight`、`scaledHeight`、`fitFont`、`sanitizeHeights`、`heightMode`；`TEXT`、`MIN_FONT`、`MAX_HEIGHT_RATIO`、`DEFAULT_LINES`、`KEY_STEP_PX`、`FIT_SLACK_PX`；`SavedHeight`、`SavedHeights`、`HeightMode` | `overlay/model.ts` | 高度（上）。`TEXT` 是原文 / 译文 / 底栏的字号、行高、间距，`view.ts` 的样式由它生成；数值表 `tests/fixtures/overlay-height.json`（原型检查脚本也用） |
| `inMissing(missing, t)`、`isEnded(status)`、`ACTIVE_STATUSES`、`offVideo(pageKey, key)`、`statusKey(status)`、`savedStatusKey(saved)`、`timeText(ms)`、`Throttle` | `overlay/model.ts` | 在不在还没处理的时间段（`Missing`）；任务是否结束；进行中的状态（`created`、`probing`、`awaiting_capture`、`running`）；网址里是否已换视频；状态行文字的键；时间文字；节流（最后一次一定发出） |
| `DEFAULT_STYLE`、`LIMITS`、`sanitizeStyle`、`fromAccount`、`toAccount`、`parseOffset` | `overlay/model.ts` | 样式默认值（字号 19、宽度 100、不透明度 100、偏移 0）和范围；越界取边界；账户偏好（`AccountStyle`）↔ 浮窗样式（`OverlayStyle`）；偏移输入（−10 到 10 秒） |
| `overlayWidth`、`defaultPosition`、`clampPosition`、`toRatio`、`fromRatio`、`focusWidth`、`focusPosition`、`focusScrollDelta`、`focusGrowDelta`、`playerOnScreen` | `overlay/model.ts` | 位置（上；`Rect`）。边距 `MARGIN` 8、X 控制条 `X_CONTROLS_PX` 64、专注模式宽度下限 `FOCUS_MAX_WIDTH` 560（名字写“最宽”，实际是窄播放器时放宽到的宽度）、顶部留白 `FOCUS_TOP_GAP` 64、补滚前要安静 `USER_SCROLL_QUIET_MS` 3 秒 |
| `PORT_NAME`、`KEEPALIVE_MS`、`ToWorker`、`ToContent`、`JobEntry`、`SessionJob`、`SavedSession`、`AutoNote` | `overlay/protocol.ts` | 连接名 `vco-overlay`；保活 20 秒；两个方向的消息（含 `height`：存 / 清一种模式的高度；`session` 带这个平台的 `height`）；条目、会话里的任务、已保存字幕会话、自动开始说明 |
| `parseReplay(hash)`、`stripReplay(hash)`、`seekLanded(currentMs, targetMs)` | `replay.ts` | 读回看参数（`Replay`）；去掉参数；跳转是否生效（差 3 秒以内） |

**必须一直成立的规则**：

- 字幕数据与登录凭据只在插件后台；内容脚本只经插件长连接通信，不接受网页发来的消息；字幕只按纯文字显示。
- 不重复、不倒退：快照 + 推送按修订号合并；断线续上，事件过期就重读快照。
- 网址里已不是这个视频时，不显示旧字幕、不把位置报给旧任务（C4，R-P2-20）；晚到的旧消息不盖掉新视频的（R-P2-19）。
- 关闭浮窗只是隐藏，任务继续。
- 浮窗显示期间换句不改变高度（放不下临时变高除外）；拉手拖动时固定的那条边不动；浮窗不超出窗口；迟到字幕、“这一段还没有字幕”不被再留的上一句挡住；看字幕时长不因再留上一句改变（PLAN-039 第六节第 3 条）。

**规则出处**：F08.1、F08.1-v2、F09.1、F10.7-v2、F11.2、F07.3（需求 3.3、4.4，R08，A10、A21）；DEC-002；PROTO-001-v5、v6；C4（R-P2-19、R-P2-20）；ISS-030、ISS-031、ISS-035、ISS-036、ISS-037、ISS-039、ISS-040、ISS-047、ISS-069、ISS-241；PLAN-025-v4-S3 修订 5；PLAN-004-v3-S2b-cover；PLAN-039-v1（修订 1）、PROTO-001-v28。

### 3.8 看字幕时长与安装报告

- **代码位置**：`overlay/watch-time.ts`（浮窗判断这一刻算不算在看）、`watch-report.ts`（插件后台汇总的规则）、`install-report.ts`（已安装报告的规则）；存取和发送在插件后台 `sw.ts`；浮窗 `overlay/controller.ts` 每秒判断、每 5 秒交给插件后台。
- 接口：`POST /usage/watch`（[api.md](api.md) 4.10）、`POST /extension/installs`（api.md 5.6）。看板怎么用这些数据见 [api-admin-ops.md](api-admin-ops.md) 第七节。

**看字幕时长**（F18.1b，PLAN-010-v1-F18.1b 第二节 4；用户 2026-10-21 选口径 A）：

- 浮窗每秒判断一次这一刻算不算在看（`WatchClock.step`）：有字幕版本（任务的或已保存的；登录失效时不算）、视频在播放（没暂停、没播完、没在拖动）、浮窗显示着、页面在前台、不在准备字幕（预读、盖板、等字幕停住）、字幕已准备好。上一次判断算在看，就把这段真实时间加上（一次最多 2.5 秒：页面被节流、电脑休眠回来时不多算）。只按真实时间，倍速、跳着看都不影响，往回拖重看的部分再算一遍。
- 字幕已准备好（`subtitlesReady`）：这一份已有任何译文，并且此刻不是“还在翻译、先显示原文”、不是“任务停止后没翻的”、不是“这一段还没有字幕”；句子之间的停顿也算。
- 每 5 秒把攒下的时间（按字幕版本，毫秒）交给插件后台；与插件后台断开时留着，连上再交。看完（`ended`）、换视频、关页面（`pagehide`）时算到这一刻并要求立刻报。
- 插件后台（`onWatchTime`）：没登录不记。加进正在累计的那一份（版本编号 1–40 字；每次每项最多加 10 分钟；换了账户或服务器先把原来的冻结，之后只报给原来的账户）；这一份从开始累计起过了 5 分钟就冻结并报（只在浮窗交来新时间时检查，不是累计的观看时长满 5 分钟）。
- **冻结**：四舍五入到秒，为 0 的（不足 0.5 秒）不报；超过 50 项分成几份；每份带随机编号（网络重试时服务器不重复加）、所属账户和服务器。
- **报**（`sendWatch`，同一时间只跑一轮；正在跑时又被叫，这一轮结束后马上再跑一轮，复核中-2）：先删掉超过 7 天的；只报属于当前账户和服务器的，逐份 `POST /usage/watch`（15 秒超时）。成功或被明确拒绝（4xx，401、429 除外）→ 从队列去掉；其余（断网、超时、登录失效、限次、服务器出错）→ 留着下次补报。网络请求在本机排队之外，服务器慢时浮窗交来的时间照样能存下。
- **立刻报**（`flushWatch`）：看完、换视频、关页面、浏览器启动。插件后台每次被唤醒也补报一次。
- 7 天和 50 项必须与后端设置 `watch_report_retention_days`、`watch_report_max_items` 一致，改一处要同时改另一处。

**已安装报告**（F18.1b，PLAN-010-v1-F18.1b 第二节 2；隐私说明第 7 段）：

- 安装编号（`onInstalledState`）：第一次安装生成随机编号，种类 `install`；更新时还没有编号的（老插件）生成编号，种类 `update`；已有编号的不变。
- 要不要报（`needsReport`）：还没报过；或登录着、还没带账户报过。
- 报（`reportInstall`，同一时间只跑一轮，同上）：`POST /extension/installs`（编号、种类、插件版本、浏览器界面语言；登录着时带插件令牌，用来关联账户；15 秒超时）。成功或被明确拒绝（同上）→ 记为报过，带着登录报的记为已关联；其余下次再报。写回前核对编号没变。
- 什么时候报：安装或更新时、插件后台每次被唤醒、登录完成后。不含个人信息；服务器只认第一个关联的账户。

**对外的方法与常数**：

| 名字 | 文件 | 说明 |
| --- | --- | --- |
| `WatchClock`：`step(now, s)`、`take()`；`subtitlesReady(hasAnyTranslation, kind)` | `overlay/watch-time.ts` | 上（`WatchState`）；`WATCH_STEP_CAP_MS` 2.5 秒、`WATCH_HANDOFF_MS` 5 秒 |
| `addWatch`、`rotateWatch`、`sendable`、`settle` | `watch-report.ts` | 加时间；满 5 分钟或要求立刻报时冻结；删掉 7 天前的并挑出现在能报的；报完去掉。存的是 `WatchStore`（正在累计的 `WatchCurrent` + 待报的 `WatchBatch`，都带所属的 `WatchOwner`）。`WATCH_REPORT_MS` 5 分钟、`WATCH_KEEP_MS` 7 天、`WATCH_ITEMS_MAX` 50、`STATS_REQUEST_TIMEOUT_MS` 15 秒 |
| `onInstalledState`、`needsReport`、`afterReport` | `install-report.ts` | 上（`InstallState`：编号、种类、是否报过、是否关联过） |

**必须一直成立的规则**：

- 看字幕时长只算登录用户；汇总只报给它所属的账户和服务器。
- 每份汇总带随机编号，重发不重复加；本机最多留 7 天。
- 上报失败不影响看字幕；网络请求不挡住本机记录。

**规则出处**：F18.1b（PLAN-010-v1-F18.1b 第二节 2、4，Q3；用户 2026-10-21 选口径 A）；隐私说明第 7 段；复核中-2。

### 3.9 对不上的地方与注意事项（R9b）

| # | 情况 | 影响 | 处理 |
| --- | --- | --- | --- |
| 1 | 换成插件登录时，换码成功、凭据已存下，但接着读账户信息（`GET /me`）出错（如那一刻断网）：`finishLogin` 回答失败，`pending` 不删，账户信息不存，可插件其实已算登录（有刷新令牌）（3.1） | 网站收到“登录失败”；账户信息只在这一处写入，邮箱一直为空，直到下次重新登录；这期间看字幕时长全部不记（要有账户编号，3.8） | 登记 **ISS-226**（2026-11-23 用户选“按建议处理”） |
| 2 | 预读失败里，跳转等不到（`timeout`）、拿不到录音流（`no_track`）两种在 `try` 里直接返回，不计失败次数，“连续失败 2 次就不再预读”对它们不成立（审查中-1，按代码推断，没在浏览器里复现）（3.4） | X 上（或来源 A 已失效的 YouTube）遇到这两种情况时，可能一直“盖板 → 快放 → 失败 → 跳回”，视频一直停着 | 登记 **ISS-227**（同上） |
| 3 | 上传遇到 `audio.chunk_conflict`、`audio.not_accepting`（不在“需要配置”，如声音太长 `too_long`）时，插件后台先撤掉在录登记，内容脚本随后发的采集结束送不到后端（审查低-5）（3.4） | 任务的采集要等 5 分钟才按 `lost` 结束，记的原因是 `lost` 而不是 `error`；少见 | 与第 4 条合登记 **ISS-228**（同上） |
| 4 | 上传队列的边界情况（拿不准）：一段上传卡住、期间积压超过 30 秒被整个丢弃后，那一段又上传成功时，`shift()` 会删掉一段还没发过的新段，并清零缺口（`capture.ts` 上传、`model.ts` 的 `Outbox`）（审查低-5） | 少见时丢一段声音、缺口没报 | 登记 **ISS-228**（同上） |
| 5 | 退出或登录失效后，别的标签页里已显示的已保存字幕不收起：`forgetSession` 只清本机记录，不通知浮窗；重新登录后 `reopenAll` 也不再发（审查低-7）（3.1、3.7） | 旧浮窗继续显示上一个账户的字幕，还可能用新账户报观看位置 | 登记 **ISS-229**（同上） |
| 6 | 页面通道的防窥探不完全：收发时交给存好的原版函数的普通对象仍继承网页可改的对象原型，网页设 `Object.prototype.toJSON` 等就能看到或改动收发内容（审查低-3）（3.3） | 安全相关，实际危害低：内容脚本会重新校验，网页本来也能经播放器数据喂假内容 | 登记 **ISS-230**（同上） |
| 7 | YouTube 让播放器重新加载字幕时，等待条件含“这个视频已记下校验参数”，以前记下过就一次也不等；校验参数已失效时多半得到 `not_loaded`（审查低-9，拿不准，要在真实网站确认）（3.3） | 可能偶尔取不到人工字幕 | 登记为风险 **ISS-231**（同上） |
| 8 | 全屏时浮窗能拖动，但每次刷新都放回视频下部，松手时把全屏中的位置存成普通模式的位置（审查低-7）（3.7） | 退出全屏后浮窗出现在你没选的位置 | 只记在这里（2026-11-23 用户选“按建议处理”） |
| 9 | 上传遇到后端标为不可重试的错误（如 `request.too_large`）也一直每秒重试（3.4） | 来源 a / b 不算积压，会一直重试；少见 | 只记在这里（2026-11-23 用户选“按建议处理”） |
| 10 | 浮窗样式和双语开关（`overlayLocal`、`overlayBilingual`）、没完成的退出（`logoutPending`）读改写不排队（第三节开头） | 同时改时可能丢一条，概率很低 | 只记在这里（2026-11-23 用户选“按建议处理”） |
| 11 | 浮窗找 X 视频（`xVideoFor`）数“有几个在播放”时没去掉动图，识别时去掉了（3.3） | 动图和正片同时播放、正片封面不带编号、浮窗也没认出过时找不到视频；少见 | 只记在这里（2026-11-23 用户选“按建议处理”） |
| 12 | 你在预读中拖动（`moved`）时，回到原处后的位置报告也带预读失败原因 `error`（3.4） | 只影响排查数据 | 只记在这里（2026-11-23 用户选“按建议处理”） |
| 13 | 预读连续失败 2 次后，来源 A 仍可用时实际继续用来源 A，但照样提示“已改为边看边出”8 秒（3.4） | 提示与实际不符，轻微 | 只记在这里（2026-11-23 用户选“按建议处理”） |
| 14 | 内容脚本处理 `vco.ping`（回 `{ ok: true }`），但插件里没有任何地方发这个消息，浏览器测试里也没有 | 没有影响；走不到的代码 | 只记在这里（2026-11-23 用户选“按建议处理”） |
| 15 | `segment/vad.ts` 的 `computeMs`（累计语音检测用时，注释写“用于实测用户电脑的 CPU”）产品代码里没有地方读 | 没有影响 | 只记在这里（2026-11-23 用户选“按建议处理”） |

## 变更记录

| 日期 | 内容 | 关联 |
| --- | --- | --- |
| 2026-11-16 | 按当时代码补写：后端 1.1–1.15、共享包 2.1 | PLAN-028-v2 R9a |
| 2026-11-16 | 按独立审查修改：新增 1.16 对不上的地方；改正 1.1（收尾中连续出错）、1.4（声音找不到时谁处理、`place_cue` 的“更完整”、限流那一行走不到）、1.6（`wrong_language`）、1.7 / 1.12（530、3xx 的声音字节数）、1.12（处理程序由运行记录线程判断告警）、1.14（另开连接的几种情况）、2.1（给了 `getToken` 就不带 Cookie） | PLAN-028-v2 R9a 审查 |
| 2026-11-23 | 按当时代码补写：插件 3.1–3.8，3.9 对不上的地方 | PLAN-028-v2 R9b |
| 2026-11-23 | 按独立审查修改：第三节开头（页面事件、清单只写默认服务、哪些记录排队）；3.3（引用帖算主帖、防窥探说法、X 常驻旁听、读字幕带登录信息、失败原因、参数名、`parseVtt` 无上限）；3.4（等字幕标记只给切段用、删时间点、所有错误都重试、刷新多半记 `closed`、预读范围、失败不计次）；3.5（开关读取时机）；3.6（插件写死的上限）；3.7（专注宽度、黄色底、状态行文字、双语开关共用、节流范围、修订号、偏移输入、漏列的接口）；3.8（5 分钟、0.5 秒）；3.9 扩为 15 条 | PLAN-028-v2 R9b 审查 |
| 2026-11-23 | 按 R10 独立审查改准两处说法：1.5“不是限流时清掉 `wait_until`”只对有字幕视频；3.4 录音页面按后端给的秒数等、不设上限 | PLAN-028-v2 R10 审查建议-4 |
| 2026-12-12 | 1.3 必须一直成立的规则：补“准备识别记缺口时不先锁任务、和删除会互等”的例外 | ISS-233，PLAN-035-v1 独立审查中-1 |
| 2026-12-13 | 1.12 `flush_loop` 停止时先做完已开始的那次写入或判断；3.2 加 `askedSource`（und / mul 系按自动识别）、`captionLanguages` 和“有字幕、但没有所选源语言”时面板显示什么；3.3 加 `isUndetermined`；按独立审查低-3 改准 1.12 停止时等哪一次 | ISS-238、ISS-239、ISS-240，PLAN-038-v1 |
| 2026-12-13 | 3.7 浮窗：固定高度（三段、默认高度、头尾按实际量）、拉手、放不下（缩字 / 临时变高）、存法 `overlayHeight`、再留上一句（`heldView`，显示例外）、显示的先后；本机记录表加 `overlayHeight`；按独立审查中-2、低-5 改准显示的先后、`session` 带高度、最高还留 8 像素；按低-1、低-4、低-7 加拖动被打断 / 隐藏 / 换视频当作松开、只有上 / 下方向键不算滚页面、整个坏了当作没有；按复核低-8–10 补 `cancelResize()`、任务没了只结束不保存、换视频后新视频下次打开才用刚拉的高度 | ISS-241，PLAN-039-v1 |
| 2026-12-14 | 新增 1.17 超级管理员恢复命令（`cli/recover_admin.py`、`app/admin.py` 的 4 个方法、设置 `admin_recover_lock_timeout_s`） | ISS-154，PLAN-041-v1 |
| 2026-12-14 | 1.17 按独立审查：`app/admin.py` 挪出“代码位置”一行（只有命令文件算这个模块的代码，Plan 第六节第 11 条①）；补“没有任何账号持有超级管理员角色时只能手工修库” | PLAN-041-v1 独立审查低-5、建议② |
| 2026-12-20 | 3.2 `lookup` 带上 `others` / `othersTotal`（只有其他设置的字幕也算 `found`）；加 `saved-text.ts` 的 `OTHERS_SHOW`、`orderOthers`、`sameSetting`、`otherDomain`、`otherState`、`otherSource`、`otherWhat`、`othersLine`；面板列出这个视频你自己其他设置的字幕、改用、`LanguageSelect` 跟着值变 | ISS-258，PLAN-051-v1 |
