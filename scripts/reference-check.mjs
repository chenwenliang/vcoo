#!/usr/bin/env node
// 说明书检查（PLAN-028-v2-R10）：说明书和代码对不对得上。用法见 docs/reference/README.md“说明书检查”。
//   node scripts/reference-check.mjs coverage [--index] [--staged <文件…> | --staged -]   覆盖检查（提交前检查会跑）
//   node scripts/reference-check.mjs examples <采集文件夹> [--partial]                    示例复核
// 退出码：0 合格（可能带提醒）；1 不合格；2 检查本身没能运行。拿不准的一律判不合格。
// 后端 Python 默认用 services/backend/.venv/bin/python，可用环境变量 VCO_PYTHON 指定。
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './is-main.mjs';
import { DOC_FILES } from './reference-docs.mjs';
import { CaptureError, build, groupOf } from './reference-examples.mjs';

export { DOC_FILES };

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PY_TOOL = path.join(ROOT, 'scripts/reference_code_py.py');
const BACKEND = 'services/backend';
const EVENTS_SCHEMA = 'packages/contracts/src/events.schema.json';
const EVENT_MAP = 'x-event-map';
/** 检查读的代码和检查自己的程序（另加 modules.md 写到的文件，见 codeInputs）；读的说明书清单在 reference-docs.mjs */
export const CODE_INPUTS = [
  `${BACKEND}/vco/`,
  EVENTS_SCHEMA,
  'scripts/reference-check.mjs',
  'scripts/reference-docs.mjs',
  'scripts/reference_code_py.py',
  'scripts/reference-examples.mjs',
  'scripts/is-main.mjs',
  `${BACKEND}/tests/reference_capture.py`,
];
const PY_TIMEOUT_MS = 60_000;
const API_PREFIX = '/api/v1';
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const API_HEADING = /^#### `([^`]*)`/;
/** errors.md 的节（节标题开头）→ 错误码组 */
const ERROR_SECTIONS = [
  ['## 三、', 'normal', '第三节'],
  ['## 四、', 'admin', '第四节'],
  ['## 五、', 'job', '第五节'],
];
const ERROR_TABLE_HEAD = '错误码';
const COUNT_IN_TITLE = { errors: /（(\d+) 个）/, events: /(\d+) 种/ };
const EVENT_INTRO = '## 一、';
const EVENT_SECTION = '## 二、';
/** 代码里写出错误码的写法 → 必须登记在哪几组 */
const CODE_GROUPS = {
  AppError: ['normal', 'admin'],
  CallError: ['normal'],
  error_body: ['normal', 'admin'],
  'error_code=': ['job'],
  'error=': ['normal', 'admin', 'job'],
  '?error=': ['normal'],
  事件内容: ['normal', 'job'],
  任务码来源: ['job'],
};
const GROUP_NAMES = { normal: '普通', admin: '管理后台', job: '任务' };
/** modules.md 的部分（节标题里的词）→ 代码位置里的文件省略的前缀 */
const MODULE_PARTS = [
  ['后端', `${BACKEND}/vco/`],
  ['共享包', 'packages/contracts/src/'],
  ['插件', 'apps/extension/src/'],
];
const ROOTED = ['apps/', 'packages/', 'services/', 'scripts/', 'tests/'];
const MODULE_LINE = '- **代码位置**';
const MODULE_HEADING = /^### (\d+\.\d+) (.+)$/;
/** 标题里有这几个字的小节不是模块（每部分最后的“对不上的地方与注意事项”），不要求写代码位置 */
const MODULE_NOTES = '对不上的地方';
const MODULE_FILE = /`([^`\s]+\.(?:py|tsx?|mjs))`/g;

/** 检查本身没能运行：退出码 2 */
export class CheckError extends Error {}

// ---------------- 读说明书 ----------------

const git = (root, args, env = process.env) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] });

function readDoc(root, file, index, env) {
  if (index) {
    try {
      return git(root, ['show', `:${file}`], env);
    } catch {
      throw new CheckError(`说明书文件不在这次提交里：${file}`);
    }
  }
  if (!fs.existsSync(path.join(root, file))) throw new CheckError(`说明书文件缺失：${file}`);
  return fs.readFileSync(path.join(root, file), 'utf8');
}

/** 说明书：加 index 时读暂存区那一份（这次真正要提交的），否则读电脑上的文件 */
export function readDocs({ root = ROOT, index = false, env } = {}) {
  return Object.fromEntries(Object.entries(DOC_FILES).map(([k, f]) => [k, readDoc(root, f, index, env)]));
}

/** 说明书检查读的代码：改了没加入这次提交时，提交前检查不让只改说明书的提交过（PLAN-028-v2-R10 第三节第 3 条 3a） */
export function codeInputs({ root = ROOT, index = true, env } = {}) {
  let modules = '';
  try {
    modules = readDoc(root, DOC_FILES.modules, index, env);
  } catch {
    // modules.md 不在：覆盖检查本身会报没能运行
  }
  return [...CODE_INPUTS, ...new Set(moduleFiles(modules).files.map((f) => f.file))];
}

export function contractEvents(root = ROOT) {
  try {
    return Object.keys(JSON.parse(fs.readFileSync(path.join(root, EVENTS_SCHEMA), 'utf8'))[EVENT_MAP] ?? {}).sort();
  } catch (e) {
    throw new CheckError(`读不出事件契约 ${EVENTS_SCHEMA}：${e.message}`);
  }
}

/** 按二级标题分节（代码块里的不算）：[{ title, line, lines: [{ n, text }] }] */
function sections(text) {
  const out = [];
  let fence = false;
  let cur = { title: '', line: 0, lines: [] };
  text.split('\n').forEach((t, i) => {
    if (t.startsWith('```')) fence = !fence;
    if (!fence && t.startsWith('## ')) {
      out.push(cur);
      cur = { title: t, line: i + 1, lines: [] };
    } else cur.lines.push({ n: i + 1, text: t, fence });
  });
  out.push(cur);
  return out;
}

const cells = (row) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
const isSeparator = (row) => /^\|(\s*:?-{3,}:?\s*\|)+\s*$/.test(row.trim());

/** 表格里头一列叫 head 的行：[{ cell, n }] */
function tableRows(lines, head) {
  const rows = [];
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!lines[i].text.trim().startsWith('|') || !isSeparator(lines[i + 1].text) || cells(lines[i].text)[0] !== head) continue;
    for (let j = i + 2; j < lines.length && lines[j].text.trim().startsWith('|'); j++) rows.push({ cell: cells(lines[j].text)[0], cells: cells(lines[j].text), n: lines[j].n });
  }
  return rows;
}

const backticked = (s) => [...s.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
const onlyCode = (cell) => /^`[^`\s]+`$/.test(cell) && cell.slice(1, -1);

export function parseApi(text, file) {
  const ops = [];
  const problems = [];
  let fence = false;
  text.split('\n').forEach((t, i) => {
    if (t.startsWith('```')) fence = !fence;
    const m = !fence && t.match(API_HEADING);
    if (!m) return;
    const [method, p, ...rest] = m[1].split(' ');
    if (!METHODS.includes(method) || !p?.startsWith('/') || rest.length) problems.push({ area: '接口', where: `${file}:${i + 1}`, message: `认不出的接口标题 \`${m[1]}\`（要写成 \`方法 /路径\`，省略 ${API_PREFIX}）` });
    else ops.push({ op: `${method} ${API_PREFIX}${p}`, where: `${file}:${i + 1}` });
  });
  return { ops, problems };
}

