import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

// ISS-166 / PLAN-022-v1：脚本判断“是不是被直接运行”按真实路径比较；经链接、相对路径、路径带空格中文运行时也真的做事。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS = ['tests-busy.mjs', 'report-evidence.mjs', 'release-check.mjs', 'check-node.mjs'];

const made = [];
afterAll(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});
function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-main-'));
  made.push(d);
  return d;
}
/** 指向整个仓库的链接（链接名带空格和中文） */
function repoLink() {
  const link = path.join(tmp(), '仓库 链接');
  fs.symlinkSync(ROOT, link);
  return link;
}
function run(file, args = [], cwd = ROOT) {
  const r = spawnSync(process.execPath, [file, ...args], { cwd, encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

describe('isMain', () => {
  const load = () => import('./is-main.mjs');
  const self = pathToFileURL(path.join(ROOT, 'scripts/is-main.mjs')).href;

  it('直接路径、相对路径、经链接都认得出', async () => {
    const { isMain } = await load();
    expect(isMain(self, path.join(ROOT, 'scripts/is-main.mjs'))).toBe(true);
    expect(isMain(self, path.relative(process.cwd(), path.join(ROOT, 'scripts/is-main.mjs')))).toBe(true);
    expect(isMain(self, path.join(repoLink(), 'scripts/is-main.mjs'))).toBe(true);
    expect(isMain(self, path.join(ROOT, 'scripts/../scripts/is-main.mjs'))).toBe(true);
  });
  it('别的文件、空、不存在的文件都不算', async () => {
    const { isMain } = await load();
    expect(isMain(self, path.join(ROOT, 'scripts/check-node.mjs'))).toBe(false);
    expect(isMain(self, undefined)).toBe(false);
    expect(isMain(self, '')).toBe(false);
    expect(isMain(self, path.join(ROOT, 'scripts/没有这个文件.mjs'))).toBe(false);
  });
  it('路径带空格和中文', async () => {
    const { isMain } = await load();
    const d = path.join(tmp(), '路径 含空格');
    fs.mkdirSync(d);
    const f = path.join(d, '脚本.mjs');
    fs.writeFileSync(f, '');
    expect(isMain(pathToFileURL(f).href, f)).toBe(true);
  });
});

describe('经链接路径运行时真的做事（改前：什么都不做、退出码 0）', () => {
  it('tests-busy：有结论（0 没有 / 1 有），不是无输出', () => {
    const r = run(path.join(repoLink(), 'scripts/tests-busy.mjs'));
    expect([0, 1]).toContain(r.code);
    expect(r.out).toMatch(/没有测试在运行|有测试在运行/);
  });
  it('report-evidence：不带参数时报用法、退出码 2', () => {
    const r = run(path.join(repoLink(), 'scripts/report-evidence.mjs'));
    expect(r.code).toBe(2);
    expect(r.out).toContain('用法');
  });
  it('release-check：有核对结果', () => {
    const r = run(path.join(repoLink(), 'scripts/release-check.mjs'));
    expect(r.out).toMatch(/[✓✗]/);
  });
  it('check-node：经链接运行、版本要求不符时报错', () => {
    const d = tmp();
    fs.mkdirSync(path.join(d, 'scripts'));
    for (const f of ['check-node.mjs', 'is-main.mjs']) if (fs.existsSync(path.join(ROOT, 'scripts', f))) fs.copyFileSync(path.join(ROOT, 'scripts', f), path.join(d, 'scripts', f));
    fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ engines: { node: '^1.0.0' } }));
    const link = path.join(tmp(), '项目 链接');
    fs.symlinkSync(d, link);
    const r = run(path.join(link, 'scripts/check-node.mjs'));
    expect(r.code).toBe(1);
    expect(r.out).toContain('需要 ^1.0.0');
  });
  it('按相对路径运行也照常（与改前相同）', () => {
    const r = run('scripts/report-evidence.mjs');
    expect(r.code).toBe(2);
  });
});

describe('被别的文件引用时不自己运行', () => {
  it('从另一个文件（含经链接路径）引用 4 个脚本：没有输出、退出码 0', () => {
    const link = repoLink();
    for (const base of [ROOT, link]) {
      const f = path.join(tmp(), 'use.mjs');
      fs.writeFileSync(f, SCRIPTS.map((s) => `await import(${JSON.stringify(pathToFileURL(path.join(base, 'scripts', s)).href)});`).join('\n'));
      expect(run(f)).toEqual({ code: 0, out: '' });
    }
  });
});
