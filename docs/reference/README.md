# VCO 技术说明书

**定位**：这里是已实现的接口、推送事件、错误码和内部模块的标准说明书，以当前代码为准，随代码同步更新。

- 调用任何接口或模块之前，先查这里。
- 查不到，或说明书和代码不一致时，以代码逻辑为准（CLAUDE.md 第 15 条），并把不一致的地方记入 [docs/issues.md](../issues.md)。
- 规则来源：[开发准则](../standards/coding-principles.md)“说明书与注释”一节（2026-11-12 用户要求）。用户参考另一个项目的说明书规范，选“改用那个项目的结构”。

## 和其他文档的分工

| 文档 | 回答的问题 | 时态 |
| --- | --- | --- |
| [产品需求与架构](../product-and-architecture.md)（第 10 章 API 与 SSE 协议等） | 打算怎么设计（约定、原则） | 设计基线 |
| 技术说明书（本目录） | 现在实际怎么调用、会产生什么影响 | 已实现，随代码更新 |
| `packages/contracts`（`openapi.json`、`events.schema.json`、`error-codes.json`） | 请求和回答的字段定义，供机器读取和测试核对 | 代码 |

- 字段名称、类型、是否必填以 `packages/contracts` 为准。说明书引用它，不重抄，免得两份对不上。
- 还没实现的接口不写进来。原型里的模拟接口也不写进来。

## 目录（按主题分文件，避免单个文件过大）

| 文件 | 内容 | 状态 |
| --- | --- | --- |
| [api.md](api.md) | 网络接口（插件、网站、管理后台、开发用），按业务分节 | 通用约定、登录与账户已写（2026-11-14，PLAN-028-v2 R3，2026-11-14 用户验收）；翻译任务与字幕已写（2026-11-14，R4，2026-11-14 用户验收）；资料库、共享、用量、条款已写（2026-11-15，R5，2026-11-15 用户验收；记录 reviews/R5.md）；模型配置、插件、健康检查、开发用已写（2026-11-15，R6，2026-11-15 用户验收；记录 reviews/R6.md）；管理后台账户与权限已写（2026-11-16，R7，2026-11-16 用户验收；记录 reviews/R7.md）；管理后台运营写在 api-admin-ops.md |
| [api-admin-ops.md](api-admin-ops.md) | 网络接口续篇：管理后台运营（内容、模型、用量与价格、发信设置、运行状态、发布、看板，第七节）；api.md 到约 3000 行时拆出（PLAN-028-v2 修订 9） | 已写（2026-11-16，R8，2026-11-16 用户验收；记录 reviews/R8.md） |
| [events.md](events.md) | 推送事件：名称、什么时候发、谁收到、字段 | 已补写（2026-11-13，PLAN-028-v2 R2，2026-11-14 用户验收） |
| [errors.md](errors.md) | 全部错误码：含义、HTTP 状态、调用方该怎么处理 | 已补写（2026-11-13，PLAN-028-v2 R2，2026-11-14 用户验收） |
| [modules.md](modules.md) | 内部模块（领取工作、预算与限流、字幕切分、运行状态记录、插件切声音片段等）：对外方法，以及必须一直成立的规则 | 后端 15 个、共享包 1 个模块已写（2026-11-16，PLAN-028-v2 R9a；独立审查有条件通过，已处置，记录 reviews/R9a.md；2026-11-16 用户验收）；插件 8 个模块已写（2026-11-23，PLAN-028-v2 R9b；独立审查有条件通过，已处置，记录 reviews/R9b.md；2026-11-23 用户验收） |

## 每个接口要写的内容

- **调用方与权限**：谁能调用（插件、网站用户、管理员及其菜单权限、处理程序）；其他身份调用会得到什么错误。
- **什么时候能调用**：任务处在哪个状态、需要满足的前提条件。
- **输入**：每个字段的含义、取值范围和示例。类型与是否必填按 contracts。
- **输出**：成功时返回的字段含义和示例。
- **影响**：会改哪些数据、发出哪些推送事件、写哪些日志或用量、占用什么名额；重复调用会怎样（幂等）。
- **错误**：可能出现的错误码和原因，细节见 [errors.md](errors.md)。
- **规则出处**：产品与架构文档的章节、Plan 编号、问题编号。
- **变更记录**：日期、改了什么、关联哪个 Plan。

