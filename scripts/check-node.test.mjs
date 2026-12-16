import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { problem, readable, satisfies, required } from './check-node.mjs';

// PLAN-015-v1-B2（R-P2-26）：Node 版本只按根 package.json 的 engines.node 检查。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts/check-node.mjs');
const HOOK = path.join(ROOT, 'scripts/hooks/stop-tests.sh');

const made = [];
afterAll(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

describe('satisfies', () => {
  it('^24.15.0：24.15 起的 24.x 通过', () => {
    for (const v of ['24.15.0', '24.22.2', 'v24.15.1']) expect(satisfies(v, '^24.15.0')).toBe(true);
    for (const v of ['23.11.0', '24.14.9', '25.0.0', '22.22.2', '26.13.0']) expect(satisfies(v, '^24.15.0')).toBe(false);
  });
  it('用 || 连接的多个范围，符合其一就通过', () => {
    expect(satisfies('22.22.2', '^22.22.2 || ^24.15.0')).toBe(true);
    expect(satisfies('24.15.0', '^22.22.2 || ^24.15.0')).toBe(true);
    expect(satisfies('23.11.0', '^22.22.2 || ^24.15.0')).toBe(false);
  });
  it('看不懂的写法一律不通过（宁可停下）', () => {
    for (const r of ['>=24', '24.x', '~24.15.0', '^24', '', '^24.15.0 || >=26']) expect(satisfies('24.22.2', r)).toBe(false);
    expect(satisfies('24.22.2-nightly', '^24.15.0')).toBe(false);
  });
});

describe('required', () => {
  it('读根 package.json 的 engines.node', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    expect(required(ROOT)).toBe(pkg.engines.node);
  });
  it('没有 engines.node 时报错', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-node-'));
    made.push(d);
    fs.writeFileSync(path.join(d, 'package.json'), '{"name":"x"}');
    expect(() => required(d)).toThrow(/engines\.node/);
  });
});

describe('命令行', () => {
  it('当前 Node 符合要求时退出码 0', () => {
    expect(() => execFileSync(process.execPath, [SCRIPT], { stdio: 'pipe' })).not.toThrow();
  });
  it('不符合时说明需要的版本和当前版本；符合时没有说明', () => {
    const msg = problem('23.11.0', ROOT);
    expect(msg).toContain('23.11.0');
    expect(msg).toContain(required(ROOT));
    expect(problem(process.version, ROOT)).toBeNull();
  });
  it('写法看不懂时单独说明，不说成“版本不对”（审查低 1）', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-node-'));
    made.push(d);
    fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ engines: { node: '>=24' } }));
    expect(readable('>=24')).toBe(false);
    expect(readable('^22.22.2 || ^24.15.0')).toBe(true);
    const msg = problem('24.22.2', d);
    expect(msg).toContain('写法看不懂');
    expect(msg).not.toContain('版本不对');
  });
  it('package.json 读不出来时也算不符合', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-node-'));
    made.push(d);
    expect(problem('24.22.2', d)).toMatch(/package\.json/);
  });
});

describe('自动快速测试 stop-tests.sh', () => {
  /** 临时项目目录：stop-tests.sh、版本检查、写着 engines 的 package.json、“没有测试在运行”的检查脚本、改过前端和后端的标记 */
  function project(engines) {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-node-'));
    made.push(d);
    fs.mkdirSync(path.join(d, 'scripts/hooks'), { recursive: true });
    fs.mkdirSync(path.join(d, '.claude/hook-state'), { recursive: true });
    fs.copyFileSync(HOOK, path.join(d, 'scripts/hooks/stop-tests.sh'));
    fs.copyFileSync(SCRIPT, path.join(d, 'scripts/check-node.mjs'));
    fs.copyFileSync(path.join(ROOT, 'scripts/is-main.mjs'), path.join(d, 'scripts/is-main.mjs')); // check-node 引用它（ISS-166）
    fs.writeFileSync(path.join(d, 'scripts/tests-busy.mjs'), 'console.log("没有测试在运行");\n');
    fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ engines: { node: engines } }));
    fs.writeFileSync(path.join(d, '.claude/hook-state/changed'), 'frontend\nbackend\n');
    return d;
  }

  it('Node 版本不对：不跑测试、报失败、保留改动标记', () => {
    const d = project('^1.0.0');
    const out = JSON.parse(execFileSync('/bin/sh', [path.join(d, 'scripts/hooks/stop-tests.sh')], { env: { ...process.env, CLAUDE_PROJECT_DIR: d }, encoding: 'utf8' }));
    expect(out.decision).toBe('block');
    expect(out.reason).toContain('Node 版本不对');
    // 是版本检查本身报的（说明里写着需要的版本），不是检查脚本出错退出（ISS-166 测试范围评估）
    expect(out.reason).toContain('需要 ^1.0.0');
    const log = fs.readFileSync(path.join(d, '.claude/hook-state/last-run.log'), 'utf8');
    expect(log).not.toContain('== 单元测试');
    expect(log).not.toContain('== 后台测试');
    expect(fs.existsSync(path.join(d, '.claude/hook-state/changed'))).toBe(true);
  });
});

describe('仓库路径带空格、中文（审查中 1）', () => {
  /** 临时目录 “路径 含空格/仓库”：放检查脚本和写着 engines 的 package.json，直接运行 */
  function run(engines) {
    const d = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vco-node-')), '路径 含空格', '仓库');
    made.push(path.dirname(path.dirname(d)));
    fs.mkdirSync(path.join(d, 'scripts'), { recursive: true });
    fs.copyFileSync(SCRIPT, path.join(d, 'scripts/check-node.mjs'));
    fs.copyFileSync(path.join(ROOT, 'scripts/is-main.mjs'), path.join(d, 'scripts/is-main.mjs'));
    fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ engines: { node: engines } }));
    try {
      execFileSync(process.execPath, [path.join(d, 'scripts/check-node.mjs')], { stdio: 'pipe' });
      return { code: 0, err: '' };
    } catch (e) {
      return { code: e.status, err: String(e.stderr) };
    }
  }

  it('版本符合时通过', () => {
    expect(run(`^${process.versions.node}`)).toEqual({ code: 0, err: '' });
  });
  it('版本不符时说明版本不对（读得到 package.json）', () => {
    const r = run('^1.0.0');
    expect(r.code).toBe(1);
    expect(r.err).toContain('Node 版本不对');
  });
});