export function parseErrors(text, file = DOC_FILES.errors) {
  const secs = sections(text);
  const groups = {};
  const problems = [];
  for (const [prefix, group, name] of ERROR_SECTIONS) {
    const sec = secs.find((s) => s.title.startsWith(prefix));
    if (!sec) {
      problems.push({ area: '错误码', where: file, message: `找不到${name}（标题以“${prefix}”开头，列${GROUP_NAMES[group]}错误码）` });
      continue;
    }
    const count = sec.title.match(COUNT_IN_TITLE.errors);
    const codes = [];
    for (const row of tableRows(sec.lines, ERROR_TABLE_HEAD)) {
      const code = onlyCode(row.cell);
      if (!code) problems.push({ area: '错误码', where: `${file}:${row.n}`, message: `${name}表格里认不出的错误码 ${row.cell}（第一列要写成 \`码\`）` });
      else codes.push({ code, where: `${file}:${row.n}`, cells: row.cells });
    }
    groups[group] = { name, codes, count: count ? Number(count[1]) : null, where: `${file}:${sec.line}` };
  }
  return { groups, problems };
}

export function parseEvents(text, file = DOC_FILES.events) {
  const secs = sections(text);
  const problems = [];
  const intro = secs.find((s) => s.title.startsWith(EVENT_INTRO));
  const sec = secs.find((s) => s.title.startsWith(EVENT_SECTION));
  const names = [];
  let count = null;
  if (!sec) problems.push({ area: '事件', where: file, message: `找不到第二节（标题以“${EVENT_SECTION}”开头，列任务事件）` });
  else {
    const m = sec.title.match(COUNT_IN_TITLE.events);
    count = m ? Number(m[1]) : null;
    for (const l of sec.lines) {
      if (l.fence || !l.text.startsWith('### ')) continue;
      const found = backticked(l.text);
      if (!found.length) problems.push({ area: '事件', where: `${file}:${l.n}`, message: `第二节里认不出的标题“${l.text}”（每个标题写一个或几个 \`事件名\`）` });
      for (const name of found) names.push({ name, where: `${file}:${l.n}` });
    }
  }
  if (!intro) problems.push({ area: '事件', where: file, message: `找不到第一节（标题以“${EVENT_INTRO}”开头，写推送连接上的消息）` });
  // 推送连接上的消息写在第一节的表格里，第一列写成 `event: 名字`
  const introRows = intro ? intro.lines.filter((l) => !l.fence && l.text.startsWith('|')).map((l) => l.text.split('|')[1] ?? '') : [];
  return { names, count, where: sec ? `${file}:${sec.line}` : file, introRows, problems };
}

/** modules.md 每个模块“代码位置”里写到的文件（补上前缀，从仓库根写起） */
export function moduleFiles(text, file = DOC_FILES.modules) {
  const modules = [];
  const files = [];
  const problems = [];
  let part = null;
  let partTitle = '';
  let mod = null;
  let fence = false;
  const headings = [];
  text.split('\n').forEach((t, i) => {
    if (t.startsWith('```')) fence = !fence;
    if (fence) return;
    if (t.startsWith('## ')) {
      partTitle = t;
      part = MODULE_PARTS.find(([word]) => t.includes(word))?.[1] ?? null;
      mod = null;
      return;
    }
    const h = t.match(MODULE_HEADING);
    if (h) {
      mod = { id: h[1], title: h[2], name: `${h[1]} ${h[2]}`, where: `${file}:${i + 1}` };
      if (!h[2].includes(MODULE_NOTES)) headings.push(mod);
      return;
    }
    if (!t.startsWith(MODULE_LINE)) return;
    if (!mod) return problems.push({ area: '模块', where: `${file}:${i + 1}`, message: '“代码位置”不在任何模块（### 编号 名字）下面' });
    if (!modules.includes(mod)) modules.push(mod);
    const found = [...t.matchAll(MODULE_FILE)];
    if (!found.length) problems.push({ area: '模块', where: `${file}:${i + 1}`, message: `${mod.name} 的“代码位置”里认不出文件（写成 \`文件\`，扩展名 .py / .ts / .tsx / .mjs）` });
    for (const [, f] of found) {
      if (f.startsWith('/') || f.split('/').includes('..')) {
        problems.push({ area: '模块', where: `${file}:${i + 1}`, message: `\`${f}\` 不能写成绝对路径或带 ..` });
        continue;
      }
      const rooted = ROOTED.some((r) => f.startsWith(r));
      if (!rooted && part === null) {
        problems.push({ area: '模块', where: `${file}:${i + 1}`, message: `\`${f}\` 认不出属于哪一部分（“${partTitle}”不是 ${MODULE_PARTS.map(([w]) => w).join('、')} 之一；从仓库根写起，或在 scripts/reference-check.mjs 的 MODULE_PARTS 加上这一部分）` });
        continue;
      }
      files.push({ file: rooted ? f : `${part}${f}`, module: mod, where: `${file}:${i + 1}` });
    }
  });
  for (const m of headings) if (!modules.includes(m)) problems.push({ area: '模块', where: m.where, message: `${m.name} 没有“代码位置”一行（${MODULE_LINE}：…；不是模块的小节标题里写“${MODULE_NOTES}”）` });
  return { modules, files, problems };
}

// ---------------- 判断 ----------------

const shortOp = (op) => op.replace(` ${API_PREFIX}/`, ' /');
const at = (x) => `${BACKEND}/vco/${x.file}:${x.line}`;

/**
 * code：reference_code_py.py full 的输出；contractEvents：契约里的事件名；docs：五份说明书的文字；
 * exists(仓库里的路径)：文件在不在；staged：这次提交的文件（给了才做模块提醒）。
 */
