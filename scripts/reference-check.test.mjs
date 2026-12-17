import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { CheckError, DOC_FILES, checkCoverage, checkExamples, checkRoutes, codeInputs, contractEvents, diffLibraries, loadCode, matchValue, moduleFiles, parseArgs, parseDocJson, readDocs, renderCoverage, renderExamples } from './reference-check.mjs';

// PLAN-028-v2-R10：说明书覆盖检查。判断规则用固定的输入测（不起后端）；扫描代码、真起后端的几项要本机后端环境，没有时跳过。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts/reference-check.mjs');
const PY_TOOL = path.join(ROOT, 'scripts/reference_code_py.py');
const VENV = path.join(ROOT, 'services/backend/.venv/bin/python');
const HAS_BACKEND = fs.existsSync(VENV) && !process.env.VCO_PYTHON;
// 本测试可能正被提交前检查调用：不带上一层 git commit 给的 GIT_INDEX_FILE 等，也不读这台电脑的全局 Git 设置
const ENV = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

const made = [];
afterAll(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});
const tmpDir = (name) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `vco 说明书 ${name}-`));
  made.push(d);
  return d;
};
const write = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};

// ---------------- 固定的输入 ----------------

const DOCS = {
  api: '# 接口\n\n## 二、登录\n\n#### `GET /a` 甲\n\n- **示例**：`{}`\n\n#### `POST /b/{id}` 乙\n',
  ops: '# 运营\n\n#### `GET /admin/c` 丙\n',
  errors: [
    '# 错误码',
    '## 一、格式',
    '| 字段 | 含义 |',
    '| --- | --- |',
    '| `code` | 错误码 |',
    '| `details` | 补充 |',
    '## 三、普通错误码（2 个）',
    '### 3.1 请求',
    '| 错误码 | HTTP | 示例 |',
    '| --- | --- | --- |',
    '| `request.invalid` | 422 | — |',
    '### 3.4 模型（`model.*`，1 个）',
    '| 错误码 | HTTP | 示例 |',
    '| --- | --- | --- |',
    '| `model.timeout` | 504 | — |',
    '## 四、管理后台错误码（1 个）',
    '| 错误码 | HTTP |',
    '| --- | --- |',
    '| `admin.forbidden` | 403 |',
    '## 五、任务错误码（1 个）',
    '| 错误码 | 任务转为 |',
    '| --- | --- |',
    '| `source.invalid` | 失败 |',
    '## 六、规则出处',
    '| `not.a.code` | 不在三、四、五节里，不算 |',
    '',
  ].join('\n'),
  events: [
    '# 推送事件',
    '## 一、怎么收到事件',
    '| `event: stream.closed`，`data: {}` | 登录失效 |',
    '## 二、3 种任务事件',
    '### `job.state`',
    '### `job.completed`、`job.failed`',
    '## 三、规则出处',
    '- `stream.closed` 第三节也提到',
    '',
  ].join('\n'),
  modules: [
    '# 内部模块',
    '## 一、后端',
    '### 1.1 处理程序',
    '- **代码位置**：`worker/main.py`（入口 `python -m vco.worker.main`）、`worker/ready.py`（配置）。',
    '### 1.2 对不上的地方',
    '- 写到 `worker/gone.py` 但不是代码位置，不核对',
    '## 二、共享包',
    '### 2.1 共用接口调用',
    '- **代码位置**：`packages/contracts/src/client.ts`（`index.ts` 一并导出）。',
    '## 三、插件',
    '### 3.1 登录与凭据续期',
    '- **代码位置**：`sw.ts`（令牌几段）、`token-refresh.ts`。',
    '## 变更记录',
    '',
  ].join('\n'),
};

const CODE = {
  routes: ['GET /api/v1/a', 'GET /api/v1/admin/c', 'POST /api/v1/b/{id}'],
  errors: { normal: ['model.timeout', 'request.invalid'], admin: ['admin.forbidden'], job: ['source.invalid'] },
  codes: [
    { form: 'AppError', code: 'request.invalid', file: 'api/main.py', line: 3 },
    { form: 'AppError', code: 'admin.forbidden', file: 'app/admin.py', line: 4 },
    { form: 'error_code=', code: 'source.invalid', file: 'app/source_track.py', line: 5 },
    { form: 'error=', code: 'model.timeout', file: 'adapters/http_call.py', line: 6 },
    { form: '?error=', code: 'request.invalid', file: 'api/main.py', line: 7 },
  ],
  variable_codes: [{ form: 'AppError', file: 'app/admin.py', function: 'refuse', expr: 'code', line: 51, known: true, note: '调用方传写死的码' }],
  known_codes_missing: [],
  events: [
    { name: 'job.state', file: 'app/jobs.py', line: 121, via: 'emit' },
    { name: 'job.completed', file: 'app/jobs.py', line: 130, via: 'emit · TERMINAL_EVENT' },
    { name: 'job.failed', file: 'app/jobs.py', line: 130, via: 'emit · TERMINAL_EVENT' },
  ],
  stream_names: [{ name: 'stream.closed', file: 'api/sse.py', line: 97 }],
  variable_events: [{ form: 'format_event', file: 'api/sse.py', function: 'event_stream', expr: 'type_', line: 100, known: true, note: '转发' }],
  known_events_missing: [],
  problems: [],
};
const CONTRACT = ['job.completed', 'job.failed', 'job.state'];
const FILES = new Set(['services/backend/vco/worker/main.py', 'services/backend/vco/worker/ready.py', 'packages/contracts/src/client.ts', 'packages/contracts/src/index.ts', 'apps/extension/src/sw.ts', 'apps/extension/src/token-refresh.ts']);

const clone = (x) => JSON.parse(JSON.stringify(x));
/** 在固定输入上改一处再检查 */
function check({ code = (c) => c, docs = (d) => d, contract = CONTRACT, files = FILES, staged = null } = {}) {
  return checkCoverage({ code: code(clone(CODE)), contractEvents: contract, docs: docs({ ...DOCS }), exists: (f) => files.has(f), staged });
}
const messages = (r) => r.problems.map((p) => `${p.area} · ${p.where} · ${p.message}`).join('\n');

