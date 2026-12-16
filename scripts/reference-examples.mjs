#!/usr/bin/env node
// 把示例采集的原始记录整理成说明书示例库和覆盖清单（PLAN-028-v2-R1）。用法见 docs/reference/README.md“维护规则”。
//   node scripts/reference-examples.mjs <采集文件夹> [输出文件夹，默认 docs/reference/examples]
// 换占位只在采集时做一处（services/backend/tests/reference_capture.py），这里不再处理敏感内容。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './is-main.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OPENAPI = path.join(ROOT, 'packages/contracts/src/openapi.json');
const DEFAULT_OUT = path.join(ROOT, 'docs/reference/examples');
const API_PREFIX = '/api/v1/';
const METHODS = ['get', 'post', 'put', 'patch', 'delete'];
/** 列表只留前几项 */
export const LIST_KEEP = 2;
const COVERAGE_FILE = 'coverage.md';
/** 生成文件开头的标记：清理输出文件夹时只删带这些标记的文件 */
const COVERAGE_TITLE = '# 示例覆盖清单';
const GENERATED_NOTE = '脚本生成，不手改；见 coverage.md';
const UNMATCHED_SHOWN = 30;

/** 接口定义里的全部接口，写成“方法 路径” */
export function operations(openapi) {
  return Object.entries(openapi.paths)
    .flatMap(([p, item]) => METHODS.filter((m) => item[m]).map((m) => `${m.toUpperCase()} ${p}`))
    .sort();
}

export const groupOf = (op) => op.split(' ')[1].slice(API_PREFIX.length).split('/')[0];

/** 列表太长的只留前 LIST_KEEP 项，在 notes 里注明原来有几项 */
export function trimLists(value, notes, at = '$') {
  if (Array.isArray(value)) {
    if (value.length > LIST_KEEP) notes.push(`${at} 共 ${value.length} 项，只列 ${LIST_KEEP} 项`);
    return value.slice(0, LIST_KEEP).map((v, i) => trimLists(v, notes, `${at}[${i}]`));
  }
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, trimLists(v, notes, `${at}.${k}`)]));
  return value;
}

/** 回答里有几个空列表（列表先截到 LIST_KEEP 项，和示例里实际留下的一致） */
export function emptyLists(value) {
  if (Array.isArray(value)) return value.length ? value.slice(0, LIST_KEEP).reduce((n, v) => n + emptyLists(v), 0) : 1;
  if (value && typeof value === 'object') return Object.values(value).reduce((n, v) => n + emptyLists(v), 0);
  return 0;
}

const size = (row) => JSON.stringify(trimLists(row.response ?? null, [])).length;
/** 空列表最少的排前面（优先选有内容的，PLAN-028-v2-R1 修订 1）；再取最短的；一样时按测试名字、再按整条内容排，结果不随记录顺序变 */
const better = (a, b) =>
  emptyLists(a.response) - emptyLists(b.response) || size(a) - size(b) || (a.test < b.test ? -1 : a.test > b.test ? 1 : 0) || (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1);
const pick = (rows) => [...rows].sort(better)[0];

function example(row) {
  const notes = [];
  const out = { 环境: '模拟', 来自测试: row.test, 路径: row.path, 查询参数: row.query, 请求: trimLists(row.request, notes, '请求'), 状态码: row.status };
  if (row.stream) out.推送 = true;
  else out.回答 = trimLists(row.response, notes, '回答');
  if (notes.length) out.说明 = notes;
  return out;
}

const isEmpty = (v) => v == null || (Array.isArray(v) && !v.length) || (typeof v === 'object' && Object.values(v).every((x) => Array.isArray(x) && !x.length));