内部模块按同样的项目写：方法、属性、输入、输出、影响、错误，以及必须一直成立的规则。

## 维护规则

1. 新增或修改接口、事件、错误码、模块时，说明书和代码在同一次改动里更新；没更新就不算完成（交付规范第 6 节）。
2. 面向调用方来写：不懂实现细节的人也能照着正确调用。示例必须能实际运行。
3. 每个子功能交付前的独立审查（交付规范第 4 节）：
   - 先跑说明书覆盖检查 `node scripts/reference-check.mjs coverage`（“有没有写”自动查全部），不合格就判为检查失败；
   - 本子功能新增或改动的接口、事件、错误码、模块，以及受它影响的条目，逐条核对“写得对不对”，没有说明或说明不一致就判为检查失败。受影响的模块用 `node scripts/reference-check.mjs coverage --staged <改到的文件…>` 列出（提醒里写着每个文件属于哪几个模块）；
   - 改了接口的请求或回答时，核对示例复核跑过并且合格（第 4 条）；
   - 另按下面“轮流抽查”抽约 10% 没改过的条目（PLAN-028-v2-R10，R10-Q3 = B）。
4. 已有的接口、事件、错误码与成熟模块已全部补写（PLAN-028-v2 R1–R9，ISS-196）。自动检查已加（R10）：
   - 每次提交，提交前检查自动跑说明书覆盖检查，不合格不让提交；改了模块说明书写到的文件却没改 `modules.md` 时只提醒；
   - 改了接口的请求或回答时，交付前做示例复核（下面“说明书检查”第 2 部分；可以只采集相关的测试文件，加 `--partial`），对不上的按实际改说明书（R10-Q2 = A）。

## 两个工具（PLAN-028-v2-R1）

### 示例采集：说明书里的示例从哪来

示例不手写，从后端测试（模拟环境）实际的请求和回答里采集。

1. 先确认没有其他测试在运行：`node scripts/tests-busy.mjs`。
2. 采集（整套后端测试约 20 分钟；也可以只给几个测试文件）：
   `cd services/backend && .venv/bin/python -m pytest -q -p tests.reference_capture --reference-capture=<采集文件夹>`
   - 不带这两个参数时，采集部件不登记、不记录，测试和平时完全一样（它自己的测试文件 `test_plan028_capture.py` 会在测试里临时开关记录，用完恢复）。
   - 密码、令牌、密钥、登录凭证在采集时就换成 `<占位>`；邮箱换成 `user1@example.com`……；编号保留前缀，后面换成 `示例1`……。规则（敏感字段名清单、例外）只在 `services/backend/tests/reference_capture.py` 开头定义一处。
   - 叫 `key` 的字段默认当密钥换掉；只有用量报表、告警这两个接口回答里的 `key`（分组名）照原样留。叫 `code` 的字段只保留错误码、货币代码，其余（一次性登录码、数字验证码）换掉。
   - 示例里的测试名不带参数部分（写成 `[参数化]`）。测试让客户端自动跟随跳转时，记的是第一跳的回答。
   - 推送、上传、下载只记状态码、类型和大小，不记内容。
   - 采集文件夹里得到：`capture-raw.jsonl`（原始记录，只留本机）、`capture-summary.json`（记录数、采集出错数、搜索秘密原值的命中数）、`routes.json`（代码里实际登记的路由）。