describe('覆盖检查：判断规则（固定的输入，不起后端）', () => {
  it('一一对应：合格，汇总写出各项数字', () => {
    const r = check();
    expect(r.problems, messages(r)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.summary).toMatchObject({ routes: 3, docRoutes: 3, errors: { normal: 2, admin: 1, job: 1 }, literalCodes: 5, variableCodes: 1, events: 3, streamMessages: 1, modules: 3, moduleFiles: 6 });
    const text = renderCoverage(r);
    expect(text.trim().split('\n').pop()).toContain('合格');
  });

  describe('接口', () => {
    it('代码里有、说明书没有标题：不合格，写出是哪个接口', () => {
      const r = check({ code: (c) => ((c.routes = [...c.routes, 'DELETE /api/v1/x/{id}']), c) });
      expect(r.ok).toBe(false);
      expect(messages(r)).toContain('DELETE /x/{id}');
    });
    it('说明书有标题、代码里没有：不合格', () => {
      const r = check({ code: (c) => ((c.routes = c.routes.filter((x) => x !== 'GET /api/v1/admin/c')), c) });
      expect(r.ok).toBe(false);
      expect(messages(r)).toMatch(/api-admin-ops\.md:3.*GET \/admin\/c/);
    });
    it('同一个接口写了两个标题（含跨两份说明书）：不合格', () => {
      const r = check({ docs: (d) => ({ ...d, ops: `${d.ops}\n#### \`GET /a\` 又写一次\n` }) });
      expect(r.ok).toBe(false);
      expect(messages(r)).toContain('写了 2 次');
    });
    it('认不出的接口标题（方法不对）：不合格', () => {
      const r = check({ docs: (d) => ({ ...d, api: `${d.api}\n#### \`FETCH /a\` 错\n` }) });
      expect(r.ok).toBe(false);
      expect(messages(r)).toContain('认不出');
    });
  });

  describe('错误码', () => {
    it('某组的码不在对应那一节：不合格', () => {
      const r = check({ code: (c) => (c.errors.job.push('job.new_code'), c) });
      expect(r.ok).toBe(false);
      expect(messages(r)).toContain('job.new_code');
    });
    it('那一节有不在这组的码（写错了节）：不合格', () => {
      const r = check({ docs: (d) => ({ ...d, errors: d.errors.replace('| `admin.forbidden` | 403 |', '| `admin.forbidden` | 403 |\n| `request.invalid` | 422 |').replace('管理后台错误码（1 个）', '管理后台错误码（2 个）') }) });
      expect(r.ok).toBe(false);
      expect(messages(r)).toMatch(/第四节.*request\.invalid/);
    });
    it('同一节里重复：不合格', () => {
      const r = check({ docs: (d) => ({ ...d, errors: d.errors.replace('| `source.invalid` | 失败 |', '| `source.invalid` | 失败 |\n| `source.invalid` | 失败 |') }) });
      expect(r.ok).toBe(false);
      expect(messages(r)).toContain('重复');
    });
    it('节标题里的数量不对、没写数量：不合格', () => {
      expect(messages(check({ docs: (d) => ({ ...d, errors: d.errors.replace('普通错误码（2 个）', '普通错误码（3 个）') }) }))).toContain('3');
      expect(check({ docs: (d) => ({ ...d, errors: d.errors.replace('任务错误码（1 个）', '任务错误码') }) }).ok).toBe(false);
    });
    it('少了一节：不合格', () => {
      const r = check({ docs: (d) => ({ ...d, errors: d.errors.replace('## 五、任务错误码（1 个）', '## 七、任务错误码（1 个）') }) });
      expect(r.ok).toBe(false);
      expect(messages(r)).toContain('第五节');
    });
    it('认不出的错误码行：不合格', () => {
      const r = check({ docs: (d) => ({ ...d, errors: d.errors.replace('| `source.invalid` | 失败 |', '| `source.invalid` | 失败 |\n| source.other | 失败 |') }) });
      expect(r.ok).toBe(false);
      expect(messages(r)).toContain('认不出');
    });
    for (const [form, code, why] of [
      ['AppError', 'auth.not_registered', '普通或管理后台'],
      ['AppError', 'source.invalid', '任务错误码不能用在 AppError'],
      ['error_code=', 'request.invalid', '任务组'],
      ['error_code=', 'job.not_registered', '任务组'],
      ['error=', 'model.not_registered', '任一组'],
      ['?error=', 'admin.forbidden', '普通组'],
      // R10 独立审查中-1、中-2 补认的写法
      ['CallError', 'model.not_registered', '普通组'],
      ['CallError', 'admin.forbidden', '普通组'],
      ['error_body', 'source.invalid', '普通或管理后台'],
      ['事件内容', 'admin.forbidden', '普通或任务'],
      ['任务码来源', 'request.invalid', '任务组'],
    ]) {
      it(`代码里写出的码没登记在对应的组（${form} ${code}，${why}）：不合格，写出位置`, () => {
        const r = check({ code: (c) => (c.codes.push({ form, code, file: 'x/y.py', line: 9 }), c) });
        expect(r.ok).toBe(false);
        expect(messages(r)).toMatch(new RegExp(`x/y\\.py:9.*${code.replace('.', '\\.')}`));
      });
    }
    it('补认的写法（CallError、error_body、事件内容、任务码来源），码登记在对应的组：合格', () => {
      const r = check({
        code: (c) => (
          c.codes.push(
            { form: 'CallError', code: 'model.timeout', file: 'adapters/a.py', line: 1 },
            { form: 'error_body', code: 'admin.forbidden', file: 'api/main.py', line: 2 },
            { form: '事件内容', code: 'source.invalid', file: 'worker/w.py', line: 3 },
            { form: '事件内容', code: 'request.invalid', file: 'api/sse.py', line: 4 },
            { form: '任务码来源', code: 'source.invalid', file: 'worker/ready.py', line: 5, via: 'profile_ready 的返回值' },
          ),
          c
        ),
      });
      expect(r.problems, messages(r)).toEqual([]);
    });
    it('任务码来源没登记：写出是哪个来源', () => {
      const r = check({ code: (c) => (c.codes.push({ form: '任务码来源', code: 'configuration.zz', file: 'worker/ready.py', line: 20, via: 'profile_ready 的返回值' }), c) });
      expect(messages(r)).toMatch(/worker\/ready\.py:20.*configuration\.zz.*profile_ready 的返回值/);
    });
    describe('已知未登记的码（已登记问题、等用户决定）', () => {
      const KNOWN = [{ form: 'CallError', code: 'model.refused', note: 'ISS-232：待用户决定' }];
      it('代码里还有、仍没登记：合格，每次都提醒', () => {
        const r = check({ code: (c) => (c.codes.push({ form: 'CallError', code: 'model.refused', file: 'adapters/translate.py', line: 85 }), (c.known_unregistered = KNOWN), c) });
        expect(r.problems, messages(r)).toEqual([]);
        expect(r.reminders.join('\n')).toContain('ISS-232');
      });
      it('只放过清单里的那种写法：别的写法写了这个码照样不合格', () => {
        const r = check({ code: (c) => (c.codes.push({ form: 'CallError', code: 'model.refused', file: 'a.py', line: 1 }, { form: 'AppError', code: 'model.refused', file: 'b.py', line: 2 }), (c.known_unregistered = KNOWN), c) });
        expect(messages(r)).toMatch(/b\.py:2.*model\.refused/);
        expect(messages(r)).not.toMatch(/a\.py:1/);
      });
      it('现在已登记、或代码里找不到了：不合格，提醒从清单删掉', () => {
        const registered = check({ code: (c) => (c.codes.push({ form: 'CallError', code: 'model.refused', file: 'a.py', line: 1 }), c.errors.normal.push('model.refused'), (c.known_unregistered = KNOWN), c) });
        expect(messages(registered)).toMatch(/model\.refused.*已登记.*KNOWN_UNREGISTERED_CODES/);
        const gone = check({ code: (c) => ((c.known_unregistered = KNOWN), c) });
        expect(messages(gone)).toMatch(/model\.refused.*找不到了/);
      });
    });
    it('清单外的新变量写法：不合格，写出位置和怎么处理', () => {
      const r = check({ code: (c) => (c.variable_codes.push({ form: 'error_code=', file: 'worker/new.py', function: 'f', expr: 'why', line: 12, known: false }), c) });
      expect(r.ok).toBe(false);
      expect(messages(r)).toMatch(/worker\/new\.py:12.*why.*KNOWN_VARIABLE_CODES/);
    });
    it('已知清单里的一条在代码里找不到了：不合格（清单要和代码一致）', () => {
      const r = check({ code: (c) => (c.known_codes_missing.push({ form: 'AppError', file: 'app/gone.py', function: 'f', expr: 'code' }), c) });
      expect(r.ok).toBe(false);
      expect(messages(r)).toContain('app/gone.py');
    });
  });

  describe('事件', () => {
    it('代码里发了新事件、说明书没写：不合格', () => {
      const r = check({ code: (c) => (c.events.push({ name: 'job.new', file: 'worker/x.py', line: 3, via: 'emit' }), c) });
      expect(r.ok).toBe(false);
      expect(messages(r)).toMatch(/worker\/x\.py:3.*job\.new/);
    });
    it('契约里有、说明书没写：不合格', () => {
      const r = check({ contract: [...CONTRACT, 'job.only_contract'] });
      expect(r.ok).toBe(false);
      expect(messages(r)).toContain('job.only_contract');
    });
    it('第二节有、代码和契约里都没有：不合格', () => {
      const r = check({ code: (c) => ((c.events = c.events.filter((e) => e.name !== 'job.failed')), c), contract: ['job.completed', 'job.state'] });
      expect(r.ok).toBe(false);
      expect(messages(r)).toContain('job.failed');
    });
    it('数量不对：不合格', () => {
      expect(check({ docs: (d) => ({ ...d, events: d.events.replace('3 种任务事件', '4 种任务事件') }) }).ok).toBe(false);
    });
    it('推送连接的消息只在别的节里写了、第一节没有：不合格', () => {
      const r = check({ docs: (d) => ({ ...d, events: d.events.replace('`event: stream.closed`', '`event: 别的`') }) });
      expect(r.ok).toBe(false);
      expect(messages(r)).toContain('stream.closed');
    });
    it('推送连接的消息在第一节只是顺带提到、表格里没有 `event: 名字` 一行：不合格（R10 审查建议-3）', () => {
      const r = check({ docs: (d) => ({ ...d, events: d.events.replace('| `event: stream.closed`，`data: {}` | 登录失效 |', '- `stream.closed` 已经不发了') }) });
      expect(r.ok).toBe(false);
      expect(messages(r)).toMatch(/stream\.closed.*表格/);
    });
    it('第二节里认不出的标题：不合格', () => {
      expect(check({ docs: (d) => ({ ...d, events: d.events.replace('## 三、规则出处', '### 补充说明\n## 三、规则出处') }) }).ok).toBe(false);
    });
    it('扫描代码时认不出的写法（Python 部分报的）：不合格，原样列出', () => {
      const r = check({ code: (c) => (c.problems.push({ file: 'worker/z.py', line: 8, message: 'emit 的事件名写成 name：认不出' }), c) });
      expect(r.ok).toBe(false);
      expect(messages(r)).toMatch(/worker\/z\.py:8.*认不出/);
    });
    it('名字是变量的 format_event 不在清单里：不合格', () => {
      const r = check({ code: (c) => (c.variable_events.push({ form: 'format_event', file: 'api/sse.py', function: 'g', expr: 'n', line: 120, known: false }), c) });
      expect(r.ok).toBe(false);
      expect(messages(r)).toContain('api/sse.py:120');
    });
  });

  describe('模块', () => {
    it('代码位置里写的文件按所在部分补前缀；已经从仓库根写起的不补；不在“代码位置”一行里的不核对', () => {
      const m = moduleFiles(DOCS.modules);
      expect(m.problems).toEqual([]);
      expect(m.files.map((x) => x.file)).toEqual([...FILES]);
      expect(m.modules.map((x) => x.id)).toEqual(['1.1', '2.1', '3.1']);
    });
    it('写的文件不存在（说明书过时）：不合格', () => {
      const r = check({ files: new Set([...FILES].filter((f) => f !== 'apps/extension/src/token-refresh.ts')) });
      expect(r.ok).toBe(false);
      expect(messages(r)).toMatch(/modules\.md:12.*apps\/extension\/src\/token-refresh\.ts/);
    });
    it('这次提交改了模块写到的文件、没改 modules.md：只提醒，仍合格', () => {
      const r = check({ staged: ['apps/extension/src/sw.ts', 'docs/plans/x.md'] });
      expect(r.ok).toBe(true);
      expect(r.reminders.join('\n')).toMatch(/apps\/extension\/src\/sw\.ts.*3\.1 登录与凭据续期/);
      expect(renderCoverage(r)).toContain('提醒');
    });
    it('这次提交同时改了 modules.md：不提醒', () => {
      expect(check({ staged: ['apps/extension/src/sw.ts', DOC_FILES.modules] }).reminders).toEqual([]);
    });
    it('认不出属于哪一部分：不合格', () => {
      const r = check({ docs: (d) => ({ ...d, modules: d.modules.replace('## 变更记录', '## 四、网站\n### 4.1 页面\n- **代码位置**：`App.tsx`。\n## 变更记录') }) });
      expect(r.ok).toBe(false);
      expect(messages(r)).toContain('App.tsx');
    });
    // R10 独立审查建议-1、建议-2
    it('新加的模块没写“代码位置”一行：不合格（标题里写“对不上的地方”的注意事项小节不要求）', () => {
      const r = check({ docs: (d) => ({ ...d, modules: d.modules.replace('## 二、共享包', '### 1.3 新模块\n- 只写了说明\n## 二、共享包') }) });
      expect(r.ok).toBe(false);
      expect(messages(r)).toMatch(/1\.3 新模块.*没有“代码位置”/);
      expect(moduleFiles(DOCS.modules).problems).toEqual([]);
    });
    it('“代码位置”里认不出文件（写成目录、别的扩展名）：不合格', () => {
      const r = check({ docs: (d) => ({ ...d, modules: d.modules.replace('- **代码位置**：`packages/contracts/src/client.ts`（`index.ts` 一并导出）。', '- **代码位置**：`packages/contracts/src/` 整个目录、`openapi.json`。') }) });
      expect(r.ok).toBe(false);
      expect(messages(r)).toMatch(/2\.1 共用接口调用.*认不出文件/);
    });
    it('代码位置写成绝对路径或带 ..：不合格（不去探仓库外的文件）', () => {
      for (const bad of ['`../../etc/x.py`', '`/etc/x.py`', '`worker/../../x.py`']) {
        const r = check({ docs: (d) => ({ ...d, modules: d.modules.replace('`worker/ready.py`（配置）', `${bad}（配置）`) }), files: new Set([...FILES, 'services/backend/vco/../../etc/x.py']) });
        expect(r.ok, bad).toBe(false);
        expect(messages(r)).toContain('绝对路径或带 ..');
      }
    });
  });

  it('不合格时问题逐条在前、汇总在最后一段', () => {
    const r = check({ code: (c) => ((c.routes = [...c.routes, 'GET /api/v1/z']), c) });
    const lines = renderCoverage(r).trim().split('\n');
    expect(lines[lines.length - 1]).toContain('不合格');
    expect(lines.findIndex((l) => l.includes('GET /z'))).toBeLessThan(lines.findIndex((l) => l.includes('汇总')));
  });
});

