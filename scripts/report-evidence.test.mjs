import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { render } from './report-evidence.mjs';

/** 造一个证据目录：后台 1 项失败、单元全过、类型检查通过、浏览器 1 项失败、真实 1 项受平台限制、健康检查真实 */
function evidence() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-ev-'));
  fs.writeFileSync(path.join(d, 'backend.xml'), '<testsuites><testsuite name="pytest" errors="0" failures="1" skipped="0" tests="3"><testcase name="test_a"/><testcase name="test_b"><failure message="x"/></testcase><testcase name="test_c"/></testsuite></testsuites>');
  fs.writeFileSync(path.join(d, 'unit.json'), JSON.stringify({ numTotalTests: 2, numPassedTests: 2, numFailedTests: 0, numPendingTests: 0, testResults: [] }));
  fs.writeFileSync(path.join(d, 'typecheck.txt'), 'exit=0\n');
  fs.writeFileSync(path.join(d, 'e2e-results.json'), JSON.stringify({ stats: { expected: 1, unexpected: 1, flaky: 0, skipped: 0 }, suites: [{ title: 'f.spec.ts', specs: [{ title: '主流程', tests: [{ status: 'unexpected' }] }, { title: '其他', tests: [{ status: 'expected' }] }] }] }));
  fs.mkdirSync(path.join(d, 'real'));
  fs.writeFileSync(path.join(d, 'real', 'smoke.json'), JSON.stringify({ name: 'yt-ted', result: '受平台限制·未测', platformLimited: 'YouTube 未给出人工字幕' }));
  fs.writeFileSync(path.join(d, 'health.json'), JSON.stringify({ status: 'ok', simulated: false }));
  return d;
}

const CLI = path.join(path.dirname(new URL(import.meta.url).pathname), 'report-evidence.mjs');
const run = (...a) => {
  try {
    return { code: 0, out: execFileSync('node', [CLI, ...a], { encoding: 'utf8', stdio: 'pipe' }) };
  } catch (e) {
    return { code: e.status, out: String(e.stderr) };
  }
};

describe('报告防错：测试结果只从证据目录生成（选 C）', () => {
  it('数字、失败项名称、真实 / 模拟与四种结果都来自证据文件', () => {
    const md = render(evidence());
    expect(md).toContain('| 后台 | 2 通过，**1 失败**（共 3） | 本机 |');
    expect(md).toContain('| 单元 | 2 通过（共 2） | 本机 |');
    expect(md).toContain('| 类型检查 | 通过（0 个错误） | 本机 |');
    expect(md).toContain('| 浏览器（含本机样本） | 1 通过，**1 失败**（共 2） | 模拟（独立测试服务） |');
    expect(md).toContain('| 真实 · yt-ted | **受平台限制·未测**：YouTube 未给出人工字幕 | 真实 |');
    expect(md).toContain('| 开发服务健康检查 | simulated=false | 真实 |');
    expect(md).toContain('- 后台 · test_b');
    expect(md).toContain('- 浏览器 · f.spec.ts › 主流程');
  });

  it('缺证据文件时写明“没有证据文件”，不编数字', () => {
    const md = render(fs.mkdtempSync(path.join(os.tmpdir(), 'vco-ev-empty-')));
    expect(md).toContain('| 后台 | **没有证据文件** |');
    expect(md).toContain('| 类型检查 | **没有证据文件** |');
    expect(md).not.toMatch(/\d+ 通过/);
  });

  it('类型检查失败或没跑完（没有退出码）时写明失败与错误个数（B1）', () => {
    const d = evidence();
    fs.writeFileSync(path.join(d, 'typecheck.txt'), "src/a.ts(1,1): error TS2345: x\nsrc/b.ts(2,2): error TS2339: y\nexit=2\n");
    expect(render(d)).toContain('| 类型检查 | **失败**（2 个错误，退出码 2） | 本机 |');
    fs.writeFileSync(path.join(d, 'typecheck.txt'), 'src/a.ts(1,1): error TS2345: x\n');
    expect(render(d)).toContain('| 类型检查 | **失败**（1 个错误，退出码 （没有退出码）） | 本机 |');
  });

  it('write 生成区块；check 一致时通过；手改区块中的数字后 check 不通过', () => {
    const d = evidence();
    const report = path.join(d, 'report.md');
    fs.writeFileSync(report, '# 报告\n\n正文。\n');
    expect(run('write', report, d).code).toBe(0);
    expect(run('check', report, d).code).toBe(0);
    fs.writeFileSync(report, fs.readFileSync(report, 'utf8').replace('2 通过，**1 失败**（共 3）', '3 通过（共 3）'));
    expect(run('check', report, d).code).toBe(1);
    expect(run('write', report, d).code).toBe(0); // 重新生成后恢复一致，正文不受影响
    expect(fs.readFileSync(report, 'utf8')).toContain('正文。');
    expect(run('check', report, d).code).toBe(0);
  });

  it('有 backend-async.xml（ISS-181 S1：执行器方式整套后端）时另列一行，失败项名称也列出；没有时不列', () => {
    const d = evidence();
    expect(render(d)).not.toContain('执行器方式');
    fs.writeFileSync(path.join(d, 'backend-async.xml'), '<testsuites><testsuite name="pytest" errors="0" failures="1" skipped="0" tests="4"><testcase name="test_x"><failure message="x"/></testcase><testcase name="test_y"/><testcase name="test_z"/><testcase name="test_w"/></testsuite></testsuites>');
    const md = render(d);
    expect(md).toContain('| 后台（执行器方式） | 3 通过，**1 失败**（共 4） | 本机 |');
    expect(md).toContain('- 后台（执行器方式） · test_x');
  });

  it('一组测试“共 0 项”时加粗写明没有测试结果，并列进未通过名单（PLAN-033 修订 1 D8：后端分路时各路一启动就崩溃，结果文件是 0 项）', () => {
    const d = evidence();
    // 与实际崩溃时写出的结果文件同样格式（docs/m8/PLAN-033/phase2/p3-review-crash.xml）
    fs.writeFileSync(path.join(d, 'backend.xml'), '<?xml version="1.0" encoding="utf-8"?><testsuites name="pytest tests"><testsuite name="pytest" errors="0" failures="0" skipped="0" tests="0" time="0.906" timestamp="2026-11-22T22:58:00.093178+09:00" hostname="h" /></testsuites>');
    fs.writeFileSync(path.join(d, 'unit.json'), JSON.stringify({ numTotalTests: 0, numPassedTests: 0, numFailedTests: 0, numPendingTests: 0, testResults: [] }));
    const md = render(d);
    expect(md).toContain('| 后台 | **没有测试结果（共 0）** | 本机 | `');
    expect(md).toContain('| 单元 | **没有测试结果（共 0）** | 本机 | `');
    expect(md).toContain('- 后台 · 没有测试结果（共 0）');
    expect(md).toContain('- 单元 · 没有测试结果（共 0）');
    expect(md).not.toMatch(/(^|\D)0 通过/m);
    expect(md).toContain('| 浏览器（含本机样本） | 1 通过，**1 失败**（共 2） |'); // 不是 0 项的照旧
  });
});