3. 整理成示例库：`node scripts/reference-examples.mjs <采集文件夹>`
   - 写到 [`examples/`](examples/)：每个业务分组一个文件（如 `jobs.json`），加上 [`examples/coverage.md`](examples/coverage.md)（覆盖清单）。都是脚本生成的，不手改；每次整份重写。
   - 每个接口 1 个成功示例和出现过的每种错误码各 1 个，选取规则：先选空列表最少的（优先有内容的），再取最短的，一样时按测试名字；列表只留前 2 项并注明原来有几项；每条注明来自哪个测试。
   - 先检查再写：采集出错、搜到秘密原值、一条都没采到、汇总文件缺失或和原始记录对不上时，退出码 1，一个文件都不写。
   - 输出文件夹里只清掉本脚本以前生成的文件；遇到别的 `.json` 就停下。
4. 值（时间、编号）每次采集都会变，所以比较两次示例库时只看状态码和字段，不看值。（核对说明书里写的示例另有规则，还要比固定的值，见下面“说明书检查”第 2 部分。）

### 只改注释核对：证明一批改动只动了注释

`node scripts/comment-only.mjs [--base <版本，默认 HEAD>] [--out <结果文件>] [只核对这些路径…]`

- 比较“某个已提交的版本”和“现在的文件”。文档（`docs/`、根目录的 `.md`）不算；给了路径时只核对路径内的改动，路径外的列在 `outOfScope` 里。
- 退出码 0 合格、1 不合格、2 用法不对（版本不存在、路径不存在或在仓库外）。拿不准的一律判不合格。
- 给了路径时还要注意：路径内没有改动而路径外有改动，判不合格（多半是路径写错）；接口定义文件照样核对；每段提交前建议再不带路径跑一次，确认 `outOfScope` 里没有意外的文件。
- 后端 Python 默认用 `services/backend/.venv/bin/python`，可用环境变量 `VCO_PYTHON` 指定。

| 核对项 | 不合格的情况 |
| --- | --- |
| Python 文件：去掉说明文字块后的程序结构相同 | 结构不同；解析失败 |
| TS / TSX 文件：编译结果相同，并且带类型的源代码结构相同 | 任一项不同；编译失败 |
| 特殊标记注释（如 `# noqa`、`# type: ignore`、`@ts-expect-error`、`eslint-disable`、`/// <reference`、`@vite-ignore`；清单在脚本的 `DIRECTIVES`）按顺序完全相同，并且每个标记管的那行代码没变 | 少了、多了、改了、换了顺序、挪到了别的代码行 |
| 被程序读取的说明文字：按现在的代码重新生成 `openapi.json`、`error-codes.json`，和仓库里存的相同；`openapi.json`、`error-codes.json`、`api.d.ts` 这三个生成文件本身没有改动；文件里用到 `__doc__`、`inspect` 时，说明文字按程序内容比 | 生成结果不同；生成文件被重新生成；说明文字被改 |
| 其他类型的文件（JSON、样式表、`.d.ts` 等）没有改动；没有新增、删除的文件；文件权限位没变；文件是合法的 UTF-8 文字 | 有任一项 |

- 接口函数和数据格式定义（`api/schemas.py` 等）上的说明文字会被写进 `openapi.json`，不是单纯的注释，清理注释时不动（PLAN-028-v2-R1，R1-Q2）。
- 只比一对文件：`node scripts/comment-only.mjs --pair <改前文件> <改后文件>`（不核对接口定义文件）。
- 已知限制：比较的是“已提交的版本”和“工作区里的文件”，不看暂存区（暂存区和工作区不一致由提交前检查拦住）；被 Git 标成“假定未改动”的文件不会被发现；特殊标记单独占一行、下一行是说明文字块或不带星号的多行注释时，删改那段文字会被误判成不合格（方向安全，遇到时人工核对）。
- 换占位的已知限制：只按字段名和“名字=值”的写法认秘密。以后新增带凭证的字段时，先核对它的名字在不在 `reference_capture.py` 的敏感词清单里（例如 `session_id`、`pin`、`auth` 这类名字现在不在清单里，接口里现在也没有这类字段）。
- 清理插件代码前后，各把插件构建到临时文件夹一次再比较（不动 `apps/extension/dist`）：
  `node scripts/comment-only.mjs ext-build <结果文件>`，`node scripts/comment-only.mjs ext-compare <结果 1> <结果 2>`；构建编号和每个文件的指纹都相同才合格。