/** 每个接口选 1 个成功示例（2xx；一个 2xx 都没有时用 3xx，即正常结果是跳转）和每种错误码各 1 个 */
export function pickExamples(rows, ops) {
  const known = new Set(ops);
  const byOp = new Map(ops.map((op) => [op, []]));
  const unmatched = new Map();
  let captureErrors = 0;
  for (const row of rows) {
    if (row.capture_error) {
      captureErrors += 1;
      continue;
    }
    const op = `${row.method} ${row.template}`;
    if (row.template && known.has(op)) byOp.get(op).push(row);
    else {
      const k = `${row.method} ${row.path}（状态码 ${row.status}）`;
      unmatched.set(k, (unmatched.get(k) ?? 0) + 1);
    }
  }
  const examples = {};
  const emptySuccess = [];
  const redirectOnly = [];
  for (const op of ops) {
    const got = byOp.get(op);
    const ok = got.filter((r) => r.status >= 200 && r.status < 300);
    const redirect = ok.length ? [] : got.filter((r) => r.status >= 300 && r.status < 400);
    const chosen = ok.length ? pick(ok) : redirect.length ? pick(redirect) : null;
    if (!ok.length && redirect.length) redirectOnly.push(op);
    if (chosen && !chosen.stream && isEmpty(chosen.response)) emptySuccess.push(op);
    const errors = new Map();
    for (const r of got.filter((x) => x.status >= 400)) {
      const code = typeof r.response?.code === 'string' ? r.response.code : `HTTP ${r.status}`;
      errors.set(code, [...(errors.get(code) ?? []), r]);
    }
    examples[op] = {
      成功: chosen ? example(chosen) : null,
      错误: Object.fromEntries([...errors.keys()].sort().map((code) => [code, example(pick(errors.get(code)))])),
    };
  }
  return { examples, unmatched: [...unmatched.entries()].sort(), emptySuccess, redirectOnly, captureErrors };
}

/** 实际登记的路由和接口定义对照 */
export function routeDiff(routes, ops) {
  const inSchema = new Set(routes.filter((r) => r.in_schema).map((r) => `${r.method} ${r.path}`));
  const known = new Set(ops);
  return {
    hidden: routes.filter((r) => !r.in_schema).map((r) => `${r.method} ${r.path}`).sort(),
    onlyInCode: [...inSchema].filter((r) => !known.has(r)).sort(),
    onlyInContract: ops.filter((op) => !inSchema.has(op)),
  };
}

const list = (items, none = '（无）') => (items.length ? items.map((x) => `- \`${x}\``).join('\n') : none);