export function checkCoverage({ code, contractEvents: contract, docs, exists, staged = null }) {
  const problems = [];
  const reminders = [];
  const add = (area, where, message) => problems.push({ area, where, message });

  // 接口
  const api = parseApi(docs.api, DOC_FILES.api);
  const ops = parseApi(docs.ops, DOC_FILES.ops);
  problems.push(...api.problems, ...ops.problems);
  const docOps = new Map();
  for (const o of [...api.ops, ...ops.ops]) docOps.set(o.op, [...(docOps.get(o.op) ?? []), o.where]);
  const routes = new Set(code.routes);
  for (const r of code.routes) if (!docOps.has(r)) add('接口', `${DOC_FILES.api} / ${DOC_FILES.ops}`, `代码里登记了 \`${shortOp(r)}\`，说明书里没有这个接口的标题`);
  for (const [op, wheres] of docOps) {
    if (!routes.has(op)) add('接口', wheres[0], `说明书写了 \`${shortOp(op)}\`，代码里没有登记这个接口`);
    if (wheres.length > 1) add('接口', wheres.join('、'), `\`${shortOp(op)}\` 写了 ${wheres.length} 次`);
  }

  // 错误码
  const errs = parseErrors(docs.errors);
  problems.push(...errs.problems);
  for (const [group, sec] of Object.entries(errs.groups)) {
    const registered = new Set(code.errors[group]);
    const seen = new Map();
    for (const c of sec.codes) seen.set(c.code, [...(seen.get(c.code) ?? []), c.where]);
    for (const c of code.errors[group]) if (!seen.has(c)) add('错误码', sec.where, `${GROUP_NAMES[group]}错误码 \`${c}\` 在代码里登记了，${sec.name}的表格里没有`);
    for (const [c, wheres] of seen) {
      if (!registered.has(c)) add('错误码', wheres[0], `${sec.name}写了 \`${c}\`，它不是登记的${GROUP_NAMES[group]}错误码`);
      if (wheres.length > 1) add('错误码', wheres.join('、'), `${sec.name}里 \`${c}\` 重复了 ${wheres.length} 次`);
    }
    if (sec.count === null) add('错误码', sec.where, `${sec.name}标题里没写数量（写成“（N 个）”）`);
    else if (sec.count !== seen.size) add('错误码', sec.where, `${sec.name}标题写 ${sec.count} 个，表格里有 ${seen.size} 个`);
  }
  const allRegistered = new Set(Object.values(code.errors).flat());
  const unregistered = new Map((code.known_unregistered ?? []).map((k) => [`${k.form} ${k.code}`, { ...k, seen: false }]));
  for (const c of code.codes) {
    const groups = CODE_GROUPS[c.form];
    const known = unregistered.get(`${c.form} ${c.code}`);
    if (!groups) add('错误码', at(c), `认不出的写法 ${c.form}`);
    else if (known && !allRegistered.has(c.code)) known.seen = true;
    else if (!groups.some((g) => code.errors[g].includes(c.code))) add('错误码', at(c), `代码里写了 ${c.form}“${c.code}”${c.via ? `（${c.via}）` : ''}，它没有登记在${groups.map((g) => GROUP_NAMES[g]).join('或')}错误码里`);
  }
  for (const k of unregistered.values()) {
    if (allRegistered.has(k.code)) add('错误码', `${BACKEND}/vco/`, `已知未登记的 ${k.form}“${k.code}”现在已登记：从 scripts/reference_code_py.py 的 KNOWN_UNREGISTERED_CODES 里删掉`);
    else if (!k.seen) add('错误码', `${BACKEND}/vco/`, `已知未登记的 ${k.form}“${k.code}”在代码里找不到了：从 KNOWN_UNREGISTERED_CODES 里删掉`);
    else reminders.push(`已知未登记的错误码 ${k.form}“${k.code}”：${k.note}`);
  }
  for (const v of code.variable_codes.filter((x) => !x.known)) add('错误码', at(v), `${v.form} 用变量传错误码（${v.function} 里的 \`${v.expr}\`），不在已知清单里${v.note ? `（${v.note}）` : ''}：核实码从哪里来、确认都已登记后，加进 scripts/reference_code_py.py 的 KNOWN_VARIABLE_CODES`);
  for (const k of code.known_codes_missing) add('错误码', `${BACKEND}/vco/${k.file}`, `已知清单里的 ${k.form}（${k.function} 里的 \`${k.expr}\`）在代码里找不到了：从 KNOWN_VARIABLE_CODES 里删掉`);

  // 事件
  const ev = parseEvents(docs.events);
  problems.push(...ev.problems);
  const docEvents = new Map();
  for (const e of ev.names) docEvents.set(e.name, [...(docEvents.get(e.name) ?? []), e.where]);
  const fromCode = new Map();
  for (const e of code.events) if (!fromCode.has(e.name)) fromCode.set(e.name, at(e));
  for (const name of contract) if (!fromCode.has(name)) fromCode.set(name, EVENTS_SCHEMA);
  for (const [name, where] of fromCode) if (!docEvents.has(name)) add('事件', where, `发出（或契约里有）事件 \`${name}\`，${DOC_FILES.events} 第二节没有写`);
  for (const [name, wheres] of docEvents) {
    if (!fromCode.has(name)) add('事件', wheres[0], `第二节写了 \`${name}\`，代码和契约里都没有`);
    if (wheres.length > 1) add('事件', wheres.join('、'), `第二节里 \`${name}\` 写了 ${wheres.length} 次`);
  }
  if (ev.count === null && ev.names.length) add('事件', ev.where, '第二节标题里没写数量（写成“N 种”）');
  else if (ev.count !== null && ev.count !== docEvents.size) add('事件', ev.where, `第二节标题写 ${ev.count} 种，标题里有 ${docEvents.size} 种`);
  const stream = new Map();
  for (const s of code.stream_names) if (!fromCode.has(s.name) && !stream.has(s.name)) stream.set(s.name, at(s));
  for (const [name, where] of stream) {
    if (!ev.introRows.some((cell) => cell.includes(`\`event: ${name}\``))) add('事件', where, `推送连接发出消息 \`${name}\`，${DOC_FILES.events} 第一节的表格里没有写（第一列写成 \`event: ${name}\`）`);
  }
  for (const v of code.variable_events.filter((x) => !x.known)) add('事件', at(v), `${v.form} 的名字是变量（${v.function} 里的 \`${v.expr}\`），不在已知清单里${v.note ? `（${v.note}）` : ''}：核实发的是哪些事件后，加进 scripts/reference_code_py.py 的 KNOWN_VARIABLE_EVENTS`);
  for (const k of code.known_events_missing) add('事件', `${BACKEND}/vco/${k.file}`, `已知清单里的 ${k.form}（${k.function} 里的 \`${k.expr}\`）在代码里找不到了：从 KNOWN_VARIABLE_EVENTS 里删掉`);
  for (const p of code.problems) add('扫描代码', at(p), p.message);

  // 模块
  const mods = moduleFiles(docs.modules);
  problems.push(...mods.problems);
  for (const f of mods.files) if (!exists(f.file)) add('模块', f.where, `${f.module.name} 的代码位置写了 \`${f.file}\`，这个文件不存在（说明书过时）`);
  if (staged && !staged.includes(DOC_FILES.modules)) {
    const byFile = new Map();
    for (const f of mods.files) byFile.set(f.file, [...new Set([...(byFile.get(f.file) ?? []), f.module.name])]);
    for (const s of staged) if (byFile.has(s)) reminders.push(`改了 ${s}（属于 ${byFile.get(s).join('、')}），这次没有改 ${DOC_FILES.modules}：看一下要不要同步模块说明书`);
  }

  const summary = {
    routes: code.routes.length,
    docRoutes: docOps.size,
    errors: Object.fromEntries(Object.keys(GROUP_NAMES).map((g) => [g, code.errors[g].length])),
    literalCodes: code.codes.length,
    variableCodes: code.variable_codes.length,
    events: fromCode.size,
    streamMessages: stream.size,
    modules: mods.modules.length,
    moduleFiles: new Set(mods.files.map((f) => f.file)).size,
  };
  return { ok: problems.length === 0, problems, reminders, summary };
}

export function renderCoverage({ ok, problems, reminders, summary: s }) {
  const out = [];
  for (const p of problems) out.push(`不合格 · ${p.area} · ${p.where}：${p.message}`);
  for (const r of reminders) out.push(`提醒（不影响结果） · ${r}`);
  if (out.length) out.push('');
  out.push(
    '说明书覆盖检查 · 汇总',
    `  接口：代码 ${s.routes} 个，说明书 ${s.docRoutes} 个`,
    `  错误码：普通 ${s.errors.normal}、管理后台 ${s.errors.admin}、任务 ${s.errors.job}；代码里写出的 ${s.literalCodes} 处，用变量传的 ${s.variableCodes} 处`,
    `  事件：${s.events} 种，推送连接的消息 ${s.streamMessages} 种`,
    `  模块：${s.modules} 个，写到的文件 ${s.moduleFiles} 个`,
    ok ? `结果：合格${reminders.length ? `（提醒 ${reminders.length} 条）` : ''}` : `结果：不合格（${problems.length} 项，见上面）`,
  );
  return `${out.join('\n')}\n`;
}

// ---------------- 示例复核：说明书里的 JSON ----------------

const ELLIPSIS = '…';
/** 这些字符串不比值：时间、长的十六进制编号、省略、示例编号、邮箱占位（数字一律不比，只要求还是数字） */
const NOT_COMPARED = [new RegExp(ELLIPSIS), /_示例\d+/, /@example\.com/, /^\d{4}-\d{2}(?:-\d{2})?(?:[T ]|$)/, /^[0-9a-f]{16,}$/];
/** 字段名是这些的不比值：插件构建编号（按插件源码算出，改了插件就变） */
const NOT_COMPARED_KEY = /^dev_build$/;
/**
 * 说明书写的文字里会变的一段，其余部分照比：
 * - `<占位>`：实际在这个位置有任意文字；
 * - 像随机编号的一段：UUID，或 8 个字以上、字母和数字都有的一串（测试每次随机生成编号，编号、地址、导出的文件名里带着它），实际在这个位置也是一串字母数字。
 *   按说明书一侧认（随机生成的编号有时恰好全是字母）：说明书里全是字母的随机编号认不出、会判对不上，写成 `<视频编号>` 这种占位。
 */