describe('覆盖检查：读说明书、参数', () => {
  function docRepo() {
    const d = tmpDir('暂存区');
    for (const [k, f] of Object.entries(DOC_FILES)) write(d, f, DOCS[k]);
    const g = (...a) => execFileSync('git', a, { cwd: d, env: ENV, encoding: 'utf8', stdio: 'pipe' });
    g('init', '-q');
    g('add', '-A');
    return { d, g };
  }

  it('加 --index 时说明书从暂存区读：没加入的改动不影响结果；不加时读电脑上的文件', () => {
    const { d } = docRepo();
    write(d, DOC_FILES.api, '改过但没加入\n');
    expect(readDocs({ root: d, index: true, env: ENV }).api).toBe(DOCS.api);
    expect(readDocs({ root: d, index: false }).api).toBe('改过但没加入\n');
  });

  it('说明书文件缺失（暂存区里、电脑上）：没能运行（CheckError）', () => {
    const { d, g } = docRepo();
    g('rm', '-q', '--cached', DOC_FILES.events);
    expect(() => readDocs({ root: d, index: true, env: ENV })).toThrow(CheckError);
    fs.rmSync(path.join(d, DOC_FILES.errors));
    expect(() => readDocs({ root: d, index: false })).toThrow(/errors\.md/);
  });

  it('说明书检查读的代码：后端代码、事件契约、检查自己的程序和 modules.md 写到的文件（提交前检查用；R10 审查低-3 补上检查自己的程序）', () => {
    const { d } = docRepo();
    const tools = ['scripts/reference-check.mjs', 'scripts/reference-docs.mjs', 'scripts/reference_code_py.py', 'scripts/reference-examples.mjs', 'scripts/is-main.mjs', 'services/backend/tests/reference_capture.py'];
    expect(codeInputs({ root: d, index: true, env: ENV })).toEqual(['services/backend/vco/', 'packages/contracts/src/events.schema.json', ...tools, ...FILES]);
    // 检查自己引用的本仓库文件都在清单里（以后多引用一个文件，这项会提醒补进 CODE_INPUTS）
    const own = fs.readFileSync(SCRIPT, 'utf8').match(/from '\.\/[^']+'/g).map((m) => `scripts/${m.slice(8, -1)}`);
    for (const f of own) expect(tools).toContain(f);
  });

  it('参数：--index、--staged 后面的文件', () => {
    expect(parseArgs(['--index', '--staged', 'a b.ts', 'c.py'])).toEqual({ index: true, staged: ['a b.ts', 'c.py'] });
    expect(parseArgs([])).toEqual({ index: false, staged: null });
    expect(() => parseArgs(['--what'])).toThrow(CheckError);
  });

  it('契约里的事件名取自 x-event-map', () => {
    expect(contractEvents(ROOT)).toContain('job.state');
  });

  it('用法不对：退出码 2', () => {
    const r = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', env: ENV });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('用法');
  });

  it('找不到后端 Python：退出码 2，写明原因（不当作合格）', () => {
    const r = spawnSync(process.execPath, [SCRIPT, 'coverage'], { encoding: 'utf8', env: { ...ENV, VCO_PYTHON: '/没有这个/python' } });
    expect(r.status).toBe(2);
    expect(`${r.stdout}${r.stderr}`).toContain('没能运行');
  });

  it('后端这一步卡住：按时限停下，没能运行', () => {
    const d = tmpDir('卡住');
    const fake = path.join(d, 'python');
    fs.writeFileSync(fake, '#!/bin/sh\nsleep 5\n');
    fs.chmodSync(fake, 0o755);
    const t = Date.now();
    expect(() => loadCode({ python: fake, timeoutMs: 300 })).toThrow(/超时/);
    expect(Date.now() - t).toBeLessThan(3000);
  });

  it('后端这一步出错：没能运行，带上出错的最后一行', () => {
    const d = tmpDir('出错');
    const fake = path.join(d, 'python');
    fs.writeFileSync(fake, '#!/bin/sh\necho "第一行" >&2\necho "ImportError: 导入失败" >&2\nexit 1\n');
    fs.chmodSync(fake, 0o755);
    expect(() => loadCode({ python: fake })).toThrow(/ImportError: 导入失败/);
  });
});