export function renderCoverage({ ops, picked, diff, summary }) {
  const withSuccess = ops.filter((op) => picked.examples[op].成功);
  const without = ops.filter((op) => !picked.examples[op].成功);
  const codes = new Set(ops.flatMap((op) => Object.keys(picked.examples[op].错误).filter((c) => !c.startsWith('HTTP '))));
  const shown = picked.unmatched.slice(0, UNMATCHED_SHOWN);
  return `${COVERAGE_TITLE}

由 \`node scripts/reference-examples.mjs\` 生成，不手改。示例全部来自后端测试（模拟环境）的实际运行。

## 数字

| 项目 | 数量 |
| --- | --- |
| 接口定义里的接口 | ${ops.length} |
| 有成功示例 | ${withSuccess.length} |
| 没有成功示例（没有测试跑到成功的情况） | ${without.length} |
| 成功示例是跳转（没有 2xx，用 3xx） | ${picked.redirectOnly.length} |
| 成功示例的回答是空的（空列表等） | ${picked.emptySuccess.length} |
| 有示例的错误码（种） | ${codes.size} |
| 采集到的记录 | ${summary.records} |
| 采集出错 | ${summary.capture_errors} |
| 搜索秘密原值命中（搜了 ${summary.secrets_checked} 个） | ${summary.secrets_found_in_output} |

## 没有成功示例的接口

${list(without)}

## 成功示例是跳转的接口

${list(picked.redirectOnly)}

## 成功示例的回答是空的接口

${list(picked.emptySuccess)}

## 实际路由和接口定义对照

代码里登记了、接口定义里没有：

${list(diff.onlyInCode)}

接口定义里有、代码里没登记：

${list(diff.onlyInContract)}

代码里登记了、但设置为不写进接口定义：

${list(diff.hidden)}

## 对不上任何接口的请求

共 ${picked.unmatched.length} 种${picked.unmatched.length > shown.length ? `，只列前 ${shown.length} 种` : ''}（多数是测试故意访问不存在的地址或不支持的方法）：

${list(shown.map(([k, n]) => `${k} × ${n}`))}
`;
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const SUMMARY_NUMBERS = ['records', 'capture_errors', 'secrets_checked', 'secrets_found_in_output'];

/** 采集结果不能用：示例库一个文件都不写 */
export class CaptureError extends Error {}

/** 采集汇总和原始记录对得上、没有采集出错、没有搜到秘密原值，才往下做 */
export function checkCapture(rows, summary) {
  const missing = SUMMARY_NUMBERS.filter((k) => !Number.isInteger(summary?.[k]));
  if (missing.length) throw new CaptureError(`采集汇总缺少数字：${missing.join('、')}（采集可能中途被打断，请重新采集）`);
  const errors = rows.filter((r) => r.capture_error).length;
  if (summary.records !== rows.length - errors || summary.capture_errors !== errors) throw new CaptureError(`采集汇总和原始记录对不上：汇总 ${summary.records} 条、出错 ${summary.capture_errors} 条，实际 ${rows.length - errors} 条、出错 ${errors} 条`);
  if (!summary.records) throw new CaptureError('一条记录都没有采集到');
  if (errors) throw new CaptureError(`采集出错 ${errors} 条`);
  if (summary.secrets_found_in_output) throw new CaptureError(`原始记录里搜到 ${summary.secrets_found_in_output} 个秘密原值，见采集汇总的 secrets_found`);
}

/** 输出文件夹里以前生成的文件；遇到不是本脚本生成的 .json 就停下，不删别人的文件 */
function previousOutputs(outDir) {
  const mine = [];
  for (const f of fs.existsSync(outDir) ? fs.readdirSync(outDir) : []) {
    const text = f.endsWith('.json') || f === COVERAGE_FILE ? fs.readFileSync(path.join(outDir, f), 'utf8') : null;
    if (text === null) continue;
    const generated = f === COVERAGE_FILE ? text.startsWith(COVERAGE_TITLE) : text.includes(`"说明": "${GENERATED_NOTE}"`);
    if (!generated) throw new CaptureError(`输出文件夹里的 ${f} 不是本脚本生成的，不覆盖也不删除；请换一个输出文件夹`);
    mine.push(f);
  }
  return mine;
}

export function build(captureDir, outDir = DEFAULT_OUT, openapi = readJson(OPENAPI)) {
  const rows = fs.readFileSync(path.join(captureDir, 'capture-raw.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const summary = fs.existsSync(path.join(captureDir, 'capture-summary.json')) ? readJson(path.join(captureDir, 'capture-summary.json')) : null;
  checkCapture(rows, summary);
  const ops = operations(openapi);
  const picked = pickExamples(rows, ops);
  const diff = routeDiff(readJson(path.join(captureDir, 'routes.json')), ops);
  const old = previousOutputs(outDir);
  fs.mkdirSync(outDir, { recursive: true });
  for (const f of old) fs.rmSync(path.join(outDir, f));
  for (const group of [...new Set(ops.map(groupOf))].sort()) {
    const examples = Object.fromEntries(ops.filter((op) => groupOf(op) === group).map((op) => [op, picked.examples[op]]));
    fs.writeFileSync(path.join(outDir, `${group}.json`), `${JSON.stringify({ 说明: GENERATED_NOTE, 示例: examples }, null, 2)}\n`);
  }
  fs.writeFileSync(path.join(outDir, COVERAGE_FILE), renderCoverage({ ops, picked, diff, summary }));
  return { operations: ops.length, withSuccess: ops.filter((op) => picked.examples[op].成功).length, records: summary.records };
}

/** 退出码：0 已生成；1 采集结果不能用（什么都没写）；2 用法不对 */
export function main(argv) {
  const [captureDir, outDir] = argv;
  if (!captureDir) {
    console.error('用法：node scripts/reference-examples.mjs <采集文件夹> [输出文件夹]');
    return 2;
  }
  try {
    console.log(JSON.stringify(build(captureDir, outDir ? path.resolve(outDir) : DEFAULT_OUT)));
    return 0;
  } catch (e) {
    if (!(e instanceof CaptureError)) throw e;
    console.error(`没有生成示例库：${e.message}`);
    return 1;
  }
}

if (isMain(import.meta.url)) process.exit(main(process.argv.slice(2)));