const VARIABLE_PART = /<[^<>]+>|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|(?<![A-Za-z0-9])(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{8,}(?![A-Za-z0-9])/gi;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 说明书写的文字带会变的一段时，换成能配上它的规则；不带时返回 null（逐字比） */
function textPattern(doc) {
  let src = '';
  let last = 0;
  for (const m of doc.matchAll(VARIABLE_PART)) {
    const any = m[0].startsWith('<') ? '[\\s\\S]+' : m[0].includes('-') ? '[0-9A-Fa-f-]{36}' : '[A-Za-z0-9]+';
    src += escapeRe(doc.slice(last, m.index)) + any;
    last = m.index + m[0].length;
  }
  return last ? new RegExp(`^${src}${escapeRe(doc.slice(last))}$`) : null;
}

/**
 * 说明书里写的 JSON，允许省略：“…”（可带“（共 N 项…）”或几个字的说明）表示后面还有，`{…}`、`{…同上…}` 表示任意对象，
 * 值的位置写 … 表示任意值。结果：{ kind: object|array|string|number|boolean|null|any, … }
 */
export function parseDocJson(text) {
  let i = 0;
  const fail = (what) => {
    throw new Error(`第 ${i + 1} 个字附近${what}`);
  };
  const ws = () => {
    while (i < text.length && /\s/.test(text[i])) i++;
  };
  const note = () => {
    i += ELLIPSIS.length;
    ws();
    if (text[i] === '（') {
      const end = text.indexOf('）', i);
      if (end < 0) fail('“（”没有配对的“）”');
      i = end + 1;
    } else while (i < text.length && !',]}'.includes(text[i])) i++;
  };
  const string = () => {
    const m = text.slice(i).match(/^"(?:[^"\\]|\\.)*"/);
    if (!m) fail('不是合法的字符串');
    i += m[0].length;
    return JSON.parse(m[0]);
  };
  const value = () => {
    ws();
    const c = text[i];
    if (c === '{') {
      i++;
      const fields = [];
      let more = false;
      ws();
      if (text[i] === '}') return i++, { kind: 'object', fields, more };
      for (;;) {
        ws();
        if (text.startsWith(ELLIPSIS, i)) {
          note();
          more = true;
        } else {
          if (text[i] !== '"') fail('要写字段名（带双引号）');
          const k = string();
          ws();
          if (text[i] !== ':') fail('字段名后面要有“:”');
          i++;
          fields.push([k, value()]);
        }
        ws();
        if (text[i] === ',') i++;
        else if (text[i] === '}') return i++, { kind: 'object', fields, more };
        else fail('要写“,”或“}”');
      }
    }
    if (c === '[') {
      i++;
      const items = [];
      let more = false;
      ws();
      if (text[i] === ']') return i++, { kind: 'array', items, more };
      for (;;) {
        ws();
        if (text.startsWith(ELLIPSIS, i)) {
          note();
          more = true;
        } else items.push(value());
        ws();
        if (text[i] === ',') i++;
        else if (text[i] === ']') return i++, { kind: 'array', items, more };
        else fail('要写“,”或“]”');
      }
    }
    if (text.startsWith(ELLIPSIS, i)) return note(), { kind: 'any' };
    if (c === '"') return { kind: 'string', value: string() };
    const lit = text.slice(i).match(/^(true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/);
    if (!lit) fail('认不出这个值');
    i += lit[0].length;
    const v = JSON.parse(lit[0]);
    return v === null ? { kind: 'null' } : { kind: typeof v, value: v };
  };
  const out = value();
  ws();
  if (i < text.length) fail('后面还有多余的内容');
  return out;
}

const typeName = (v) => (v === null ? 'null' : Array.isArray(v) ? '列表' : typeof v === 'object' ? '对象' : typeof v);
const show = (v) => JSON.stringify(v).slice(0, 60);

/** 说明书写的值和实际记录比：写出来的字段都要有，固定的值要相同。返回对不上的地方（空列表 = 对得上） */
export function matchValue(doc, actual, at = '$', key = '') {
  switch (doc.kind) {
    case 'any':
      return [];
    case 'object': {
      if (typeName(actual) !== '对象') return [`${at} 说明书是对象，实际是 ${typeName(actual)}`];
      if (!doc.fields.length && !doc.more && Object.keys(actual).length) return [`${at} 说明书是 {}，实际有 ${Object.keys(actual).length} 个字段`];
      return doc.fields.flatMap(([k, v]) => (k in actual ? matchValue(v, actual[k], `${at}.${k}`, k) : [`${at}.${k} 没有了`]));
    }
    case 'array': {
      if (!Array.isArray(actual)) return [`${at} 说明书是列表，实际是 ${typeName(actual)}`];
      if (!doc.items.length && !doc.more && actual.length) return [`${at} 说明书是 []，实际有 ${actual.length} 项`];
      return doc.items.flatMap((v, i) => (i < actual.length ? matchValue(v, actual[i], `${at}[${i}]`, key) : [`${at}[${i}] 没有了`]));
    }
    case 'string':
      if (typeof actual !== 'string') return [`${at} 说明书是文字，实际是 ${typeName(actual)}`];
      if (NOT_COMPARED_KEY.test(key) || NOT_COMPARED.some((re) => re.test(doc.value))) return [];
      return (textPattern(doc.value)?.test(actual) ?? actual === doc.value) ? [] : [`${at} 说明书写 ${show(doc.value)}，实际是 ${show(actual)}`];
    case 'number':
      return typeof actual === 'number' ? [] : [`${at} 说明书是数字，实际是 ${typeName(actual)}`];
    case 'boolean':
      return actual === doc.value ? [] : [`${at} 说明书写 ${doc.value}，实际是 ${show(actual)}`];
    case 'null':
      return actual === null ? [] : [`${at} 说明书写 null，实际是 ${show(actual)}`];
    default:
      return [`${at} 认不出的值`];
  }
}

/** 字段片段写不出层级：回答里任意一层有这个字段、值也对得上就算 */
function matchFragment(key, doc, actual) {
  const stack = [actual];
  while (stack.length) {
    const v = stack.pop();
    if (Array.isArray(v)) stack.push(...v);
    else if (v && typeof v === 'object') {
      if (key in v && !matchValue(doc, v[key], key, key).length) return true;
      stack.push(...Object.values(v));
    }
  }
  return false;
}

// ---------------- 示例复核：说明书里的写法 ----------------

const EXAMPLE_HEADER = /^- \*\*示例\*\*（模拟环境(?:，`([^`]+)`)?([^）]*)）：/;
const EXAMPLE_LINE = '- **示例**';
const STATEMENT_ENDS = '；。';
const ARROW = '→';
const STATUS = /^\s*(\d{3})/;
const STREAM_TEXT = '推送内容示例库不记录';
const NONE_TEXT = '成功示例暂无';
const ERRORS_TEXT = '错误示例';
const NO_ERRORS_TEXT = '示例库里没有错误示例';
const ABSENT_TEXT = '示例库里没有';
const PROD_404 = { text: '正式环境的 404 示例见', code: 'HTTP 404' };
const LIB_REF = /^examples\/([\w-]+\.json)$/;
const FRAGMENT_LINKS = ['只剩', '为'];
const REQUEST_LINE = new RegExp(`^(${METHODS.join('|')}) (/\\S*)$`);
const FIELD_NAME = /^[\w.]+$/;
const ITEM_SEPARATORS = '、；';
const ITEM_SKIP = ['', '等'];
const isJsonSpan = (t) => /^[[{]/.test(t);

/** 一段文字拆成反引号里的代码和普通文字，记下在第几层全角括号里 */
function tokenize(text) {
  const out = [];
  let depth = 0;
  let buf = '';
  const flush = () => (buf && out.push({ code: false, text: buf, depth }), (buf = ''));
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '`') {
      const end = text.indexOf('`', i + 1);
      if (end < 0) throw new Error('反引号没有配对');
      flush();
      out.push({ code: true, text: text.slice(i + 1, end), depth });
      i = end;
    } else if (c === '（') {
      flush();
      out.push({ code: false, text: c, depth });
      depth++;
    } else if (c === '）') {
      flush();
      depth--;
      out.push({ code: false, text: c, depth });
    } else buf += c;
  }
  flush();
  return out;
}