- 每批清理后另跑类型检查 `npm run typecheck`。

## 说明书检查（PLAN-028-v2-R10）

`node scripts/reference-check.mjs coverage | examples …`。退出码：0 合格（可能带提醒）、1 不合格、2 检查本身没能运行（找不到后端 Python 环境、后端代码导入失败、超时、说明书文件缺失、采集不完整等，写明原因）。拿不准的一律判不合格（宁可错杀）。问题逐条列在前面，汇总放在最后一段。后端 Python 默认用 `services/backend/.venv/bin/python`，可用环境变量 `VCO_PYTHON` 指定。

### 1. 覆盖检查：说明书和代码一一对应

`node scripts/reference-check.mjs coverage [--index] [--staged <文件…> | --staged -]`，约 2 秒（主要是建后端应用）。提交前检查每次都跑它（`--index`，见测试规范第 11 节）。

- **代码这一边**按现在的代码列（`scripts/reference_code_py.py`，测试环境 `VCO_ENV=test`，最多等 60 秒）：接口用 R1 的 `dump_routes` 列出实际登记的全部路由（FastAPI 自己的 `GET /api/v1/openapi.json` 不算）；错误码读三张登记表；另按程序结构扫描 `services/backend/vco` 全部文件里写出来的错误码和发事件的写法。事件名还加上契约 `events.schema.json` 的 `x-event-map`。
- **说明书这一边**：两份接口说明书的 ``#### `方法 /路径` `` 标题；`errors.md` 第三、四、五节表格第一列和节标题里的数量；`events.md` 第二节标题里的事件名和数量、第一节写的推送连接消息；`modules.md` 每行“**代码位置**”写到的文件（后端省略 `services/backend/vco/`、共享包省略 `packages/contracts/src/`、插件省略 `apps/extension/src/`，从仓库根写起的照写）。加 `--index` 时说明书从暂存区读、模块写到的文件按暂存区判断（检查的是这次真正要提交的那一份）。

| 核对项 | 不合格 |
| --- | --- |
| 接口 | 代码里登记了、说明书没有标题；说明书有标题、代码里没有；同一个接口写了两次；认不出的标题 |
| 错误码 | 某组的码不在对应那一节；那一节有不在这组的码；同一节里重复；节标题的数量不对或没写；代码里写出来的码没登记在对应的组（`AppError("码")` 和它子类里的 `super().__init__("码")`、HTTP 错误回答 `error_body("码", …)`：普通或管理后台；`CallError("码")`（会写进用量记录）：普通；`error_code="码"`、`x.error_code = "码"`、`setattr(x, "error_code", "码")`：任务；`error="码"`：任一组；跳转地址里的 `?error=码`、`&error=码`：普通；事件和推送消息内容里键为 `code`、`error_code` 的写死的码（`emit` 第 4 个参数、`format_event` 第 3 个参数、`gone_events` 的内容，含里面一层层的字典）：普通或任务；已知清单里流进任务错误码的来源（见下面“已知清单”）：任务）；用变量传错误码的地方（上面各种写法的值是变量，拼地址时 `f"…error={变量}"`、`"…error=" + 变量`）不在已知清单里，或已知清单里有一条在代码里找不到了；`error=` 后面接的码认不出（别的拼法）；“已知未登记”的码已经登记了、或代码里没有了 |
| 事件 | 代码或契约里有、`events.md` 第二节没有；第二节有、代码和契约里都没有；数量不对；推送连接的消息（现在只有 `stream.closed`）第一节的表格里没有 `` `event: 名字` `` 一行；认不出事件名的写法（只认写死的文字和 `TERMINAL_EVENT[…]`）；`emit` 被当成值传；在 `vco.app.jobs.emit` 以外往事件表里写（`JobEvent(…)`、`insert(JobEvent)` / `update(JobEvent)`、`JobEvent.__table__.insert()`、写死的 `INSERT INTO job_events` / `UPDATE job_events`）；在 `format_event` 以外直接写推送消息的 `event:` 行；`gone_events` 改成认不出的写法；名字是变量的 `format_event` 不在已知清单里 |
| 模块 | “代码位置”写的文件不存在（说明书过时）；认不出属于哪一部分；模块（`### 编号 名字`）下面没有“代码位置”一行（标题里写“对不上的地方”的注意事项小节不要求）；“代码位置”一行里认不出文件（写成 `` `文件` ``，扩展名 .py / .ts / .tsx / .mjs）；写成绝对路径或带 `..` |