describe.skipIf(!HAS_BACKEND)('扫描代码（Python 部分，在假的代码上，需要本机后端环境）', () => {
  /** 已知清单里任务错误码的来源（JOB_CODE_SOURCES），写成认得出的样子 */
  const SOURCES = {
    'vco/worker/ready.py': ['def profile_ready(db, user_id, profile_id, purpose):', '    if not profile_id:', '        return f"configuration.{purpose}_missing"', '    if user_id is None:', '        return "configuration.profile_missing"', '    return None'],
    'vco/worker/human.py': ['BLOCKING = frozenset({"model.auth_failed", "model.not_found"})', 'def profile_for(db, job, purpose):', '    reason = profile_ready(db, job, None, purpose)', '    return reason'],
    'vco/worker/engine.py': ['def _ready_profile(db, job, purpose):', '    reason = profile_ready(db, job, None, purpose)', '    if reason is None:', '        reason = "model.unexpected_redirect"', '    return reason'],
    'vco/worker/main.py': ['def probe_step(db, job):', '    reason = profile_ready(db, job, None, "translation")', '    return reason'],
    'vco/app/profiles.py': ['def delete_key(db, user_id, p):', '    block_jobs_using_profile(db, user_id, p.id, "configuration.key_missing")'],
  };
  const SOURCE_CODES = [
    '任务码来源 configuration.asr_missing',
    '任务码来源 configuration.translation_missing',
    '任务码来源 configuration.profile_missing',
    '任务码来源 model.auth_failed',
    '任务码来源 model.not_found',
    '任务码来源 model.unexpected_redirect',
    '任务码来源 configuration.key_missing',
  ];
  const scanFake = (files) => {
    const d = tmpDir('假代码');
    for (const [f, lines] of Object.entries(files)) write(d, f, `${lines.join('\n')}\n`);
    return JSON.parse(execFileSync(VENV, [PY_TOOL, 'scan', d], { encoding: 'utf8' }));
  };
  const BASE = {
    'vco/app/jobs.py': ['from vco.models import JobEvent', 'def emit(db, job, type_, payload):', '    db.add(JobEvent(type=type_))', 'def gone_events(job_id, after_seq):', '    return [(after_seq + 1, "job.state", {"error_code": None})]'],
    'vco/domain/jobs.py': ['TERMINAL_EVENT = {"completed": "job.completed"}'],
    ...SOURCES,
  };

  const FAKE = {
    ...SOURCES,
    'vco/app/jobs.py': [
      'from vco.domain.jobs import TERMINAL_EVENT',
      'from vco.models import JobEvent',
      'def emit(db, job, type_, payload):',
      '    db.add(JobEvent(type=type_))',
      'def transition(db, job, dst, *, error_code=None):',
      '    emit(db, job, "job.state", {})',
      '    emit(db, job, TERMINAL_EVENT[dst], {})',
      'def gone_events(job_id, after_seq):',
      '    return [(after_seq + 1, "job.state", {}), (after_seq + 2, TERMINAL_EVENT["cancelled"], {})]',
    ],
    'vco/domain/jobs.py': ['TERMINAL_EVENT = {"completed": "job.completed", "cancelled": "job.cancelled"}'],
    'vco/domain/translation.py': ['def split(parts):', '    out = []', '    def emit(part):', '        out.append(part)', '    emit("not.an.event")', '    return out'],
    'vco/worker/a.py': [
      'from vco.app.jobs import emit as send, transition',
      'from vco.app import jobs',
      'import vco.app.jobs',
      'from vco.errors import AppError',
      'def work(db, job, name, code):',
      '    send(db, job, "a.renamed", {})',
      '    jobs.emit(db, job, type_="a.module", payload={})',
      '    vco.app.jobs.emit(db, job, "a.dotted", {})',
      '    send(db, job, name, {})',
      '    callbacks = [send]',
      '    transition(db, job, "failed", error_code="job.literal")',
      '    transition(db, job, "failed", error_code=code)',
      '    transition(db, job, "failed", error_code=None)',
      '    raise AppError("x.literal" if code else "y.literal")',
    ],
    'vco/worker/b.py': ['from ..app.jobs import emit', 'def other(db, job):', '    emit(db, job, "b.relative", {})', '    def inner(emit):', '        emit("not.an.event.either")', '    db.add(JobEvent(type="x"))'],
    'vco/api/sse.py': ['def format_event(seq, type_, payload):', '    return ""', 'def event_stream(type_):', '    yield format_event(1, "stream.closed", {})', '    yield format_event(2, type_, {})'],
    'vco/api/main.py': ['def google_start(e):', '    return f"/login?error={e.code}"', 'def google_callback():', '    return "/login?error=auth.google_cancelled"'],
    'vco/db.py': ['from vco.errors import AppError', 'class SlotLost(AppError):', '    def __init__(self):', '        super().__init__("service.unavailable")'],
    'vco/adapters/c.py': ['def f(a):', '    return Attempt("op", "error", error="model.timeout")'],
    'vco/bad.py': ['def (:'],
  };

  it('认出各种发事件、写错误码的写法；认不出的列为问题；同名的局部函数跳过', () => {
    const out = scanFake(FAKE);
    const events = out.events.map((e) => `${e.file} ${e.name}`).sort();
    expect(events).toEqual(
      ['app/jobs.py job.cancelled', 'app/jobs.py job.cancelled', 'app/jobs.py job.completed', 'app/jobs.py job.state', 'app/jobs.py job.state', 'worker/a.py a.dotted', 'worker/a.py a.module', 'worker/a.py a.renamed', 'worker/b.py b.relative'].sort(),
    );
    const problems = out.problems.map((p) => `${p.file}:${p.line}`).sort();
    expect(problems).toEqual(['bad.py:1', 'worker/a.py:10', 'worker/a.py:9', 'worker/b.py:6'].sort());
    expect(out.codes.map((c) => `${c.form} ${c.code}`).sort()).toEqual(['?error= auth.google_cancelled', 'AppError service.unavailable', 'AppError x.literal', 'AppError y.literal', 'error= model.timeout', 'error_code= job.literal', ...SOURCE_CODES].sort());
    expect(out.variable_codes.map((v) => [v.form, v.file, v.function, v.expr, v.known])).toEqual([
      ['?error=', 'api/main.py', 'google_start', 'e.code', true],
      ['error_code=', 'worker/a.py', 'work', 'code', false],
    ]);
    expect(out.variable_events.map((v) => [v.file, v.function, v.expr, v.known])).toEqual([['api/sse.py', 'event_stream', 'type_', true]]);
    expect(out.stream_names.map((s) => s.name)).toEqual(['stream.closed']);
    expect(out.known_codes_missing.map((k) => k.file)).toContain('app/admin.py');
    expect(out.known_unregistered.map((k) => `${k.form} ${k.code}`)).toEqual(['CallError model.refused']);
  });

  it('R10 独立审查补认的写法：HTTP 错误回答、事件和推送内容里的码、拼地址、给任务错误码赋值、CallError；经包名的 emit；直接往事件表写、直接写 event: 行判不合格', () => {
    const out = scanFake({
      ...BASE,
      'vco/api/main.py': [
        'def error_body(code, message):',
        '    return {"code": code, "message": message}',
        'def too_large():',
        '    return error_body("request.too_large", "x")',
        'def app_error(e):',
        '    return error_body(e.code, "x")',
        'def google_callback(e, fail_base):',
        '    sep = "&" if "?" in fail_base else "?"',
        '    return f"{fail_base}{sep}error={e.code}"',
        'def concat(code):',
        '    return "/login?error=" + code',
        'def amp():',
        '    return "/x?a=1&error=auth.literal_amp#top"',
        'def broken(sep):',
        '    return sep + "error="',
      ],
      'vco/api/sse.py': [
        'def format_event(seq, type_, payload):',
        '    return f"id: {seq}\\nevent: {type_}\\n\\n"',
        'def event_stream(type_):',
        '    yield format_event(1, "stream.closed", {"code": "auth.session_expired"})',
        '    yield format_event(2, type_, {})',
        '    yield "event: zz.raw\\ndata: {}\\n\\n"',
      ],
      'vco/worker/w.py': [
        'from vco import app as _A',
        'from vco.app.jobs import emit',
        'from vco.models import JobEvent',
        'from sqlalchemy import insert, text',
        'from vco.adapters.http_call import CallError',
        'def f(db, job, code):',
        '    _A.jobs.emit(db, job, "w.via_package", {})',
        '    emit(db, job, "job.warning", {"code": "model.rate_limited", "details": {"error_code": "model.nested"}})',
        '    emit(db, job, "job.warning", {"code": code})',
        '    db.execute(insert(JobEvent).values(type="zz"))',
        '    db.execute(JobEvent.__table__.insert())',
        '    db.execute(text("INSERT INTO job_events (type) VALUES (1)"))',
        '    job.error_code = "job.attr_literal"',
        '    job.error_code = code',
        '    job.error_code = None',
        '    setattr(job, "error_code", "job.setattr")',
        '    raise CallError("model.from_call_error")',
      ],
    });
    expect(out.events.map((e) => `${e.file} ${e.name}`).sort()).toEqual(['app/jobs.py job.state', 'worker/w.py job.warning', 'worker/w.py job.warning', 'worker/w.py w.via_package'].sort());
    expect(out.codes.map((c) => `${c.form} ${c.code}`).sort()).toEqual(
      [
        'error_body request.too_large',
        '?error= auth.literal_amp',
        '事件内容 auth.session_expired',
        '事件内容 model.rate_limited',
        '事件内容 model.nested',
        'error_code= job.attr_literal',
        'error_code= job.setattr',
        'CallError model.from_call_error',
        ...SOURCE_CODES,
      ].sort(),
    );
    expect(out.problems.map((p) => `${p.file}:${p.line}`).sort()).toEqual(['api/main.py:15', 'api/sse.py:6', 'worker/w.py:10', 'worker/w.py:11', 'worker/w.py:12'].sort());
    expect(out.variable_codes.map((v) => [v.form, v.file, v.function, v.expr, v.known])).toEqual([
      ['error_body', 'api/main.py', 'app_error', 'e.code', false],
      ['?error=', 'api/main.py', 'google_callback', 'e.code', true],
      ['?error=', 'api/main.py', 'concat', 'code', false],
      ['事件内容', 'worker/w.py', 'f', 'code', false],
      ['error_code=', 'worker/w.py', 'f', 'code', false],
    ]);
  });

  it('任务错误码的来源（R10 独立审查中-1）：写法认不出、调用方传了没核对的取值、找不到来源，都判不合格', () => {
    const bad = scanFake({
      ...BASE,
      'vco/worker/ready.py': ['def profile_ready(db, user_id, profile_id, purpose):', '    if not profile_id:', '        return f"configuration.{other}_missing"', '    return CODES[0]'],
      'vco/worker/human.py': ['BLOCKING = frozenset(make())', 'def profile_for(db, job, purpose):', '    reason = profile_ready(db, job, None, purpose)'],
      'vco/worker/engine.py': ['def _ready_profile(db, job, purpose):', '    reason = pick(job)'],
      'vco/worker/main.py': ['def probe_step(db, job):', '    reason = profile_ready(db, job, None, "punct")'],
      'vco/app/profiles.py': ['def delete_key(db, user_id, p, code):', '    block_jobs_using_profile(db, user_id, p.id, code)'],
    });
    expect(bad.problems.map((p) => `${p.file}:${p.line}`).sort()).toEqual(['worker/ready.py:3', 'worker/ready.py:4', 'worker/human.py:1', 'worker/engine.py:2', 'worker/main.py:2', 'app/profiles.py:2'].sort());
    const none = scanFake({ 'vco/app/jobs.py': BASE['vco/app/jobs.py'], 'vco/domain/jobs.py': BASE['vco/domain/jobs.py'] });
    expect(none.problems.filter((p) => p.message.includes('找不到')).length).toBe(6);
  });
});

