#!/usr/bin/env node
// 报告防错（2026-10-10 用户选 C）：报告中的测试数字和结论只能从证据目录生成，不能手改。
// 用法：
//   node scripts/report-evidence.mjs write <报告.md> <证据目录>   生成 / 更新报告中的“自动生成”区块
//   node scripts/report-evidence.mjs check <报告.md> <证据目录>   核对区块与证据一致（不一致退出码 1，不能交付）
// 证据目录（由 scripts/collect-evidence.sh 生成）：
//   backend.xml（pytest JUnit）、unit.json（vitest JSON）、typecheck.txt（npm run typecheck 的输出，最后一行 exit=退出码）、
//   e2e-results.json（Playwright JSON）、
//   health.json（开发服务健康检查）、real/*.json（真实测试结果，可选；每条记录带 result / status 四种状态之一）、
//   backend-async.xml（可选，ISS-181 S1：VCO_TEST_WORKER_EXECUTOR=async 时的整套后端，pytest JUnit；有就另列一行）。
import fs from 'node:fs';
import path from 'node:path';
import { isMain } from './is-main.mjs';

const START = '<!-- vco:evidence:start -->';
const END = '<!-- vco:evidence:end -->';
const STATES = ['通过', '失败', '受平台限制·未测', '需人工验证'];

const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null);
const rel = (dir, f) => path.relative(process.cwd(), path.join(dir, f));

function backend(dir, file = 'backend.xml') {
  const xml = read(path.join(dir, file));
  if (!xml) return null;
  const m = xml.match(/<testsuite\b[^>]*>/);
  const attr = (k) => Number((m?.[0].match(new RegExp(`\\b${k}="(\\d+)"`)) ?? [])[1] ?? 0);
  const total = attr('tests');
  const failed = attr('failures') + attr('errors');
  const skipped = attr('skipped');
  const names = [...xml.matchAll(/<testcase\b[^>]*name="([^"]+)"[^>]*>\s*<(?:failure|error)\b/g)].map((x) => x[1]);
  return { total, passed: total - failed - skipped, failed, skipped, names };
}

function unit(dir) {
  const t = read(path.join(dir, 'unit.json'));
  if (!t) return null;
  const j = JSON.parse(t);
  const names = (j.testResults ?? []).flatMap((f) => (f.assertionResults ?? []).filter((a) => a.status === 'failed').map((a) => a.fullName ?? a.title));
  return { total: j.numTotalTests, passed: j.numPassedTests, failed: j.numFailedTests, skipped: (j.numPendingTests ?? 0) + (j.numTodoTests ?? 0), names };
}

function typecheck(dir) {
  const t = read(path.join(dir, 'typecheck.txt'));
  if (t === null) return null;
  const exit = (t.trimEnd().split('\n').pop() ?? '').match(/^exit=(\d+)$/)?.[1];
  return { ok: exit === '0', exit: exit ?? '（没有退出码）', errors: (t.match(/error TS\d+/g) ?? []).length };
}

function e2e(dir) {
  const t = read(path.join(dir, 'e2e-results.json'));
  if (!t) return null;
  const j = JSON.parse(t);
  const s = j.stats ?? {};
  const names = [];
  const walk = (suite, trail) => {
    for (const sp of suite.specs ?? []) for (const tc of sp.tests ?? []) if (tc.status === 'unexpected' || tc.status === 'flaky') names.push(`${[...trail, sp.title].join(' › ')}${tc.status === 'flaky' ? '（重试后通过）' : ''}`);
    for (const c of suite.suites ?? []) walk(c, [...trail, c.title].filter(Boolean));
  };
  for (const su of j.suites ?? []) walk(su, [su.title]);
  return { total: (s.expected ?? 0) + (s.unexpected ?? 0) + (s.flaky ?? 0) + (s.skipped ?? 0), passed: s.expected ?? 0, failed: s.unexpected ?? 0, flaky: s.flaky ?? 0, skipped: s.skipped ?? 0, names };
}

function real(dir) {
  const d = path.join(dir, 'real');
  if (!fs.existsSync(d)) return [];
  const rows = [];
  for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.json')).sort()) {
    const j = JSON.parse(fs.readFileSync(path.join(d, f), 'utf8'));
    const recs = Array.isArray(j.results) ? j.results : [j];
    for (const r of recs) {
      const state = r.result ?? r.status;
      rows.push({ file: `real/${f}`, name: r.name ?? f.replace(/\.json$/, ''), state: STATES.includes(state) ? state : `（无四种结果之一：${state ?? '未写'}）`, note: r.platformLimited ?? r.error ?? r.note ?? '' });
    }
  }
  return rows;
}