- **发事件认哪些**：只认确实指向 `vco.app.jobs.emit` 的调用：按文件里的导入展开名字（`app/jobs.py` 里的 `emit(…)`；别处 `from vco.app.jobs import emit`（含改名、相对导入）、`from vco.app import jobs` 后的 `jobs.emit(…)`、`import vco.app.jobs` 后的 `vco.app.jobs.emit(…)`、`from vco import app as A` 后的 `A.jobs.emit(…)`）；函数里自己定义了同名函数或参数的（如 `domain/translation.py` 的 `emit(cur)`）跳过。
- **已知清单**（用变量传错误码、事件名的地方）在 `scripts/reference_code_py.py` 开头的 `KNOWN_VARIABLE_CODES`、`KNOWN_VARIABLE_EVENTS`，按“写法、文件、所在函数、写的是什么”记处数和“码从哪里来”。现在 22 处错误码（`KNOWN_VARIABLE_CODES` 21 条，`transition` 推送内容里的 `job.error_code` 一条记 2 处）、1 处事件名，2026-11-23 逐处核实过来源（R10 独立审查后补了 5 处：`error_body(e.code…)`、`google_callback` 的跳转、`transition` 的参数和推送内容）。新出现变量写法时检查判不合格：核实码从哪里来、确认都已登记后再加进去；代码里删掉了就从清单里删。
- **任务错误码的来源**（`JOB_CODE_SOURCES`，R10 独立审查中-1）：流进任务错误码的几个变量，它们的来源里写死的码也要登记在任务组——`worker/ready.py` 的 `profile_ready` 的返回值（`f"configuration.{purpose}_missing"` 按 `SOURCE_EXPAND` 的 `asr`、`translation` 展开；调用方写死传入别的取值判不合格）、`worker/human.py` 的 `BLOCKING`、所有调用 `block_jobs_using_profile` 时传的码、`_ready_profile` / `profile_for` / `probe_step` 里给 `reason` 赋的值（写死的码，或调用 `profile_ready`）。来源写成认不出的样子、或找不到来源（改名、挪地方），都判不合格。
- **已知未登记**（`KNOWN_UNREGISTERED_CODES`）：代码里写出来了、却没登记的码（已登记问题）：等用户决定的，或用户决定不登记的。检查照常通过，每次在提醒里列出；码登记了或代码里没有了，判不合格，提醒从清单删掉。现在 1 个：`CallError("model.refused")`（ISS-232，用户决定不登记，见 errors.md 3.4）。
- **模块提醒**（只提醒，不影响结果）：给了 `--staged`、其中有 `modules.md` 写到的文件、这次又没改 `modules.md` 时，列出“改了哪个文件、属于哪几个模块”，提醒看一下要不要同步。
- 可变的设置（前缀、排除的接口、已知清单、来源、认的写法）都只写在 `scripts/reference-check.mjs`、`scripts/reference_code_py.py` 开头的常量里；说明书文件清单在 `scripts/reference-docs.mjs` 的 `DOC_FILES`，提交前检查也从这里取（只改别的文档时不加载说明书检查）。
- 不检查的：说明书“内容”写得对不对（权限、影响等），这只能靠独立审查（维护规则第 3 条）；变量从哪里来只核对上面“来源”列的几处，变量改成从别处取值（如把 `reason` 改成从另一个函数取）、已知清单里的守卫条件（如 `res.error in BLOCKING`）被改掉，检查发现不了；事件、推送内容是变量的（如 `emit(db, job, "job.state", payload)`）不追进去看；`modules.md`“代码位置”写到下一行的文件不核对。