/** 在第 0 层的某些字处切开 */
function splitAt(tokens, chars, level = 0) {
  const parts = [[]];
  for (const t of tokens) {
    if (t.code || t.depth !== level) {
      parts[parts.length - 1].push(t);
      continue;
    }
    let buf = '';
    for (const c of t.text) {
      if (chars.includes(c)) {
        if (buf) parts[parts.length - 1].push({ ...t, text: buf });
        parts.push([]);
        buf = '';
      } else buf += c;
    }
    if (buf) parts[parts.length - 1].push({ ...t, text: buf });
  }
  return parts;
}

const plain = (tokens, level = 0) => tokens.filter((t) => !t.code && t.depth === level).map((t) => t.text).join('');
const top = (tokens, level = 0) => tokens.filter((t) => t.depth === level);

/** api.md / api-admin-ops.md 里每个接口的示例：[{ op, where, line, test, body }]，以及没有示例、示例写了两次的接口 */
export function exampleBlocks(text, file) {
  const lines = text.split('\n');
  const blocks = [];
  const problems = [];
  let op = null;
  let count = 0;
  const close = () => {
    if (op && count === 0) problems.push({ where: op.where, message: `\`${shortOp(op.op)}\` 没有“**示例**”一行` });
  };
  let fence = false;
  lines.forEach((t, i) => {
    if (t.startsWith('```')) fence = !fence;
    if (fence) return;
    const h = t.match(API_HEADING);
    if (h || /^#{1,3} /.test(t)) {
      close();
      const [method, p] = h ? h[1].split(' ') : [];
      op = h && METHODS.includes(method) ? { op: `${method} ${API_PREFIX}${p}`, where: `${file}:${i + 1}` } : null;
      count = 0;
      return;
    }
    if (!t.startsWith(EXAMPLE_LINE)) return;
    const where = `${file}:${i + 1}`;
    if (!op) return problems.push({ where, message: '“**示例**”不在任何接口标题下面' });
    if (++count > 1) return problems.push({ where, message: `\`${shortOp(op.op)}\` 写了不止一条“**示例**”` });
    const m = t.match(EXAMPLE_HEADER);
    if (!m) return problems.push({ where, message: '认不出示例开头（要写成“- **示例**（模拟环境，`测试名`）：”）' });
    let body = t.slice(m[0].length);
    for (let j = i + 1; j < lines.length && lines[j].startsWith('  '); j++) body += ` ${lines[j].trim()}`;
    blocks.push({ op: op.op, where, test: m[1] && !m[1].includes(' ') ? m[1] : null, body });
  });
  close();
  return { blocks, problems };
}

/** 一条示例拆成要核对的内容 */
export function parseExample(block, knownCodes) {
  const ex = { ...block, kind: 'normal', status: null, request: null, response: null, fragments: [], query: [], requestLine: null, errors: null, absent: [], noErrors: false, prod404: null, problems: [] };
  const bad = (message) => ex.problems.push({ where: block.where, message });
  let tokens;
  try {
    tokens = tokenize(block.body);
  } catch (e) {
    bad(`认不出的写法：${e.message}`);
    return ex;
  }
  const json = (text, what) => {
    try {
      return parseDocJson(text);
    } catch (e) {
      bad(`${what}的 JSON 认不出（${e.message}）：\`${text.slice(0, 60)}\``);
      return null;
    }
  };
  const statements = splitAt(tokens, STATEMENT_ENDS).filter((s) => plain(s).trim() || s.some((t) => t.code));
  if (!statements.length) return bad('示例是空的'), ex;
  const [first, ...rest] = statements;
  const firstText = plain(first).trim();
  if (firstText.startsWith(ERRORS_TEXT) || firstText === NO_ERRORS_TEXT) bad('示例没有写成功的情况（第一句是错误示例）');
  else if (firstText.startsWith(STREAM_TEXT)) ex.kind = 'stream';
  else if (firstText.startsWith(NONE_TEXT)) ex.kind = 'none';
  else parseSuccess(first, ex, json, bad);
  if (ex.kind === 'normal' && !ex.test) bad('没写来自哪个测试');
  for (const s of rest) parseStatement(s, ex, json, bad, knownCodes);
  return ex;
}

function parseSuccess(tokens, ex, json, bad) {
  const arrowAt = tokens.findIndex((t) => !t.code && t.depth === 0 && t.text.includes(ARROW));
  if (arrowAt < 0) {
    const codes = top(tokens).filter((t) => t.code);
    if (codes.length === 1 && isJsonSpan(codes[0].text) && !plain(tokens).trim()) ex.response = json(codes[0].text, '回答');
    else bad('认不出的示例写法（没有“→ 状态码”，也不是只有一段回答 JSON）');
    return;
  }
  const split = tokens[arrowAt].text.indexOf(ARROW);
  const left = [...tokens.slice(0, arrowAt), { ...tokens[arrowAt], text: tokens[arrowAt].text.slice(0, split) }];
  const right = [{ ...tokens[arrowAt], text: tokens[arrowAt].text.slice(split + ARROW.length) }, ...tokens.slice(arrowAt + 1)];
  // 左边：请求 `{…}`、查询 `?…`、路径 / 地址 `…`、`方法 /路径?…`
  let before = '';
  for (const t of left) {
    if (t.depth !== 0) continue;
    if (!t.code) {
      before += t.text;
      continue;
    }
    const line = t.text.match(REQUEST_LINE);
    if (/请求\s*$/.test(before) && !/请求体\s*$/.test(before)) ex.request = json(t.text, '请求');
    else if (/查询\s*$/.test(before)) ex.query.push(...queryNames(t.text));
    else if (/(路径|地址)\s*$/.test(before)) {
      // 只是举例的地址，不核对
    } else if (line) {
      ex.requestLine = { method: line[1], path: line[2].split('?')[0] };
      ex.query.push(...queryNames(line[2].includes('?') ? line[2].slice(line[2].indexOf('?')) : ''));
    } else bad(`“→”左边认不出 \`${t.text.slice(0, 40)}\``);
    before = '';
  }
  // 右边：状态码，后面是回答 JSON，或文字加字段片段，或只有文字
  const status = right[0].text.match(STATUS);
  if (!status) {
    bad('“→”后面认不出状态码');
    return;
  }
  ex.status = Number(status[1]);
  const spans = top(right).filter((t) => t.code);
  const lead = [];
  for (const t of top(right)) {
    if (t.code) break;
    lead.push(t.text);
  }
  const leadText = lead.join('').replace(STATUS, '');
  if (spans.length && isJsonSpan(spans[0].text) && !leadText.includes('，')) {
    ex.response = json(spans[0].text, '回答');
    if (spans.length > 1) bad(`回答后面又有 \`${spans[1].text.slice(0, 40)}\`，认不出`);
    return;
  }
  const items = top(right);
  for (let i = 0; i < items.length; i++) {
    const t = items[i];
    if (!t.code) continue;
    if (t.text.startsWith('"')) {
      const v = json(`{${t.text}}`, '字段片段');
      if (v) ex.fragments.push(...v.fields);
      continue;
    }
    const link = items[i + 1] && !items[i + 1].code ? items[i + 1].text.trim() : null;
    if (FIELD_NAME.test(t.text) && FRAGMENT_LINKS.includes(link) && items[i + 2]?.code) {
      const raw = items[i + 2].text;
      const v = isJsonSpan(raw) || /^(true|false|null|-?\d|")/.test(raw) ? json(raw, '字段片段') : { kind: 'string', value: raw };
      if (v) ex.fragments.push([t.text, v]);
      i += 2;
    } else if (isJsonSpan(t.text)) bad(`认不出这段 JSON 是哪个字段：\`${t.text.slice(0, 40)}\``);
  }
}

const queryNames = (q) =>
  q
    .replace(/^\?/, '')
    .split('&')
    .filter(Boolean)
    .map((p) => p.split('=')[0]);

function libRef(tokens) {
  const spans = top(tokens).filter((t) => t.code);
  const last = spans[spans.length - 1];
  const m = last?.text.match(LIB_REF);
  return m ? { file: m[1], at: tokens.lastIndexOf(last) } : null;
}

function parseStatement(tokens, ex, json, bad, knownCodes) {
  const text = plain(tokens).trim();
  if (text.startsWith(ERRORS_TEXT)) {
    const ref = libRef(tokens);
    if (!ref || !/见\s*$/.test(plain(tokens.slice(0, ref.at)))) return bad('错误示例要写成“错误示例（`码`、…）见 `examples/<分组>.json`”');
    let region = tokens.slice(0, ref.at);
    const firstText = region.findIndex((t) => !t.code && t.depth === 0 && t.text.includes(ERRORS_TEXT));
    region = [{ ...region[firstText], text: region[firstText].text.slice(region[firstText].text.indexOf(ERRORS_TEXT) + ERRORS_TEXT.length) }, ...region.slice(firstText + 1)];
    region = [...region.slice(0, -1), { ...region[region.length - 1], text: region[region.length - 1].text.replace(/见\s*$/, '') }].filter((t) => t.code || t.text.trim());
    let level = 0;
    if (region.length && !region[0].code && region[0].text.trim() === '（' && region[region.length - 1].text.trim() === '）') {
      region = region.slice(1, -1);
      level = 1;
    }
    const codes = [];
    let lastHadNote = false;
    for (const item of splitAt(region, ITEM_SEPARATORS, level)) {
      const first = item.find((t) => t.code || t.text.trim());
      if (!first || (!first.code && ITEM_SKIP.includes(plain(item, level).trim()))) continue;
      if (first.code && knownCodes.has(first.text)) {
        codes.push(first.text);
        lastHadNote = item.some((t) => !t.code && t.text.includes('：'));
      } else if (lastHadNote) {
        // 上一项“码：说明”的说明里列了几个字段名，不是码
      } else bad(`错误示例列表里认不出“${item.map((t) => (t.code ? `\`${t.text}\`` : t.text)).join('').trim()}”（要写登记过的错误码）`);
    }
    ex.errors = { codes, file: ref.file };
    return;
  }
  if (text === NO_ERRORS_TEXT) return void (ex.noErrors = true);
  if (text.startsWith(PROD_404.text)) {
    const ref = libRef(tokens);
    if (!ref) return bad(`“${PROD_404.text}”后面要写 \`examples/<分组>.json\``);
    ex.prod404 = ref.file;
    return;
  }
  if (text.endsWith(ABSENT_TEXT)) {
    const spans = top(tokens).filter((t) => t.code);
    for (const s of spans) (knownCodes.has(s.text) ? ex.absent : []).push(s.text);
    if (!spans.length || spans.some((s) => !knownCodes.has(s.text))) bad(`“${ABSENT_TEXT}”前面要写登记过的错误码`);
    return;
  }
  // 其余是说明文字：不许夹着没核对的 JSON
  const stray = top(tokens).find((t) => t.code && isJsonSpan(t.text));
  if (stray) bad(`说明文字里的 JSON 认不出是哪个示例：\`${stray.text.slice(0, 40)}\``);
}