function health(dir) {
  const t = read(path.join(dir, 'health.json'));
  return t ? JSON.parse(t) : null;
}

const cell = (s) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');

export function render(dir) {
  const b = backend(dir);
  const ba = backend(dir, 'backend-async.xml');
  const u = unit(dir);
  const tc = typecheck(dir);
  const e = e2e(dir);
  const r = real(dir);
  const h = health(dir);
  const line = (label, x, env, file) => {
    if (!x) return `| ${label} | **没有证据文件** | ${env} | — |`;
    // 一项都没跑成（如后端分路时各路一启动就崩溃，结果文件是 0 项）不能写成“0 通过”（PLAN-033 修订 1 D8）
    if (!x.total) return `| ${label} | **没有测试结果（共 0）** | ${env} | \`${rel(dir, file)}\` |`;
    const parts = [`${x.passed} 通过`];
    if (x.failed) parts.push(`**${x.failed} 失败**`);
    if (x.flaky) parts.push(`${x.flaky} 重试后通过`);
    if (x.skipped) parts.push(`${x.skipped} 跳过`);
    return `| ${label} | ${parts.join('，')}（共 ${x.total}） | ${env} | \`${rel(dir, file)}\` |`;
  };
  const out = [
    START,
    '<!-- 本区块由 scripts/report-evidence.mjs 从证据目录生成，不能手改；交付前用 check 核对 -->',
    '',
    '| 测试 | 结果 | 环境 | 证据 |',
    '| --- | --- | --- | --- |',
    line('后台', b, '本机', 'backend.xml'),
    ...(ba ? [line('后台（执行器方式）', ba, '本机', 'backend-async.xml')] : []),
    line('单元', u, '本机', 'unit.json'),
    tc ? `| 类型检查 | ${tc.ok ? `通过（${tc.errors} 个错误）` : `**失败**（${tc.errors} 个错误，退出码 ${tc.exit}）`} | 本机 | \`${rel(dir, 'typecheck.txt')}\` |` : '| 类型检查 | **没有证据文件** | 本机 | — |',
    line('浏览器（含本机样本）', e, '模拟（独立测试服务）', 'e2e-results.json'),
  ];
  for (const x of r) out.push(`| 真实 · ${cell(x.name)} | ${x.state === '通过' ? x.state : `**${x.state}**`}${x.note ? `：${cell(String(x.note).slice(0, 120))}` : ''} | 真实 | \`${rel(dir, x.file)}\` |`);
  out.push(h ? `| 开发服务健康检查 | simulated=${h.simulated} | ${h.simulated === false ? '真实' : '**模拟**'} | \`${rel(dir, 'health.json')}\` |` : '| 开发服务健康检查 | **没有证据文件** | — | — |');
  const none = [['后台', b], ['后台（执行器方式）', ba], ['单元', u], ['浏览器', e]].filter(([, x]) => x && !x.total).map(([l]) => `${l} · 没有测试结果（共 0）`);
  const failed = [...none, ...(b?.names ?? []).map((n) => `后台 · ${n}`), ...(ba?.names ?? []).map((n) => `后台（执行器方式） · ${n}`), ...(u?.names ?? []).map((n) => `单元 · ${n}`), ...(e?.names ?? []).map((n) => `浏览器 · ${n}`)];
  if (failed.length) out.push('', '未通过或重试后通过的测试：', '', ...failed.map((n) => `- ${cell(n)}`));
  out.push(END);
  return out.join('\n');
}

function blockOf(report) {
  const i = report.indexOf(START);
  const j = report.indexOf(END);
  return i >= 0 && j > i ? report.slice(i, j + END.length) : null;
}

export { blockOf };

if (isMain(import.meta.url)) main();

function main() {
  const [cmd, reportFile, dir] = process.argv.slice(2);
  if (!['write', 'check'].includes(cmd) || !reportFile || !dir) {
    console.error('用法：node scripts/report-evidence.mjs write|check <报告.md> <证据目录>');
    process.exit(2);
  }
  const report = read(reportFile) ?? '';
  const fresh = render(dir);
  const old = blockOf(report);
  if (cmd === 'write') {
    const next = old ? report.replace(old, fresh) : `${report.trimEnd()}\n\n${fresh}\n`;
    fs.writeFileSync(reportFile, next);
    console.log(`已写入 ${reportFile}`);
  } else if (old === fresh) {
    console.log('一致：报告中的测试结果与证据目录相符');
  } else {
    console.error(old ? '不一致：报告中的“自动生成”区块与证据目录不符（区块被手改，或证据已更新未重新生成）' : '报告中没有“自动生成”区块');
    process.exit(1);
  }
}