### 2. 示例复核：说明书里的示例和现在的代码对不对得上

什么时候跑：改了接口的请求或回答时，交付前跑（维护规则第 4 条）。

1. 先确认没有其他测试在运行：`node scripts/tests-busy.mjs`。
2. 采集（上面“示例采集”；不分路，整套约 26–30 分钟，也可以只给几个测试文件）：`cd services/backend && .venv/bin/python -m pytest -q -p tests.reference_capture --reference-capture=<采集文件夹>`
3. 复核：`node scripts/reference-check.mjs examples <采集文件夹> [--partial]`
   - 采集文件夹里的 `routes.json` 必须和现在的代码登记的路由相同，否则退出码 2（防止拿旧的采集来复核）。
   - 用 R1 的整理脚本把示例库整理到临时文件夹（不动 `examples/`；采集出错、搜到秘密原值时它本来就会停，退出码 2）。
   - 新旧示例库比：每个接口有没有成功示例、成功示例的状态码、是不是推送、逐层字段名，出现过哪些错误码。有差别列为“示例库要重写”并判不合格；只有值不同不算。
   - 逐条核对 `api.md`、`api-admin-ops.md` 的“**示例**”：在采集记录里找同一个测试（参数部分写成 `[参数化]`）、同一个接口、同一个状态码（没写状态码的要求 2xx）的记录，至少有一条满足：写出来的请求字段、回答字段都还在（逐层看；列表按位置看）；字段片段（`"字段": 值`、“`字段` 只剩 / 为 `…`”）在回答的任意一层能找到；查询参数的名字都在；**固定的值相同**（真 / 假、空值、文字，空的 `[]`、`{}`）。不比的：数字（只要求还是数字）、时间和日期、带“…”的文字、`_示例N` 编号、`@example.com` 邮箱、16 位以上的十六进制串、插件构建编号 `dev_build`。文字里会变的一段不比、其余部分照比（R10 独立审查低-4）：`<占位>` 那一段；像随机编号的一段（UUID，或 8 个字以上、字母和数字都有的一串，如编号、地址、导出的文件名里测试随机生成的视频编号）。按说明书一侧认：说明书里全是字母的随机编号认不出、会判对不上，要写成 `<视频编号>` 这种占位。
   - 认得出的写法：只有回答 JSON；“请求 `{…}` → 状态码 `{…}`”；“查询 `?…`”或“`方法 /路径?…`”；“路径 / 地址 `…`”（只是举例，不核对）；“请求体 …”；状态码后面只有文字（跳转、空回答、“改后的价格表”等）；“→ 状态码，……”后面的字段片段；“推送内容示例库不记录”（核对新示例库里确实是推送）；“成功示例暂无”（核对确实没有成功示例）。省略写法：“…”（可带“（共 N 项…）”或几个字的说明）、`{…}`、`{…同上…}`、值写成 `…`。括号里的说明文字不核对。
   - 错误示例：“错误示例（`码`、`码`：说明、…）见 `examples/<分组>.json`”里列出的每个码在新示例库这个接口下都有，分组文件名对；“错误示例见 …”（不列码）要求至少有一个；“`码` 示例库里没有”“示例库里没有错误示例”核对确实没有；“正式环境的 404 示例见 …”核对有 `HTTP 404`。列表里不是登记过的错误码的项：紧跟在“码：说明”后面的算说明（如“缺 `version`、`cny`”），否则判不合格。
   - `errors.md`：第一节那条示例（```json 代码块 + “来自测试 `…`，接口 `…`，状态码 N”）按上面的规则核对；第三、四节表格“示例”一列的每一处（“`文件` · `接口`”，第四节可以只写“`接口`”）在新示例库这个接口下确实有这个错误码，写“—”的新示例库里确实没有。
   - 说明文字（不是上面几种的句子）里不许夹着 JSON（会被当成没核对的示例）。
   - `--partial`：只采集了部分测试时用。引用的测试这次没有采集到的示例、错误示例和示例库对比都列为“未核对”，不算不合格。
4. 对不上时：说明书写的示例和现在的代码对不上（测试改名、字段或固定的值变了），按新的采集结果改说明书的示例，变更记录写明“按重新采集的示例改正”；有“示例库要重写”时用 R1 的整理脚本整份重写示例库，再复核 `errors.md` 表格；看起来是代码偏离了说明书写的规则时不改代码，登记问题交用户决定；写法工具认不出、又不是示例过时的，先交用户决定要不要改写。

### 3. 轮流抽查（独立审查“查全部”的做法，R10-Q3 = B）

- 每次独立审查，在核对本次改到的条目之外，再按顺序抽查约 10% 没改过的条目（约 12 个接口，或相应数量的事件、错误码、模块）逐条对照代码，约 10 次审查轮完一遍。
- 顺序：`api.md` → `api-admin-ops.md` → `events.md` → `errors.md` → `modules.md`，各按文件里的先后；从上次停下的地方接着往后，到末尾再从头开始。
- 审查记录（`reviews/`）写明这次抽了哪些、发现了什么；抽完在下表加一行。

| 日期 | 审查 | 这次抽查 | 下次从这里开始 |
| --- | --- | --- | --- |
| 2026-11-23 | R10 独立审查（`docs/m8/PLAN-028/R10/evidence/independent-review-r10.md` 第四节；记录 `reviews/R10.md`） | `api.md` `GET /auth/rules` 至 `POST /auth/extension/code`（12 个接口），全部一致 | `api.md` 的 `POST /auth/extension/exchange` |
| 2026-12-12 | PLAN-035-v1 独立审查（记录 `reviews/PLAN-035.md`） | `api.md` `POST /auth/extension/exchange` 至 `GET /domains`（12 个接口，跳过本次改动的 `DELETE /me`），10 个一致；`POST /auth/logout` 漏写插件令牌退出的安全记录（ISS-235）、`GET /languages` 的 `und` / `mul` 大小写边界（ISS-236），2 处小不一致 | `api.md` 的 `GET /asr/self-hosted-spec` |
| 2026-12-12 | PLAN-036-v1 独立审查（记录 `reviews/PLAN-036.md`） | `api.md` `GET /asr/self-hosted-spec` 至 `POST /jobs/{job_id}/resume`（12 个接口，跳过本次改动的 `POST /jobs`、`POST /jobs/{job_id}/source-track`），12 个一致 | `api.md` 的 `POST /subtitle-versions/{version_id}/reuse` |
| 2026-12-12 | PLAN-037-v1 独立审查（记录 `reviews/PLAN-037.md`） | `api.md` `POST /subtitle-versions/{version_id}/reuse` 至 `POST /usage/watch`（12 个接口，跳过本次改动的 `GET /library`、`PUT /library/{item_id}/source-language`），12 个一致 | `api.md` 的 `GET /legal` |
| 2026-12-13 | PLAN-038-v1 独立审查（记录 `reviews/PLAN-038.md`） | `api.md` `GET /legal` 至 `GET /health`（12 个接口，本段没有本次改动的接口），12 个一致 | `api.md` 的 `GET /dev/captcha-answer` |
| 2026-12-13 | PLAN-039-v1 独立审查（记录 `reviews/PLAN-039.md`） | `api.md` `GET /dev/captcha-answer` 至 `POST /admin/admins`（12 个接口，本段没有本次改动的接口），12 个一致 | `api.md` 的 `PUT /admin/admins/{admin_id}/roles` |
| 2026-12-14 | PLAN-041-v1 独立审查（记录 `reviews/PLAN-041.md`） | `api.md` `PUT /admin/admins/{admin_id}/roles` 至 `POST /admin/users/{user_id}/enable`（12 个接口，跳过本次改动的 `GET /admin/audit`），11 个一致；`POST /admin/admins/{admin_id}/reset-password` 的“错误”漏写 `request.invalid`（ISS-244） | `api.md` 的 `POST /admin/users/{user_id}/reset-password` |
| 2026-12-16 | PLAN-043-v1 独立审查（记录 `reviews/PLAN-043.md`） | `api.md` `POST /admin/users/{user_id}/reset-password` 至 `api-admin-ops.md` `POST /admin/models/{option_id}/move`（12 个接口，本段没有本次改动的接口），12 个一致；`POST /admin/models`、`PUT /admin/models/{option_id}` 的接口上限漏写 `protocol` 32 字（ISS-247，低） | `api-admin-ops.md` 的 `GET /admin/usage/report` |
| 2026-12-20 | PLAN-051-v1 独立审查（记录 `reviews/PLAN-051.md`） | `api-admin-ops.md` `GET /admin/usage/report` 至 `POST /admin/config/mail/test`（12 个接口，本段没有本次改动的接口），7 个一致；发信设置初始版本号写成 0（ISS-259，中），价格获取、格式错误回答、用量报表与发信几处小出入（ISS-260，低） | `api-admin-ops.md` 的 `GET /admin/ops` |

## 当前状态

2026-11-12 新建。已实现的接口约 110 个（`openapi.json` 中的路径），推送事件见 `events.schema.json`，错误码见 `error-codes.json`，都还没写成说明书。从下一个 Plan（S5）起，新增或改动的部分按本规则同步写；已有部分按 ISS-196 补写（PLAN-028-v2）。2026-11-13：R1 的两个工具和示例库 [`examples/`](examples/) 已做好（2026-11-13 用户验收），说明书正文从 R2 开始写。2026-11-13：R2 已写 `errors.md`、`events.md` 并清理了定义错误码和事件的 5 个文件的注释（独立审查与复核已做，记录 [`reviews/R2.md`](reviews/R2.md)，2026-11-14 用户验收）；清理后的代码文件开头只留一行“说明书在哪里”。2026-11-14：R4 已写 api.md 第三节“翻译任务与字幕”（20 个接口）并清理了任务专用 8 个文件的注释（独立审查记录 [`reviews/R4.md`](reviews/R4.md)，2026-11-14 用户验收）。ISS-181 S4 新增的 `/admin/ops`、`/admin/ops/alerts`、`/health` 的 worker 字段，以及相关错误码，列入第一批补写。2026-11-15：PLAN-030-v1（ISS-206/207/208）改了 `POST /jobs`（`source_path` 必带）后，按本页方法整套重新采集、重写示例库；新旧比对 478 条示例，只有 `jobs.json` 中与这次改动有关的几条变了（`POST /jobs` 请求带上 `source_path`、任务信息的 `source_path` 不再是 `null`、新增“没登录”示例、`POST /jobs/{job_id}/resume` 成功示例换了来源测试），记录见 `docs/m8/ISS-206-208/evidence/examples-compare.txt`。

2026-11-23：PLAN-028-v2 R1–R9 已把全部接口（124 个）、推送事件（12 种 + `stream.closed`）、错误码（57 + 27 + 17）和 24 个内部模块写成说明书。R10 加了说明书检查（上面“说明书检查”）并接进提交前检查；按 2026-11-23 的代码整套重新采集、重写示例库（与上一版相比，状态码、字段名、错误码只多了 `POST /model-profiles` 的 `profile.endpoint_invalid` 一处），示例复核合格，改正了 3 处示例（`docs/m8/PLAN-028/R10/evidence/`）。R10 独立审查有条件通过（高 0、中 2、低 10、建议 4，记录 [reviews/R10.md](reviews/R10.md)）：检查补认了几种写法和任务错误码的来源，收窄了示例复核“不比值”的范围；按审查改正了 api.md 4.9 锁的顺序、errors.md 两个地址错误码、api-admin-ops.md 一处示例和 modules.md 两处说法；第一次轮流抽查 12 个接口全部一致。