/** errors.md 第一节的示例：```json 代码块 + “来自测试 `…`，接口 `…`，状态码 N” */
function errorsIntro(text, file = DOC_FILES.errors) {
  const sec = sections(text).find((s) => s.title.startsWith('## 一、'));
  if (!sec) return { problems: [{ where: file, message: '找不到第一节' }] };
  const at = sec.lines.findIndex((l) => l.text.startsWith('```json'));
  const end = sec.lines.findIndex((l, i) => i > at && l.text.startsWith('```'));
  const note = sec.lines.slice(end + 1).find((l) => l.text.includes('来自测试'));
  const m = note?.text.match(/来自测试 `([^`]+)`，接口 `(\S+) (\/\S*)`，状态码 (\d{3})/);
  if (at < 0 || end < 0 || !m) return { problems: [{ where: `${file}:${sec.line}`, message: '第一节的示例认不出（要有 ```json 代码块，后面写“来自测试 `…`，接口 `方法 /路径`，状态码 N”）' }] };
  const where = `${file}:${sec.lines[at].n}`;
  try {
    return { example: { op: `${m[2]} ${API_PREFIX}${m[3]}`, where, test: m[1], kind: 'normal', status: Number(m[4]), request: null, response: parseDocJson(sec.lines.slice(at + 1, end).map((l) => l.text).join('\n')), fragments: [], query: [], requestLine: null }, problems: [] };
  } catch (e) {
    return { problems: [{ where, message: `第一节示例的 JSON 认不出（${e.message}）` }] };
  }
}

const TABLE_REF = /^`([\w-]+\.json)` · `(\S+) (\/\S*)`$/;
const TABLE_OP = /^`(\S+) (\/\S*)`$/;
const TABLE_NONE = '—';
const TABLE_FILE = /都在 `([\w-]+\.json)`/;

/** errors.md 第三、四节表格“示例”一列：[{ code, where, file, op } | { code, where, none: true }] */
function errorTableRefs(text, file = DOC_FILES.errors) {
  const refs = [];
  const problems = [];
  for (const sec of sections(text).filter((s) => ERROR_SECTIONS.some(([prefix]) => s.title.startsWith(prefix)))) {
    const lines = sec.lines;
    for (let i = 0; i + 1 < lines.length; i++) {
      const head = cells(lines[i].text);
      if (!lines[i].text.trim().startsWith('|') || !isSeparator(lines[i + 1].text) || head[0] !== ERROR_TABLE_HEAD) continue;
      const col = head.findIndex((h) => h.startsWith('示例'));
      if (col < 0) continue;
      const fallback = head[col].match(TABLE_FILE)?.[1] ?? null;
      for (let j = i + 2; j < lines.length && lines[j].text.trim().startsWith('|'); j++) {
        const c = cells(lines[j].text);
        const code = onlyCode(c[0]);
        const cell = c[col] ?? '';
        const where = `${file}:${lines[j].n}`;
        const ref = cell.match(TABLE_REF);
        const opOnly = cell.match(TABLE_OP);
        if (!code) continue;
        if (cell === TABLE_NONE) refs.push({ code, where, none: true });
        else if (ref) refs.push({ code, where, file: ref[1], op: `${ref[2]} ${API_PREFIX}${ref[3]}` });
        else if (opOnly && fallback) refs.push({ code, where, file: fallback, op: `${opOnly[1]} ${API_PREFIX}${opOnly[2]}` });
        else problems.push({ where, message: `\`${code}\` 的“示例”一列认不出：${cell}（要写“\`文件\` · \`接口\`”或“—”）` });
      }
    }
  }
  return { refs, problems };
}

// ---------------- 示例复核：核对 ----------------

const libOp = (lib, file, op) => lib[file]?.[op];
const groupFile = (op) => `${groupOf(op)}.json`;

function checkAgainstRows(ex, byKey, tests, partial) {
  const rows = byKey.get(`${ex.test}|${ex.op}`) ?? [];
  if (!rows.length) {
    if (partial && !tests.has(ex.test)) return { unchecked: `${ex.where}：测试 ${ex.test} 这次没有采集` };
    return { problem: `采集记录里没有测试 \`${ex.test}\` 调用 \`${shortOp(ex.op)}\` 的记录（测试改名、删了，或不再调用这个接口）` };
  }
  const want = (s) => (ex.status === null ? s >= 200 && s < 300 : s === ex.status);
  const cands = rows.filter((r) => want(r.status));
  if (!cands.length) return { problem: `测试 \`${ex.test}\` 调用这个接口的状态码是 ${[...new Set(rows.map((r) => r.status))].join('、')}，说明书写的是 ${ex.status ?? '2xx（没写）'}` };
  let best = null;
  for (const r of cands) {
    const miss = [
      ...(ex.request ? matchValue(ex.request, r.request, '请求') : []),
      ...(ex.response ? matchValue(ex.response, r.response, '回答') : []),
      ...ex.fragments.filter(([k, v]) => !matchFragment(k, v, r.response)).map(([k]) => `回答里没有对得上的字段片段 \`${k}\``),
      ...ex.query.filter((q) => !(q in (r.query ?? {}))).map((q) => `查询参数 \`${q}\` 没有了`),
    ];
    if (!miss.length) return {};
    if (!best || miss.length < best.length) best = miss;
  }
  return { problem: `和测试 \`${ex.test}\` 的 ${cands.length} 条记录都对不上，最接近的一条：${best.slice(0, 5).join('；')}${best.length > 5 ? `；另有 ${best.length - 5} 处` : ''}` };
}