describe.skipIf(!HAS_BACKEND)('真起后端（需要本机后端环境）', () => {
  it('按现在的代码列出接口、三组错误码和事件：认出 TERMINAL_EVENT、gone_events，跳过 translation.py 的同名函数', () => {
    const code = loadCode();
    expect(code.routes).toContain('GET /api/v1/auth/rules');
    expect(code.routes).not.toContain('GET /api/v1/openapi.json');
    expect(code.routes_all.some((r) => r.path === '/api/v1/openapi.json')).toBe(true);
    expect(code.errors.normal).toContain('request.invalid');
    expect(code.errors.admin).toContain('admin.forbidden');
    expect(code.errors.job).toContain('source.invalid');
    const terminal = code.events.filter((e) => e.via === 'emit · TERMINAL_EVENT').map((e) => e.name).sort();
    expect(terminal).toEqual(['job.cancelled', 'job.completed', 'job.failed', 'job.partial']);
    expect(code.events.filter((e) => e.via.startsWith('gone_events')).map((e) => e.name).sort()).toEqual(['job.cancelled', 'job.state']);
    expect([...code.events, ...code.problems].some((e) => e.file === 'domain/translation.py')).toBe(false);
    expect(code.stream_names.map((s) => s.name)).toContain('stream.closed');
  }, 60_000); // 刚新装的后端环境第一次启动慢（实测最慢 14.5 秒，ISS-251），和 loadCode 自带的 60 秒上限一致

  it('在复制出来的代码里加一个没写说明书的接口、一个没登记的任务错误码、一种新的发事件写法：都判不合格', () => {
    const d = tmpDir('复制的代码');
    fs.cpSync(path.join(ROOT, 'services/backend/vco'), path.join(d, 'vco'), { recursive: true, filter: (src) => !src.includes('__pycache__') });
    fs.appendFileSync(path.join(d, 'vco/api/main.py'), '\n\n@router.get("/zz-undocumented")\ndef zz_undocumented() -> dict:\n    return {}\n');
    fs.appendFileSync(path.join(d, 'vco/worker/main.py'), '\n\ndef _zz_fail(db, job):\n    transition(db, job, "failed", error_code="zz.not_registered")\n');
    fs.appendFileSync(path.join(d, 'vco/worker/human.py'), '\n\ndef _zz_emit(db, job, name):\n    emit(db, job, name, {})\n');
    const code = loadCode({ codeRoot: d, env: { PYTHONDONTWRITEBYTECODE: '1' } });
    const r = checkCoverage({ code, contractEvents: contractEvents(ROOT), docs: readDocs({ root: ROOT, index: false }), exists: (f) => fs.existsSync(path.join(ROOT, f)), staged: null });
    const text = messages(r);
    expect(r.ok).toBe(false);
    expect(text).toContain('GET /zz-undocumented');
    expect(text).toMatch(/worker\/main\.py:\d+.*zz\.not_registered/);
    expect(text).toMatch(/worker\/human\.py:\d+.*认不出/);
  });

  it('示例复核：采集有出错的记录、或搜到秘密原值：退出码 2（不当作合格，不核对；R10 审查低-5）', () => {
    const routes = loadCode().routes_all;
    const good = { test: 'tests/test_a.py::test_x', method: 'GET', template: '/api/v1/auth/rules', path: '/api/v1/auth/rules', query: {}, request: null, status: 200, stream: false, response: {} };
    for (const [rows, summary, want] of [
      [[good, { test: 'tests/test_a.py::test_y', capture_error: '记录时出错' }], { records: 1, capture_errors: 1, secrets_checked: 3, secrets_found_in_output: 0 }, '采集出错 1 条'],
      [[good], { records: 1, capture_errors: 0, secrets_checked: 3, secrets_found_in_output: 1 }, '秘密原值'],
    ]) {
      const d = tmpDir('采集出错');
      fs.writeFileSync(path.join(d, 'routes.json'), JSON.stringify(routes));
      fs.writeFileSync(path.join(d, 'capture-raw.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
      fs.writeFileSync(path.join(d, 'capture-summary.json'), JSON.stringify(summary));
      const r = spawnSync(process.execPath, [SCRIPT, 'examples', d], { encoding: 'utf8', env: ENV });
      expect(r.status, `${r.stdout}${r.stderr}`).toBe(2);
      expect(r.stderr).toContain('采集结果不能用');
      expect(r.stderr).toContain(want);
      expect(r.stdout).not.toContain('结果：');
    }
  }, 60_000);

  it('R10 独立审查实测放过的改法，在复制出来的代码上逐个改：都判不合格', () => {
    const d = tmpDir('复制的代码 2');
    fs.cpSync(path.join(ROOT, 'services/backend/vco'), path.join(d, 'vco'), { recursive: true, filter: (src) => !src.includes('__pycache__') });
    const change = (rel, from, to) => {
      const f = path.join(d, 'vco', rel);
      const text = fs.readFileSync(f, 'utf8');
      expect(text.split(from).length - 1, `${rel} 里应恰好有一处 ${from}`).toBe(1);
      fs.writeFileSync(f, text.replace(from, to));
    };
    change('worker/ready.py', 'return "configuration.capability_unverified"', 'return "configuration.zz_ready"');
    change('worker/human.py', 'BLOCKING = frozenset({"model.auth_failed",', 'BLOCKING = frozenset({"model.zz_blocking", "model.auth_failed",');
    change('app/profiles.py', 'block_jobs_using_profile(db, user_id, p.id, "configuration.key_missing")', 'block_jobs_using_profile(db, user_id, p.id, "configuration.zz_block")');
    change('api/main.py', 'error_body("request.invalid",', 'error_body("request.zz_body",');
    change('worker/engine.py', 'emit(db, job, "job.warning", {"code": "model.rate_limited",', 'emit(db, job, "job.warning", {"code": "model.zz_warning",');
    change('api/sse.py', 'format_event(cursor, "stream.closed", {"code": "auth.session_expired"})', 'format_event(cursor, "stream.closed", {"code": "auth.zz_closed"})');
    change('api/main.py', '{sep}error={e.code}', '{sep}error={e.message}');
    fs.appendFileSync(path.join(d, 'vco/worker/main.py'), '\n\ndef _zz_attr(job):\n    job.error_code = "zz.attr_unregistered"\n\n\ndef _zz_insert(db):\n    db.execute(insert(JobEvent))\n');
    fs.appendFileSync(path.join(d, 'vco/api/sse.py'), '\n\ndef _zz_raw():\n    yield "event: zz.raw\\n\\n"\n');
    fs.appendFileSync(path.join(d, 'vco/worker/audio.py'), '\n\ndef _zz_pkg(db, job):\n    from vco import app as _A\n\n    _A.jobs.emit(db, job, "zz.via_package", {})\n');
    const code = loadCode({ codeRoot: d, env: { PYTHONDONTWRITEBYTECODE: '1' } });
    const r = checkCoverage({ code, contractEvents: contractEvents(ROOT), docs: readDocs({ root: ROOT, index: false }), exists: (f) => fs.existsSync(path.join(ROOT, f)), staged: null });
    const text = messages(r);
    expect(r.ok).toBe(false);
    for (const want of [
      /worker\/ready\.py:\d+.*configuration\.zz_ready.*profile_ready/,
      /worker\/human\.py:\d+.*model\.zz_blocking.*BLOCKING/,
      /app\/profiles\.py:\d+.*configuration\.zz_block/,
      /api\/main\.py:\d+.*request\.zz_body/,
      /worker\/engine\.py:\d+.*model\.zz_warning/,
      /api\/sse\.py:\d+.*auth\.zz_closed/,
      /api\/main\.py:\d+.*google_callback.*e\.message/,
      /worker\/main\.py:\d+.*zz\.attr_unregistered/,
      /worker\/main\.py:\d+.*事件表/,
      /api\/sse\.py:\d+.*event: 行/,
      /zz\.via_package/,
    ])
      expect(text).toMatch(want);
  });
});

// ---------------- 示例复核（T2） ----------------

const EX_DOCS = {
  api: [
    '## 二、登录',
    '#### `GET /auth/rules` 规则',
    '- **示例**（模拟环境，`tests/test_a.py::test_rules`）：',
    '  `{"mail_available": true, "password_min_len": 6, "pattern": "^[\\\\x21-\\\\x7e]+$"}`',
    '- **变更记录**：x',
    '#### `POST /auth/login` 登录',
    '- **示例**（模拟环境，`tests/test_a.py::test_login[参数化]`，这一次是第二次）：请求 `{"email": "user1@example.com", "password": "<占位>"}` → 200 `{"user": {"id": "usr_示例1", "must_change_password": false, "created_at": "…", …}}`；错误示例（`auth.bad_credentials`、`request.invalid`：缺 `email`、`password`）见 `examples/auth.json`；`auth.login_locked` 示例库里没有。',
    '#### `GET /jobs` 列表',
    '- **示例**（模拟环境，`tests/test_j.py::test_list`）：',
    '  `GET /jobs?limit=2&cursor=job_示例1` → 200 `{"items": [{"id": "job_示例2", "status": "cancelled", "sha256": "d21845ef…", …}, …（共 3 项，只列 2 项）], "next_cursor": null, "empty": [], "meta": {…同上…}}`。',
    '  新建时回答的任务信息和 `GET /jobs/{job_id}` 的示例同样。',
    '#### `GET /jobs/{job_id}/events` 推送',
    '- **示例**（模拟环境）：推送内容示例库不记录（`tests/test_j.py::test_sse` 只记了 200）；错误示例（`not_found`）见 `examples/jobs.json`。',
    '#### `POST /jobs/{job_id}/audio-chunks` 旧的',
    '- **示例**（模拟环境）：成功示例暂无（这个接口不会成功）；错误示例（`audio.not_accepting`）见 `examples/jobs.json`。',
    '#### `DELETE /me/identities/{identity_id}` 解除',
    '- **示例**（模拟环境，`tests/test_m.py::test_unlink`）：→ 200，回答是账户信息，`identities` 只剩 `[{"provider": "email"}]`；示例库里没有错误示例。',
    '#### `GET /library/{item_id}/export` 导出',
    '- **示例**（模拟环境，`tests/test_l.py::test_export`）：查询 `?format=srt&lang=zh` → 200 `{"complete": false, "content": "1\\n…"}`（这里 `x` 为 `y`，不核对）；错误示例见 `examples/library.json`。',
    '#### `POST /watch-progress` 看到哪里',
    '- **示例**（模拟环境，`tests/test_w.py::test_watch`）：请求 `{"position_ms": 5}` → 204。',
    '#### `GET /dev/captcha-answer` 答案',
    '- **示例**（模拟环境，`tests/test_d.py::test_dev`）：查询 `captcha_id=cap_示例1` → 200 `{"answer": "<占位>"}`；正式环境的 404 示例见 `examples/dev.json`。',
    '#### `POST /admin/release/upload` 上传',
    '- **示例**（模拟环境，`tests/test_r.py::test_upload`）：请求体 984 字节的 zip → 200 改后的价格表（同 `GET /admin/prices` 的价格表部分）；错误示例（`admin.release_invalid`：`no_key`、`request.too_large` 等）见 `examples/admin.json`。',
    '',
  ].join('\n'),
  ops: [
    '#### `GET /admin/ops` 运行状态',
    '- **示例**（模拟环境，`tests/test_o.py::test_ops`）：→ 200，字段同上，另有 `"siblings": [ … 1 项 ]`、`"total": 2`、`"rates": {"USD": 1, …}`；错误示例（`admin.forbidden`：没有菜单、`admin.session_expired` 等）见 `examples/admin.json`。',
    '',
  ].join('\n'),
  errors: [
    '## 一、接口出错时的回答格式',
    '```json',
    '{"code": "auth.bad_credentials", "retryable": false, "request_id": "5d161d5078884342", "details": {}}',
    '```',
    '（模拟环境；来自测试 `tests/test_a.py::test_login[参数化]`，接口 `POST /auth/login`，状态码 401；示例库 [`examples/auth.json`](examples/auth.json)。）',
    '## 三、普通错误码（2 个）',
    '| 错误码 | HTTP | 示例 |',
    '| --- | --- | --- |',
    '| `auth.bad_credentials` | 401 | `auth.json` · `POST /auth/login` |',
    '| `auth.login_locked` | 429 | — |',
    '## 四、管理后台错误码（1 个）',
    '| 错误码 | HTTP | 示例（都在 `admin.json`） |',
    '| --- | --- | --- |',
    '| `admin.forbidden` | 403 | `GET /admin/ops` |',
    '## 五、任务错误码（0 个）',
    '',
  ].join('\n'),
};

const row = (test, op, status, extra = {}) => {
  const [method, template] = op.split(' ');
  return { test, method, template, path: template, query: {}, request: null, status, stream: false, response: null, ...extra };
};
const EX_ROWS = [
  row('tests/test_a.py::test_rules', 'GET /api/v1/auth/rules', 200, { response: { mail_available: true, password_min_len: 8, pattern: '^[\\x21-\\x7e]+$', more: 1 } }),
  row('tests/test_a.py::test_login[参数化]', 'POST /api/v1/auth/login', 200, { request: { email: 'user1@example.com', password: '<占位>', captcha_id: 'cap_示例2' }, response: { user: { id: 'usr_示例9', must_change_password: false, created_at: '2026-11-23T01:02:03Z', email: 'user1@example.com' } } }),
  row('tests/test_a.py::test_login[参数化]', 'POST /api/v1/auth/login', 401, { request: { email: 'x' }, response: { code: 'auth.bad_credentials', retryable: false, request_id: 'aaaabbbbccccdddd', details: {}, message: 'auth.bad_credentials' } }),
  row('tests/test_j.py::test_list', 'GET /api/v1/jobs', 200, { query: { limit: '2', cursor: 'job_示例1' }, response: { items: [{ id: 'job_示例7', status: 'cancelled', sha256: 'd21845efaa', mode: 'x' }, { id: 'job_示例8', status: 'failed' }, { id: 'job_示例9', status: 'failed' }], next_cursor: null, empty: [], meta: { a: 1 } } }),
  row('tests/test_j.py::test_sse', 'GET /api/v1/jobs/{job_id}/events', 200, { stream: true }),
  row('tests/test_m.py::test_unlink', 'DELETE /api/v1/me/identities/{identity_id}', 200, { response: { id: 'usr_示例1', identities: [{ id: 'idn_示例2', provider: 'email' }] } }),
  row('tests/test_l.py::test_export', 'GET /api/v1/library/{item_id}/export', 200, { query: { format: 'srt', lang: 'zh' }, response: { complete: false, content: '1\n00:00:00,000' } }),
  row('tests/test_w.py::test_watch', 'POST /api/v1/watch-progress', 204, { request: { position_ms: 5, video_id: 'vid_示例1' } }),
  row('tests/test_d.py::test_dev', 'GET /api/v1/dev/captcha-answer', 200, { query: { captcha_id: 'cap_示例1' }, response: { answer: '<占位>' } }),
  row('tests/test_r.py::test_upload', 'POST /api/v1/admin/release/upload', 200, { request: { 类型: 'application/zip', 大小: 984 }, response: { current_version: '0.2.0' } }),
  row('tests/test_o.py::test_ops', 'GET /api/v1/admin/ops', 200, { response: { siblings: [{ a: 1 }], total: 3, rates: { USD: 1, CNY: 7 }, other: 3 } }),
];

const ok = (extra = {}) => ({ 成功: { 状态码: 200, 请求: null, 回答: {}, ...extra }, 错误: {} });
const EX_LIB = {
  'auth.json': { 'GET /api/v1/auth/rules': ok(), 'POST /api/v1/auth/login': { ...ok(), 错误: { 'auth.bad_credentials': {}, 'request.invalid': {} } } },
  'jobs.json': {
    'GET /api/v1/jobs': ok(),
    'GET /api/v1/jobs/{job_id}/events': { 成功: { 状态码: 200, 推送: true }, 错误: { not_found: {} } },
    'POST /api/v1/jobs/{job_id}/audio-chunks': { 成功: null, 错误: { 'audio.not_accepting': {} } },
  },
  'me.json': { 'DELETE /api/v1/me/identities/{identity_id}': ok() },
  'library.json': { 'GET /api/v1/library/{item_id}/export': { ...ok(), 错误: { not_found: {} } } },
  'watch-progress.json': { 'POST /api/v1/watch-progress': ok({ 状态码: 204 }) },
  'dev.json': { 'GET /api/v1/dev/captcha-answer': { ...ok(), 错误: { 'HTTP 404': {} } } },
  'admin.json': {
    'GET /api/v1/admin/ops': { ...ok(), 错误: { 'admin.forbidden': {}, 'admin.session_expired': {} } },
    'POST /api/v1/admin/release/upload': { ...ok(), 错误: { 'admin.release_invalid': {}, 'request.too_large': {} } },
  },
};

/** 登记过的错误码（正式运行时取自后端代码）：用来分清错误示例列表里哪些是码、哪些是说明里提到的字段名 */
const EX_CODES = new Set(['auth.bad_credentials', 'auth.login_locked', 'request.invalid', 'request.too_large', 'not_found', 'audio.not_accepting', 'admin.forbidden', 'admin.session_expired', 'admin.release_invalid', 'auth.other']);
function exCheck({ docs = (d) => d, rows = (r) => r, lib = (l) => l, old = null, partial = false } = {}) {
  const newLib = lib(clone(EX_LIB));
  return checkExamples({ docs: docs({ ...DOCS, ...EX_DOCS }), rows: rows(clone(EX_ROWS)), newLib, oldLib: old ? old(clone(EX_LIB)) : clone(newLib), partial, knownCodes: EX_CODES });
}
const exMessages = (r) => r.problems.map((p) => `${p.where} · ${p.message}`).join('\n');
const setRow = (test, status, fn) => (rows) => rows.map((r) => (r.test === test && r.status === status ? (fn(r), r) : r));

describe('示例复核：判断规则（固定的输入，不起后端）', () => {
  it('全部对得上：合格（时间、编号、数字不比；省略写法、字段片段、查询参数、跳转说明都认得出）', () => {
    const r = exCheck();
    expect(r.problems, exMessages(r)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.summary).toMatchObject({ examples: 11, checked: 9, stream: 1, none: 1, errorLists: 6, tableRefs: 3 });
    expect(renderExamples(r).trim().split('\n').pop()).toContain('合格');
  });

  it('引用的测试没了（改名或删了）：不合格', () => {
    const r = exCheck({ rows: (rs) => rs.filter((x) => x.test !== 'tests/test_m.py::test_unlink') });
    expect(r.ok).toBe(false);
    expect(exMessages(r)).toMatch(/api\.md:\d+.*test_unlink/);
  });

  it('只采集了部分测试（--partial）：没采集到的测试列为未核对，不算不合格；错误示例和示例库对比也不核对', () => {
    const r = exCheck({ rows: (rs) => rs.filter((x) => x.test !== 'tests/test_m.py::test_unlink'), lib: () => ({}), partial: true });
    expect(r.problems, exMessages(r)).toEqual([]);
    expect(r.unchecked.join('\n')).toContain('test_unlink');
  });

  it('示例里的字段已经没有了（请求、回答、片段）：不合格', () => {
    expect(exCheck({ rows: setRow('tests/test_a.py::test_login[参数化]', 200, (x) => delete x.response.user.must_change_password) }).ok).toBe(false);
    expect(exCheck({ rows: setRow('tests/test_a.py::test_login[参数化]', 200, (x) => delete x.request.email) }).ok).toBe(false);
    expect(exCheck({ rows: setRow('tests/test_o.py::test_ops', 200, (x) => delete x.response.siblings) }).ok).toBe(false);
    expect(exCheck({ rows: setRow('tests/test_a.py::test_rules', 200, (x) => delete x.response.pattern) }).ok).toBe(false);
  });

  it('固定的值变了（真假、状态文字、空值、错误码、空列表）：不合格', () => {
    expect(exMessages(exCheck({ rows: setRow('tests/test_a.py::test_login[参数化]', 200, (x) => (x.response.user.must_change_password = true)) }))).toContain('must_change_password');
    expect(exCheck({ rows: setRow('tests/test_j.py::test_list', 200, (x) => (x.response.items[0].status = 'failed')) }).ok).toBe(false);
    expect(exCheck({ rows: setRow('tests/test_j.py::test_list', 200, (x) => (x.response.next_cursor = 'job_示例3')) }).ok).toBe(false);
    expect(exCheck({ rows: setRow('tests/test_j.py::test_list', 200, (x) => (x.response.empty = [1])) }).ok).toBe(false);
    expect(exCheck({ rows: setRow('tests/test_a.py::test_login[参数化]', 401, (x) => (x.response.code = 'auth.other')) }).ok).toBe(false);
    expect(exCheck({ rows: setRow('tests/test_m.py::test_unlink', 200, (x) => (x.response.identities[0].provider = 'google')) }).ok).toBe(false);
    expect(exCheck({ rows: setRow('tests/test_a.py::test_rules', 200, (x) => (x.response.pattern = '^.+$')) }).ok).toBe(false);
  });

  it('时间、编号、请求编号、数字、省略号后面的值变了：照样合格', () => {
    const r = exCheck({
      rows: (rs) =>
        setRow('tests/test_j.py::test_list', 200, (x) => {
          x.response.items[0].id = 'job_示例99';
          x.response.items[0].sha256 = 'ffff';
        })(setRow('tests/test_a.py::test_login[参数化]', 401, (x) => (x.response.request_id = 'ffffffffffffffff'))(setRow('tests/test_a.py::test_rules', 200, (x) => (x.response.password_min_len = 99))(rs))),
    });
    expect(r.problems, exMessages(r)).toEqual([]);
  });

  it('数字变成别的类型（如变成空值）：不合格', () => {
    expect(exCheck({ rows: setRow('tests/test_a.py::test_rules', 200, (x) => (x.response.password_min_len = null)) }).ok).toBe(false);
  });

  it('状态码对不上；没写状态码的要求是 2xx：不合格', () => {
    expect(exMessages(exCheck({ rows: setRow('tests/test_w.py::test_watch', 204, (x) => (x.status = 200)) }))).toContain('204');
    expect(exCheck({ rows: setRow('tests/test_a.py::test_rules', 200, (x) => (x.status = 404)) }).ok).toBe(false);
  });

  it('查询参数的名字对不上（查询、带查询的地址）：不合格', () => {
    expect(exCheck({ rows: setRow('tests/test_l.py::test_export', 200, (x) => (x.query = { format: 'srt' })) }).ok).toBe(false);
    expect(exCheck({ rows: setRow('tests/test_j.py::test_list', 200, (x) => (x.query = { limit: '2' })) }).ok).toBe(false);
    expect(exCheck({ rows: setRow('tests/test_d.py::test_dev', 200, (x) => (x.query = {})) }).ok).toBe(false);
  });

  it('带查询的地址写的接口和标题不一致：不合格', () => {
    expect(exCheck({ docs: (d) => ({ ...d, api: d.api.replace('`GET /jobs?limit', '`GET /jobs/x?limit') }) }).ok).toBe(false);
  });

  it('写“暂无”但现在有成功示例；写“不记录”但不是推送：不合格', () => {
    expect(exCheck({ lib: (l) => ((l['jobs.json']['POST /api/v1/jobs/{job_id}/audio-chunks'].成功 = { 状态码: 200 }), l) }).ok).toBe(false);
    expect(exCheck({ lib: (l) => ((l['jobs.json']['GET /api/v1/jobs/{job_id}/events'].成功 = { 状态码: 200, 回答: {} }), l) }).ok).toBe(false);
  });

  it('列出的错误示例现在没有了；分组文件名不对；“示例库里没有”的现在有了；“没有错误示例”的现在有了：不合格', () => {
    expect(exMessages(exCheck({ lib: (l) => (delete l['auth.json']['POST /api/v1/auth/login'].错误['request.invalid'], l) }))).toContain('request.invalid');
    expect(exCheck({ docs: (d) => ({ ...d, api: d.api.replace('见 `examples/auth.json`；', '见 `examples/me.json`；') }) }).ok).toBe(false);
    expect(exCheck({ lib: (l) => ((l['auth.json']['POST /api/v1/auth/login'].错误['auth.login_locked'] = {}), l) }).ok).toBe(false);
    expect(exCheck({ lib: (l) => ((l['me.json']['DELETE /api/v1/me/identities/{identity_id}'].错误.not_found = {}), l) }).ok).toBe(false);
    expect(exCheck({ lib: (l) => (delete l['dev.json']['GET /api/v1/dev/captcha-answer'].错误['HTTP 404'], l) }).ok).toBe(false);
    expect(exCheck({ lib: (l) => ((l['library.json']['GET /api/v1/library/{item_id}/export'].错误 = {}), l) }).ok).toBe(false);
  });

  it('错误示例列表里认不出的项：不合格', () => {
    expect(exCheck({ docs: (d) => ({ ...d, api: d.api.replace('错误示例（`not_found`）', '错误示例（没有码的说明）') }) }).ok).toBe(false);
  });

  it('errors.md：第一节示例对不上、表格指向的示例不在、写“—”的现在有了、分组文件名不对：不合格', () => {
    expect(exCheck({ rows: setRow('tests/test_a.py::test_login[参数化]', 401, (x) => (x.response.retryable = true)) }).ok).toBe(false);
    expect(exMessages(exCheck({ lib: (l) => (delete l['admin.json']['GET /api/v1/admin/ops'].错误['admin.forbidden'], l) }))).toMatch(/errors\.md:\d+.*admin\.forbidden/);
    expect(exCheck({ lib: (l) => ((l['admin.json']['GET /api/v1/admin/ops'].错误['auth.login_locked'] = {}), l) }).ok).toBe(false);
    expect(exCheck({ docs: (d) => ({ ...d, errors: d.errors.replace('`auth.json` · `POST /auth/login`', '`me.json` · `POST /auth/login`') }) }).ok).toBe(false);
    expect(exCheck({ docs: (d) => ({ ...d, errors: d.errors.replace('| 401 | `auth.json` · `POST /auth/login` |', '| 401 | 随便写 |') }) }).ok).toBe(false);
  });

  it('认不出的示例写法、接口没有示例：不合格，写出位置', () => {
    expect(exMessages(exCheck({ docs: (d) => ({ ...d, api: d.api.replace('请求 `{"position_ms": 5}` → 204', '请求 `{"position_ms": 5}` → 两百') }) }))).toMatch(/api\.md:\d+.*认不出/);
    expect(exCheck({ docs: (d) => ({ ...d, api: d.api.replace('新建时回答的任务信息和 `GET /jobs/{job_id}` 的示例同样。', '另一个例子 `{"a": 1}`。') }) }).ok).toBe(false);
    expect(exCheck({ docs: (d) => ({ ...d, api: d.api.replace('- **示例**（模拟环境，`tests/test_w.py::test_watch`）：请求 `{"position_ms": 5}` → 204。', '') }) }).ok).toBe(false);
    expect(exCheck({ docs: (d) => ({ ...d, api: d.api.replace('请求 `{"email"', '请求 `{email"') }) }).ok).toBe(false);
  });

  it('新旧示例库：只有值不同照样合格；有没有成功示例、状态码、字段名、错误码不同都列出来并判不合格', () => {
    const base = (l) => ((l['auth.json']['GET /api/v1/auth/rules'].成功 = { 状态码: 200, 请求: null, 回答: { a: 1, b: { c: [{ d: 1 }] } } }), l);
    expect(diffLibraries(base(clone(EX_LIB)), ((l) => ((l['auth.json']['GET /api/v1/auth/rules'].成功.回答 = { a: 2, b: { c: [{ d: 9 }] } }), l))(base(clone(EX_LIB))))).toEqual([]);
    expect(diffLibraries(base(clone(EX_LIB)), ((l) => (delete l['auth.json']['GET /api/v1/auth/rules'].成功.回答.b.c[0].d, l))(base(clone(EX_LIB)))).join('\n')).toContain('b.c[].d');
    expect(diffLibraries(base(clone(EX_LIB)), ((l) => ((l['auth.json']['GET /api/v1/auth/rules'].成功.状态码 = 201), l))(base(clone(EX_LIB))))).toHaveLength(1);
    expect(diffLibraries(base(clone(EX_LIB)), ((l) => ((l['jobs.json']['POST /api/v1/jobs/{job_id}/audio-chunks'].成功 = { 状态码: 200 }), l))(base(clone(EX_LIB))))).toHaveLength(1);
    expect(diffLibraries(base(clone(EX_LIB)), ((l) => ((l['jobs.json']['GET /api/v1/jobs'].错误.x = {}), l))(base(clone(EX_LIB)))).join('\n')).toContain('x');
    expect(diffLibraries(clone(EX_LIB), ((l) => (delete l['me.json'], l))(clone(EX_LIB)))).toHaveLength(1);
    const r = exCheck({ old: (l) => ((l['jobs.json']['GET /api/v1/jobs'].错误.x = {}), l) });
    expect(r.ok).toBe(false);
    expect(r.libraryDiff.length).toBe(1);
  });

  it('采集是旧代码做的（routes.json 和现在的代码不同）：没能运行', () => {
    const now = [{ method: 'GET', path: '/api/v1/a', in_schema: true }];
    expect(() => checkRoutes(now, clone(now))).not.toThrow();
    expect(() => checkRoutes(now, [...now, { method: 'GET', path: '/api/v1/b', in_schema: true }])).toThrow(CheckError);
  });

  it('采集文件夹不完整：退出码 2（不运行后端）', () => {
    const d = tmpDir('采集');
    fs.writeFileSync(path.join(d, 'capture-raw.jsonl'), '');
    const r = spawnSync(process.execPath, [SCRIPT, 'examples', d], { encoding: 'utf8', env: ENV });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/capture-summary\.json|routes\.json/);
  });
});

describe('说明书里的 JSON（省略写法）', () => {
  it('认得出各种省略写法', () => {
    const v = parseDocJson('{"a": [1, …（共 45 行，只列 2 行）], "b": {…同上…}, "c": {…}, "d": [ … 1 项 ], "e": "x…", "f": …, "g": {"h": 1, …}}');
    expect(v.kind).toBe('object');
    expect(matchValue(v, { a: [1, 2, 3], b: { z: 1 }, c: {}, d: [9], e: 'xyz', f: [1], g: { h: 2, i: 3 } })).toEqual([]);
    expect(matchValue(v, { a: [1], b: { z: 1 }, c: {}, d: [9], e: 'xyz', f: 1, g: 'not an object' }).join('\n')).toContain('g');
  });
  // R10 独立审查低-4：不按字段名整类放开，只放开像随机编号的那一段
  it('编号、地址、文件名里像随机编号的一段（含 UUID）不比，其余部分照比；固定的编号、地址、文件名照比', () => {
    const v = parseDocJson(
      '{"video_id": "vid_2mw7rfnfum7abcdefghijk", "id": "computing", "cue_id": "c1", "canonical_url": "https://x/watch?v=2mw7rfnfum7", "download_url": "/api/v1/extension/files/vco-0.3.0.zip", "file_name": "Lecture.2mw7rfnfum7.zh-Hans.partial.srt", "uuid": "550e8400-e29b-41d4-a716-446655440000"}',
    );
    const same = { video_id: 'vid_abcdefghijklmnopqrstuvwx', id: 'computing', cue_id: 'c1', canonical_url: 'https://x/watch?v=u5ji4sstzye', download_url: '/api/v1/extension/files/vco-0.3.0.zip', file_name: 'Lecture.u5ji4sstzye.zh-Hans.partial.srt', uuid: '123e4567-e89b-12d3-a456-426614174000' };
    expect(matchValue(v, same)).toEqual([]);
    for (const [k, changed] of [
      ['id', 'news'],
      ['cue_id', 'c2'],
      ['video_id', 'job_abcdefghijklmnopqrstuvwx'],
      ['canonical_url', 'https://y/watch?v=u5ji4sstzye'],
      ['download_url', '/api/v1/extension/files/vco-0.4.0.zip'],
      ['file_name', 'Lecture.u5ji4sstzye.en.partial.srt'],
      ['uuid', 'not-a-uuid'],
    ])
      expect(matchValue(v, { ...same, [k]: changed }), k).toHaveLength(1);
  });
  it('<占位> 只放开占位那一段；说明书里全是字母的随机编号认不出、逐字比（要写成占位）', () => {
    const v = parseDocJson('{"url": "https://www.youtube.com/watch?v=<视频编号>", "auth": "Bearer <令牌>", "raw": "https://www.youtube.com/watch?v=gnxaijgfnjm"}');
    expect(matchValue(v, { url: 'https://www.youtube.com/watch?v=abc', auth: 'Bearer xyz', raw: 'https://www.youtube.com/watch?v=gnxaijgfnjm' })).toEqual([]);
    expect(matchValue(v, { url: 'https://x.com/watch?v=abc', auth: 'Basic xyz', raw: 'https://www.youtube.com/watch?v=2vp6nrlnbuj' })).toHaveLength(3);
  });
  it('插件构建编号（dev_build，改了插件就变）不比值；别的纯数字文字照比；类型仍要对', () => {
    const v = parseDocJson('{"dev_build": "09787299", "subject": "2", "code": "abc"}');
    expect(matchValue(v, { dev_build: '60084419', subject: '2', code: 'abc' })).toEqual([]);
    expect(matchValue(v, { dev_build: '60084419', subject: '3', code: 'abc' })).toHaveLength(1);
    expect(matchValue(v, { dev_build: null, subject: '2', code: 'abd' })).toHaveLength(2);
  });
  it('不是合法的写法：报错', () => {
    expect(() => parseDocJson('{"a": 1')).toThrow();
    expect(() => parseDocJson('{a: 1}')).toThrow();
    expect(() => parseDocJson('{"a": 1} 多余')).toThrow();
  });
});