/** 示例库里每个接口的成功示例有哪些字段（逐层；列表写成 []） */
function fieldPaths(example) {
  const out = new Set();
  const walk = (v, p) => {
    if (Array.isArray(v)) for (const x of v) x && typeof x === 'object' ? walk(x, `${p}[]`) : out.add(`${p}[]`);
    else if (v && typeof v === 'object')
      for (const [k, x] of Object.entries(v)) {
        out.add(`${p}.${k}`);
        walk(x, `${p}.${k}`);
      }
  };
  for (const part of ['请求', '回答', '查询参数']) walk(example?.[part], part);
  return out;
}

/** 新旧示例库比：只看有没有成功示例、状态码、字段名、错误码（README 维护规则：值每次采集都会变） */
export function diffLibraries(oldLib, newLib) {
  const flat = (lib) => new Map(Object.entries(lib).flatMap(([file, ops]) => Object.entries(ops).map(([op, e]) => [op, { file, ...e }])));
  const a = flat(oldLib);
  const b = flat(newLib);
  const out = [];
  for (const op of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const x = a.get(op);
    const y = b.get(op);
    const name = shortOp(op);
    if (!x || !y) {
      out.push(`${name}：${x ? '新示例库里没有这个接口' : '旧示例库里没有这个接口'}`);
      continue;
    }
    if (!!x.成功 !== !!y.成功) out.push(`${name}：成功示例${x.成功 ? '没有了' : '新出现了'}`);
    else if (x.成功) {
      if (x.成功.状态码 !== y.成功.状态码) out.push(`${name}：成功示例的状态码 ${x.成功.状态码} → ${y.成功.状态码}`);
      if (!!x.成功.推送 !== !!y.成功.推送) out.push(`${name}：成功示例${y.成功.推送 ? '变成' : '不再是'}推送`);
      const [p, q] = [fieldPaths(x.成功), fieldPaths(y.成功)];
      const gone = [...p].filter((f) => !q.has(f));
      const added = [...q].filter((f) => !p.has(f));
      if (gone.length || added.length) out.push(`${name}：成功示例的字段${gone.length ? `少了 ${gone.join('、')}` : ''}${gone.length && added.length ? '，' : ''}${added.length ? `多了 ${added.join('、')}` : ''}`);
    }
    const [ec, fc] = [Object.keys(x.错误 ?? {}), Object.keys(y.错误 ?? {})];
    const goneE = ec.filter((c) => !fc.includes(c));
    const addedE = fc.filter((c) => !ec.includes(c));
    if (goneE.length || addedE.length) out.push(`${name}：错误码${goneE.length ? `少了 ${goneE.join('、')}` : ''}${goneE.length && addedE.length ? '，' : ''}${addedE.length ? `多了 ${addedE.join('、')}` : ''}`);
  }
  return out;
}

/** 采集时代码实际登记的路由要和现在的代码相同，否则是拿旧的采集来复核 */
export function checkRoutes(captured, current) {
  const key = (rs) => JSON.stringify(rs.map((r) => `${r.method} ${r.path} ${r.in_schema}`).sort());
  if (key(captured) !== key(current)) throw new CheckError('采集文件夹里的 routes.json 和现在的代码登记的路由不同：采集不是按现在的代码做的，请重新采集');
}

/**
 * docs：说明书文字；rows：采集的原始记录；newLib / oldLib：按这次采集重新整理的示例库、仓库里的示例库（{ 文件: { 接口: … } }）；
 * partial：只采集了部分测试；knownCodes：登记过的全部错误码。
 */
export function checkExamples({ docs, rows, newLib, oldLib, partial = false, knownCodes }) {
  const problems = [];
  const unchecked = [];
  const add = (where, message) => problems.push({ where, message });
  const byKey = new Map();
  const tests = new Set();
  for (const r of rows) {
    if (r.capture_error) continue;
    tests.add(r.test);
    const k = `${r.test}|${r.method} ${r.template}`;
    byKey.set(k, [...(byKey.get(k) ?? []), r]);
  }
  const summary = { examples: 0, checked: 0, unchecked: 0, stream: 0, none: 0, errorLists: 0, absent: 0, tableRefs: 0, errorsIntro: 0, libraryDiff: 0 };
  const libCheck = (where, fn) => (partial ? unchecked.push(`${where}：只采集了部分测试，错误示例和示例库不核对`) : fn());

  for (const [k, file] of [['api', DOC_FILES.api], ['ops', DOC_FILES.ops]]) {
    const { blocks, problems: ps } = exampleBlocks(docs[k], file);
    problems.push(...ps);
    for (const block of blocks) {
      summary.examples++;
      const ex = parseExample(block, knownCodes);
      problems.push(...ex.problems);
      if (ex.problems.length) continue;
      const entry = (lib) => libOp(lib, groupFile(ex.op), ex.op);
      if (ex.kind === 'stream') {
        summary.stream++;
        libCheck(ex.where, () => entry(newLib)?.成功?.推送 || add(ex.where, `写“${STREAM_TEXT}”，但新示例库里这个接口的成功示例不是推送`));
      } else if (ex.kind === 'none') {
        summary.none++;
        libCheck(ex.where, () => entry(newLib)?.成功 && add(ex.where, `写“${NONE_TEXT}”，但新示例库里这个接口有成功示例了`));
      } else {
        if (ex.requestLine && (ex.requestLine.method !== ex.op.split(' ')[0] || !templateRe(ex.op).test(`${API_PREFIX}${ex.requestLine.path}`))) add(ex.where, `写的 \`${ex.requestLine.method} ${ex.requestLine.path}\` 不是这个接口 \`${shortOp(ex.op)}\``);
        const r = checkAgainstRows(ex, byKey, tests, partial);
        if (r.unchecked) {
          unchecked.push(r.unchecked);
          summary.unchecked++;
        } else if (r.problem) add(ex.where, r.problem);
        else summary.checked++;
      }
      if (ex.errors) {
        summary.errorLists++;
        if (ex.errors.file !== groupFile(ex.op)) add(ex.where, `错误示例写在 \`examples/${ex.errors.file}\`，这个接口的分组文件是 \`examples/${groupFile(ex.op)}\``);
        libCheck(ex.where, () => {
          const errs = entry(newLib)?.错误 ?? {};
          if (!ex.errors.codes.length && !Object.keys(errs).length) add(ex.where, '写了“错误示例见…”，新示例库里这个接口没有错误示例');
          for (const c of ex.errors.codes) if (!(c in errs)) add(ex.where, `列出的错误示例 \`${c}\` 在新示例库这个接口下没有了`);
        });
      }
      for (const c of ex.absent) {
        summary.absent++;
        libCheck(ex.where, () => c in (entry(newLib)?.错误 ?? {}) && add(ex.where, `写“\`${c}\` ${ABSENT_TEXT}”，新示例库里现在有了`));
      }
      if (ex.noErrors) libCheck(ex.where, () => Object.keys(entry(newLib)?.错误 ?? {}).length && add(ex.where, `写“${NO_ERRORS_TEXT}”，新示例库里现在有了`));
      if (ex.prod404) {
        if (ex.prod404 !== groupFile(ex.op)) add(ex.where, `404 示例写在 \`examples/${ex.prod404}\`，这个接口的分组文件是 \`examples/${groupFile(ex.op)}\``);
        libCheck(ex.where, () => PROD_404.code in (entry(newLib)?.错误 ?? {}) || add(ex.where, `写“${PROD_404.text}…”，新示例库这个接口下没有 ${PROD_404.code}`));
      }
    }
  }

  const intro = errorsIntro(docs.errors);
  problems.push(...intro.problems);
  if (intro.example) {
    summary.errorsIntro++;
    const r = checkAgainstRows(intro.example, byKey, tests, partial);
    if (r.unchecked) unchecked.push(r.unchecked);
    else if (r.problem) add(intro.example.where, r.problem);
  }
  const table = errorTableRefs(docs.errors);
  problems.push(...table.problems);
  for (const ref of table.refs) {
    summary.tableRefs++;
    libCheck(ref.where, () => {
      if (ref.none) {
        const has = Object.values(newLib).flatMap((ops) => Object.entries(ops)).find(([, e]) => ref.code in (e.错误 ?? {}));
        if (has) add(ref.where, `\`${ref.code}\` 写“—”，新示例库里 \`${shortOp(has[0])}\` 下有这个错误码的示例了`);
      } else if (ref.file !== groupFile(ref.op)) add(ref.where, `\`${ref.code}\` 的示例写在 \`${ref.file}\`，接口 \`${shortOp(ref.op)}\` 的分组文件是 \`${groupFile(ref.op)}\``);
      else if (!(ref.code in (libOp(newLib, ref.file, ref.op)?.错误 ?? {}))) add(ref.where, `新示例库 \`${ref.file}\` 的 \`${shortOp(ref.op)}\` 下没有 \`${ref.code}\` 的示例`);
    });
  }

  const libraryDiff = partial ? [] : diffLibraries(oldLib, newLib);
  summary.libraryDiff = libraryDiff.length;
  return { ok: !problems.length && !libraryDiff.length, problems, unchecked, libraryDiff, summary };
}

const templateRe = (op) => new RegExp(`^${op.split(' ')[1].replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{[^/]+?\}/g, '[^/]+')}$`);

export function renderExamples({ ok, problems, unchecked, libraryDiff, summary: s }) {
  const out = [];
  for (const p of problems) out.push(`不合格 · ${p.where}：${p.message}`);
  for (const d of libraryDiff) out.push(`示例库要重写 · ${d}`);
  for (const u of unchecked) out.push(`未核对 · ${u}`);
  if (out.length) out.push('');
  out.push(
    '示例复核 · 汇总',
    `  接口示例 ${s.examples} 条：和采集记录核对 ${s.checked} 条，未核对 ${s.unchecked} 条，推送 ${s.stream} 条，暂无 ${s.none} 条`,
    `  错误示例列表 ${s.errorLists} 处，“示例库里没有”${s.absent} 处；errors.md 第一节示例 ${s.errorsIntro} 条，表格“示例”一列 ${s.tableRefs} 处`,
    `  新旧示例库（状态码、字段名、错误码）的差别 ${s.libraryDiff} 处`,
    ok ? `结果：合格${unchecked.length ? `（未核对 ${unchecked.length} 项）` : ''}` : `结果：不合格（${problems.length} 项对不上${libraryDiff.length ? `，示例库 ${libraryDiff.length} 处要重写` : ''}，见上面）`,
  );
  return `${out.join('\n')}\n`;
}

const CAPTURE_FILES = ['capture-raw.jsonl', 'capture-summary.json', 'routes.json'];
const LIB_DIR = 'docs/reference/examples';

function readLib(dir) {
  const lib = {};
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) lib[f] = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).示例;
  return lib;
}

export function examples(args, { root = ROOT } = {}) {
  const partial = args.includes('--partial');
  const rest = args.filter((a) => a !== '--partial');
  if (rest.length !== 1) throw new CheckError(USAGE);
  const dir = path.resolve(rest[0]);
  const missing = CAPTURE_FILES.filter((f) => !fs.existsSync(path.join(dir, f)));
  if (missing.length) throw new CheckError(`采集文件夹不完整，缺 ${missing.join('、')}（采集可能中途被打断，请重新采集）`);
  const code = loadCode();
  checkRoutes(JSON.parse(fs.readFileSync(path.join(dir, 'routes.json'), 'utf8')), code.routes_all);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-reference-examples-'));
  try {
    try {
      build(dir, tmp);
    } catch (e) {
      if (e instanceof CaptureError) throw new CheckError(`采集结果不能用：${e.message}`);
      throw e;
    }
    const rows = fs.readFileSync(path.join(dir, 'capture-raw.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const knownCodes = new Set([...code.errors.normal, ...code.errors.admin, ...code.errors.job]);
    const result = checkExamples({ docs: readDocs({ root }), rows, newLib: readLib(tmp), oldLib: readLib(path.join(root, LIB_DIR)), partial, knownCodes });
    process.stdout.write(renderExamples(result));
    return result.ok ? 0 : 1;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------------- 运行 ----------------

export function pythonCommand() {
  const venv = path.join(ROOT, BACKEND, '.venv/bin/python');
  return process.env.VCO_PYTHON ?? (fs.existsSync(venv) ? venv : 'python3');
}

const lastLine = (s) => String(s ?? '').trim().split('\n').pop();

/** 按现在的代码列出接口、错误码、事件（reference_code_py.py full） */
export function loadCode({ codeRoot, python = pythonCommand(), timeoutMs = PY_TIMEOUT_MS, env = {} } = {}) {
  const r = spawnSync(python, [PY_TOOL, 'full', ...(codeRoot ? [codeRoot] : [])], { cwd: path.join(ROOT, BACKEND), encoding: 'utf8', maxBuffer: 64 << 20, timeout: timeoutMs, env: { ...process.env, ...env, VCO_ENV: 'test' } });
  if (r.error?.code === 'ETIMEDOUT' || (r.signal && r.status === null)) throw new CheckError(`后端这一步 ${timeoutMs / 1000} 秒没有结束（超时）`);
  if (r.error) throw new CheckError(`运行不了后端 Python（${python}）：${r.error.message}`);
  if (r.status !== 0) throw new CheckError(`后端这一步出错（退出码 ${r.status}）：${lastLine(r.stderr) || lastLine(r.stdout)}`);
  try {
    return JSON.parse(r.stdout);
  } catch {
    throw new CheckError('后端这一步的输出不是 JSON');
  }
}

/** 文件在不在：加 index 时按暂存区 */
function existsFn(root, index, env) {
  if (!index) return (f) => fs.existsSync(path.join(root, f));
  const listed = new Set(git(root, ['ls-files', '-z'], env).split('\0').filter(Boolean));
  return (f) => listed.has(f);
}

export function parseArgs(args) {
  const out = { index: false, staged: null };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--index') out.index = true;
    else if (args[i] === '--staged') {
      out.staged = args.slice(i + 1);
      break;
    } else throw new CheckError(`不认识的参数 ${args[i]}`);
  }
  return out;
}

/** --staged -：从标准输入读文件清单（用 \0 分开，git diff -z 的格式） */
const readStaged = (staged) => (staged?.length === 1 && staged[0] === '-' ? fs.readFileSync(0, 'utf8').split('\0').filter(Boolean) : staged);

export function coverage(args, { root = ROOT } = {}) {
  const opts = parseArgs(args);
  const staged = readStaged(opts.staged);
  const docs = readDocs({ root, index: opts.index });
  const result = checkCoverage({ code: loadCode(), contractEvents: contractEvents(root), docs, exists: existsFn(root, opts.index), staged });
  process.stdout.write(renderCoverage(result));
  return result.ok ? 0 : 1;
}

const USAGE = '用法：node scripts/reference-check.mjs coverage [--index] [--staged <文件…> | --staged -]\n      node scripts/reference-check.mjs examples <采集文件夹> [--partial]';

export function main(argv) {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === 'coverage') return coverage(rest);
    if (cmd === 'examples') return examples(rest);
    console.error(USAGE);
    return 2;
  } catch (e) {
    if (!(e instanceof CheckError)) throw e;
    console.error(`说明书检查没能运行：${e.message}`);
    return 2;
  }
}

if (isMain(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`说明书检查没能运行（检查自己出错了）：${lastLine(e.stack ?? e.message)}`);
    process.exitCode = 2;
  }
}
