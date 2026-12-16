import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import { UsageError, checkContract, checkTree, compareDirectives, comparePairs, compareTs, directives, extBuild, extCompare, main } from './comment-only.mjs';

// PLAN-028-v2-R1 T4：只改注释核对（TS / TSX、特殊标记、按 Git 比较、插件构建对比）
const TSX_BEFORE = `/** 组件说明 */
import { useState } from 'react'; // 状态

/** 属性 */
export interface Props {
  /** 标题 */
  title: string; // 必填
  count?: number;
}

// 上限
const LIMIT = 3;

export function Card({ title, count = 0 }: Props) {
  /* 为什么：平台限制 */
  const [open, setOpen] = useState(false); // 初始关闭
  const url = 'https://example.com/a//b'; // 字符串里的 // 不是注释
  return (
    <div className="card">
      {/* 标题行 */}
      <h2>{title}</h2>
      {open && count < LIMIT ? <p>more {url}</p> : null}
      <button onClick={() => setOpen(!open)}>toggle</button>
    </div>
  );
}
`;
const TSX_CLEANED = `import { useState } from 'react';

export interface Props {
  title: string;
  count?: number;
}

const LIMIT = 3;

export function Card({ title, count = 0 }: Props) {
  const [open, setOpen] = useState(false);
  const url = 'https://example.com/a//b';
  return (
    <div className="card">
      <h2>{title}</h2>
      {open && count < LIMIT ? <p>more {url}</p> : null}
      <button onClick={() => setOpen(!open)}>toggle</button>
    </div>
  );
}
`;

const PY_BEFORE = '"""模块说明。"""\nLIMIT = 3  # 上限\n\n\ndef run(n):\n    """说明。"""\n    # 先判断\n    return n > LIMIT\n';
const PY_CLEANED = 'LIMIT = 3\n\n\ndef run(n):\n    return n > LIMIT\n';

const made = [];
afterAll(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

function repo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-comment-only-test-'));
  made.push(dir);
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe', env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  for (const [rel, text] of Object.entries(files)) write(rel, text);
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'base');
  return { dir, write, git, check: (opts = {}) => checkTree({ root: dir, contract: null, ...opts }) };
}

const BASE_FILES = { 'apps/web/src/Card.tsx': TSX_BEFORE, 'services/backend/vco/run.py': PY_BEFORE, 'apps/web/src/data.json': '{"a": 1}\n', 'docs/note.md': 'old\n', 'apps/web/src/other.ts': 'export const x = 1; // x\n' };

describe('TS / TSX 核对', () => {
  it('只删注释（含页面标签里的注释、类型说明）判相同', () => {
    expect(compareTs(TSX_BEFORE, TSX_CLEANED, 'Card.tsx')).toEqual({ ok: true, reason: '' });
    expect(compareTs(TSX_BEFORE, TSX_BEFORE, 'Card.tsx').ok).toBe(true);
  });

  it.each([
    ['count < LIMIT', 'count <= LIMIT', '编译结果不同'],
    ["'https://example.com/a//b'", "'https://example.com/a'", '编译结果不同'],
    ['<p>more {url}</p>', '<p>more  {url}</p>', '编译结果不同'],
    ['<h2>{title}</h2>', '<h2>{title} </h2>', '编译结果不同'],
    ['const LIMIT = 3;', 'let LIMIT = 3;', '编译结果不同'],
    ['useState(false)', 'useState(true)', '编译结果不同'],
    ['className="card"', 'className="card "', '编译结果不同'],
    ['  title: string;', '  title: number;', '编译结果相同，但类型或其他不参与执行的代码不同'],
    ['  count?: number;', '  count: number;', '编译结果相同，但类型或其他不参与执行的代码不同'],
    ['  count?: number;', '  count?: number;\n  extra?: string;', '编译结果相同，但类型或其他不参与执行的代码不同'],
    ['export interface Props', 'interface Props', '编译结果相同，但类型或其他不参与执行的代码不同'],
    ['}: Props) {', '}: Props): unknown {', '编译结果相同，但类型或其他不参与执行的代码不同'],
  ])('改了代码判不同：%s → %s', (from, to, reason) => {
    expect(TSX_CLEANED).toContain(from);
    expect(compareTs(TSX_BEFORE, TSX_CLEANED.replace(from, to), 'Card.tsx')).toEqual({ ok: false, reason });
  });

  it('改坏了语法判不同', () => {
    expect(compareTs(TSX_BEFORE, TSX_CLEANED.replace('const LIMIT = 3;', 'const LIMIT = ;'), 'Card.tsx')).toEqual({ ok: false, reason: '改后的文件编译失败' });
    expect(compareTs('const a = ;', 'const a = 1;', 'a.ts')).toEqual({ ok: false, reason: '改前的文件编译失败' });
  });

  it('注释符号在字符串和模板里时不当注释', () => {
    const before = 'export const a = `x /* y */ ${1 /* 说明 */} // z`;\n';
    expect(compareTs(before, 'export const a = `x /* y */ ${1} // z`;\n', 'a.ts').ok).toBe(true);
    expect(compareTs(before, 'export const a = `x ${1} // z`;\n', 'a.ts').ok).toBe(false);
  });
});

describe('特殊标记注释', () => {
  it('认得各种标记，按出现顺序列出；标记后面的说明文字不算', () => {
    const text = [
      '#!/usr/bin/env node',
      '/// <reference types="vite/client" />',
      '// @vitest-environment jsdom',
      '// @ts-expect-error 类型库缺这个字段',
      'const a = 1; // eslint-disable-line no-console, no-alert -- 调试用',
      'import(/* @vite-ignore */ url);',
      'x = 1  # noqa: E402, F401 说明',
      'y = f()  # type: ignore[arg-type]  # 说明',
      'z = 2  # pragma: no cover',
      '/*! 版权 */',
    ].join('\n');
    expect(directives(text)).toEqual([
      '#!/usr/bin/env node',
      '/// <reference types="vite/client" />',
      '@vitest-environment jsdom',
      '@ts-expect-error',
      'eslint-disable-line no-console, no-alert',
      '@vite-ignore',
      '# noqa: E402, F401',
      '# type: ignore[arg-type]',
      '# pragma: no cover',
      '/*!',
    ]);
  });

  it('只删标记后面的说明文字判相同；删掉、改掉、调换标记判不同', () => {
    const before = 'a = 1  # noqa: E402 导入顺序有意这样\nb = f()  # type: ignore[arg-type]\n';
    expect(compareDirectives(before, 'a = 1  # noqa: E402\nb = f()  # type: ignore[arg-type]\n').ok).toBe(true);
    expect(compareDirectives(before, 'a = 1\nb = f()  # type: ignore[arg-type]\n')).toEqual({ ok: false, reason: '特殊标记注释不同：少了 # noqa: E402' });
    expect(compareDirectives(before, 'a = 1  # noqa: F401\nb = f()  # type: ignore[arg-type]\n').reason).toBe('特殊标记注释不同：少了 # noqa: E402；多了 # noqa: F401');
    expect(compareDirectives(before, 'b = f()  # type: ignore[arg-type]\na = 1  # noqa: E402\n').reason).toBe('特殊标记注释不同：顺序或个数变了');
  });

  it('删了标记时，即使编译结果相同也判不同', () => {
    const before = '// @ts-expect-error 说明\nexport const a: number = "x";\n';
    const [r] = comparePairs([{ file: 'a.ts', before, after: 'export const a: number = "x";\n' }]);
    expect(r).toEqual({ file: 'a.ts', kind: 'ts', ok: false, reason: '特殊标记注释不同：少了 @ts-expect-error' });
  });
});

describe('特殊标记注释管的代码行', () => {
  it.each([
    ['a = f()  # noqa: E402\nb = g()\n', 'a = f()\nb = g()  # noqa: E402\n', '# noqa: E402'],
    ['a = f()  # type: ignore[arg-type]\nb = g()\n', 'a = f()\nb = g()  # type: ignore[arg-type]\n', '# type: ignore[arg-type]'],
    ['// @ts-expect-error\nconst a: number = "x";\nconst b = 1;\n', 'const a: number = "x";\n// @ts-expect-error\nconst b = 1;\n', '@ts-expect-error'],
    ['// eslint-disable-next-line no-console\nconsole.log(1);\nrun();\n', 'console.log(1);\n// eslint-disable-next-line no-console\nrun();\n', 'eslint-disable-next-line no-console'],
  ])('标记挪到另一行代码上判不同', (before, after, mark) => {
    expect(compareDirectives(before, after)).toEqual({ ok: false, reason: `特殊标记注释管的那行代码变了：${mark}` });
  });

  it.each([
    ['a = f()  # noqa: E402\n', '# noqa: E402\na = f()\n'],
    ['const a = 1; // eslint-disable-line no-console\n', '// eslint-disable-line no-console\nconst a = 1;\n'],
    ['// @ts-expect-error\nconst a: number = "x";\n', 'const a: number = "x"; // @ts-expect-error\n'],
  ])('标记从同一行挪到单独一行（或反过来）判不同', (before, after) => {
    expect(compareDirectives(before, after).ok).toBe(false);
  });

  it('只删标记旁边的普通注释和空行判相同', () => {
    const before = '// 说明一\n// @ts-expect-error 类型库缺字段\n\n// 说明二\nconst a: number = "x"; // 行尾说明\nb = f()  # noqa: E402 说明\n';
    const after = '// @ts-expect-error\nconst a: number = "x";\nb = f()  # noqa: E402\n';
    expect(compareDirectives(before, after)).toEqual({ ok: true, reason: '' });
  });

  it('大写的 NOQA 和清单里补的几种标记也认得', () => {
    expect(directives('x = 1  # NOQA\ny = 2  # noinspection PyBroadException\n/* eslint-env node */\n/* global chrome */\n// @refresh reset\nz: T = v  # type: Dict[str, int]\n')).toEqual([
      '# NOQA',
      '# noinspection PyBroadException',
      'eslint-env node',
      '/* global chrome',
      '@refresh reset',
      '# type: Dict[str, int]',
    ]);
    expect(compareDirectives('z = v  # type: Dict[str, int]\n', 'z = v  # type: Dict[str, str]\n').ok).toBe(false);
  });
});

describe('一对一对比较', () => {
  it('编译器处理不了的文件（.d.ts）判不合格，不让整批中断', () => {
    const [r] = comparePairs([{ file: 'packages/contracts/src/api.d.ts', before: 'export interface A { a: string }\n', after: 'export interface A { a: string } // x\n' }]);
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/^编译器没能处理这个文件/);
  });

  it('TS、Python 各自核对；其他类型的文件一律不合格', () => {
    const results = comparePairs([
      { file: 'apps/web/src/Card.tsx', before: TSX_BEFORE, after: TSX_CLEANED },
      { file: 'services/backend/vco/run.py', before: PY_BEFORE, after: PY_CLEANED },
      { file: 'services/backend/vco/bad.py', before: PY_BEFORE, after: PY_CLEANED.replace('n > LIMIT', 'n >= LIMIT') },
      { file: 'apps/web/src/data.json', before: '{}', after: '{}' },
    ]);
    expect(results).toEqual([
      { file: 'apps/web/src/Card.tsx', kind: 'ts', ok: true, reason: '' },
      { file: 'services/backend/vco/run.py', kind: 'py', ok: true, reason: '' },
      { file: 'services/backend/vco/bad.py', kind: 'py', ok: false, reason: '程序结构不同' },
      { file: 'apps/web/src/data.json', kind: 'other', ok: false, reason: '这类文件不在只改注释的范围内，不应有改动' },
    ]);
  });

  it('命令行 --pair：合格退出码 0，不合格 1，用法不对 2', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-comment-only-pair-'));
    made.push(dir);
    fs.writeFileSync(path.join(dir, 'a.ts'), 'export const a = 1; // a\n');
    fs.writeFileSync(path.join(dir, 'b.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(dir, 'c.ts'), 'export const a = 2;\n');
    const quiet = (argv) => {
      const { log, error } = console;
      console.log = console.error = () => {};
      try {
        return main(argv);
      } finally {
        Object.assign(console, { log, error });
      }
    };
    expect(quiet(['--pair', path.join(dir, 'a.ts'), path.join(dir, 'b.ts')])).toBe(0);
    expect(quiet(['--pair', path.join(dir, 'a.ts'), path.join(dir, 'c.ts')])).toBe(1);
    expect(quiet(['--pair', path.join(dir, 'a.ts')])).toBe(2);
    expect(quiet(['--unknown'])).toBe(2);
  });
});

describe('按 Git 比较一批改动', () => {
  it('没有改动：合格，核对 0 个文件', () => {
    expect(repo(BASE_FILES).check()).toMatchObject({ ok: true, checked: 0, failed: 0, outOfScope: [], files: [] });
  });

  it('只清理注释、同时改了文档：合格，文档不算', () => {
    const r = repo(BASE_FILES);
    r.write('apps/web/src/Card.tsx', TSX_CLEANED);
    r.write('services/backend/vco/run.py', PY_CLEANED);
    r.write('docs/note.md', 'new\n');
    r.write('docs/reference/api.md', '# 新说明书\n');
    const result = r.check();
    expect(result).toMatchObject({ ok: true, checked: 2, failed: 0, contract: { ok: true } });
    expect(result.files.map((f) => f.file)).toEqual(['apps/web/src/Card.tsx', 'services/backend/vco/run.py']);
    expect(result.base).toMatch(/^[0-9a-f]{40}$/);
  });

  it('混进代码改动、其他类型文件的改动、新增或删除文件：不合格并逐个指出', () => {
    const r = repo(BASE_FILES);
    r.write('apps/web/src/Card.tsx', TSX_CLEANED.replace('count < LIMIT', 'count > LIMIT'));
    r.write('apps/web/src/data.json', '{"a": 2}\n');
    r.write('apps/web/src/new.ts', 'export const n = 1;\n');
    fs.rmSync(path.join(r.dir, 'apps/web/src/other.ts'));
    const result = r.check();
    expect(result.ok).toBe(false);
    expect(Object.fromEntries(result.files.map((f) => [f.file, f.reason]))).toEqual({
      'apps/web/src/Card.tsx': '编译结果不同',
      'apps/web/src/data.json': '这类文件不在只改注释的范围内，不应有改动',
      'apps/web/src/new.ts': '新增的文件（这一批不应该有）',
      'apps/web/src/other.ts': '删除的文件（这一批不应该有）',
    });
    expect(result.failed).toBe(4);
  });

  it('指定路径时只核对路径内的，路径外的改动列出来不核对', () => {
    const r = repo(BASE_FILES);
    r.write('apps/web/src/Card.tsx', TSX_CLEANED);
    r.write('services/backend/vco/run.py', PY_CLEANED.replace('LIMIT = 3', 'LIMIT = 4'));
    const result = r.check({ scope: ['apps/web'] });
    expect(result).toMatchObject({ ok: true, checked: 1, outOfScope: ['services/backend/vco/run.py'] });
    expect(r.check({ scope: ['apps/web', 'services/backend/vco/run.py'] })).toMatchObject({ ok: false, checked: 2, failed: 1 });
    expect(() => r.check({ scope: ['apps/we'] })).toThrow(UsageError);
  });

  it('可以和更早的版本比较', () => {
    const r = repo(BASE_FILES);
    const first = r.git('rev-parse', 'HEAD').toString().trim();
    r.write('apps/web/src/Card.tsx', TSX_CLEANED);
    r.git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qam', 'clean');
    expect(r.check()).toMatchObject({ checked: 0 });
    expect(r.check({ base: first })).toMatchObject({ ok: true, checked: 1, base: first });
  });

  it('路径写法不同（./、结尾带 /、绝对路径）核对的是同一批文件', () => {
    const r = repo(BASE_FILES);
    r.write('apps/web/src/Card.tsx', TSX_CLEANED.replace('count < LIMIT', 'count > LIMIT'));
    for (const scope of [['./apps/web'], ['apps/web/'], [path.join(r.dir, 'apps/web')], ['apps/web/src/../src/Card.tsx']]) {
      expect(r.check({ scope })).toMatchObject({ ok: false, checked: 1, failed: 1, scope: [scope[0].endsWith('Card.tsx') ? 'apps/web/src/Card.tsx' : 'apps/web'] });
    }
  });

  it('路径不存在或在仓库外：用法不对，不显示合格', () => {
    const r = repo(BASE_FILES);
    r.write('services/backend/vco/run.py', PY_CLEANED.replace('LIMIT = 3', 'LIMIT = 4'));
    expect(() => r.check({ scope: ['services/backnd'] })).toThrow(/路径不存在/);
    expect(() => r.check({ scope: ['../outside'] })).toThrow(/路径不在仓库里/);
    expect(() => r.check({ scope: [os.tmpdir()] })).toThrow(UsageError);
    expect(() => r.check({ scope: ['.'] })).toThrow(/路径不能是整个仓库/);
    expect(() => r.check({ scope: ['Services/backend', 'apps/web'] })).toThrow(/路径不存在/);
    fs.rmSync(path.join(r.dir, 'apps/web/src/other.ts'));
    expect(r.check({ scope: ['apps/web/src/other.ts'] })).toMatchObject({ ok: false, checked: 1 });
  });

  it('给的路径里没有改动、路径外有改动：不合格并提醒核对路径', () => {
    const r = repo(BASE_FILES);
    r.write('services/backend/vco/run.py', PY_CLEANED.replace('LIMIT = 3', 'LIMIT = 4'));
    const result = r.check({ scope: ['apps/web'] });
    expect(result).toMatchObject({ ok: false, checked: 0, outOfScope: ['services/backend/vco/run.py'] });
    expect(result.problems).toEqual(['给的路径里没有任何改动，而路径外有改动：请核对路径有没有写错']);
  });

  it('版本不存在、版本写成 git 选项：用法不对，不执行', () => {
    const r = repo(BASE_FILES);
    r.write('services/backend/vco/run.py', PY_CLEANED.replace('LIMIT = 3', 'LIMIT = 4'));
    const leak = path.join(r.dir, 'leak.txt');
    expect(() => r.check({ base: `--output=${leak}` })).toThrow(/找不到要比较的版本/);
    expect(fs.existsSync(leak)).toBe(false);
    expect(() => r.check({ base: '--cached' })).toThrow(UsageError);
    expect(() => r.check({ base: 'no-such-branch' })).toThrow(UsageError);
  });

  it('由代码生成的文件有改动：不管给没给路径都不合格', () => {
    const r = repo({ ...BASE_FILES, 'packages/contracts/src/openapi.json': '{"a": 1}\n', 'packages/contracts/src/api.d.ts': 'export type A = 1;\n' });
    r.write('services/backend/vco/run.py', PY_CLEANED);
    r.write('packages/contracts/src/openapi.json', '{"a": 2}\n');
    const same = () => ({ ok: true, reason: '' });
    for (const scope of [[], ['services/backend']]) {
      const result = r.check({ scope, contract: same });
      expect(result.ok).toBe(false);
      expect(result.problems).toEqual(['由代码生成的文件有改动：packages/contracts/src/openapi.json（清理注释的一批里不应该重新生成它们）']);
    }
  });

  it('只在文件开头加了 BOM：不合格', () => {
    const r = repo(BASE_FILES);
    r.write('apps/web/src/other.ts', '\uFEFFexport const x = 1; // x\n');
    expect(r.check()).toMatchObject({ ok: false, checked: 1, failed: 1, files: [{ reason: '文件开头的 BOM 变了' }] });
  });

  it('只改了权限位、文件不是合法的 UTF-8：不合格', () => {
    const r = repo({ ...BASE_FILES, 'apps/web/src/latin.ts': Buffer.from([0x63, 0x6f, 0x6e, 0x73, 0x74, 0x20, 0x61, 0x20, 0x3d, 0x20, 0x27, 0xe9, 0x27, 0x3b, 0x0a]) });
    fs.chmodSync(path.join(r.dir, 'apps/web/src/other.ts'), 0o755);
    r.write('apps/web/src/latin.ts', Buffer.from([0x63, 0x6f, 0x6e, 0x73, 0x74, 0x20, 0x61, 0x20, 0x3d, 0x20, 0x27, 0xe8, 0x27, 0x3b, 0x0a]));
    expect(Object.fromEntries(r.check().files.map((f) => [f.file, f.reason]))).toEqual({
      'apps/web/src/latin.ts': '文件不是合法的 UTF-8 文字，没法比较',
      'apps/web/src/other.ts': '文件的权限位变了',
    });
  });

  it('命令行：--base、--out、路径都生效；用法不对退出码 2', () => {
    const r = repo(BASE_FILES);
    const first = r.git('rev-parse', 'HEAD').toString().trim();
    r.write('apps/web/src/Card.tsx', TSX_CLEANED);
    const out = path.join(r.dir, 'result.json');
    const quiet = (argv) => {
      const { log, error } = console;
      console.log = console.error = () => {};
      try {
        return main(argv, { root: r.dir, contract: () => ({ ok: true, reason: '' }) });
      } finally {
        Object.assign(console, { log, error });
      }
    };
    expect(quiet(['--base', first, '--out', out, 'apps/web'])).toBe(0);
    expect(JSON.parse(fs.readFileSync(out, 'utf8'))).toMatchObject({ ok: true, base: first, scope: ['apps/web'], checked: 1 });
    fs.rmSync(out);
    r.write('apps/web/src/Card.tsx', TSX_CLEANED.replace('count < LIMIT', 'count > LIMIT'));
    expect(quiet(['apps/web'])).toBe(1);
    expect(quiet(['--base', 'no-such-branch'])).toBe(2);
    expect(quiet(['apps/nothing'])).toBe(2);
    expect(quiet(['--base'])).toBe(2);
  });

  it('接口定义文件核对不过时，整批不合格', () => {
    const r = repo(BASE_FILES);
    r.write('services/backend/vco/run.py', PY_CLEANED);
    const result = r.check({ contract: () => ({ ok: false, reason: '不同' }) });
    expect(result).toMatchObject({ ok: false, failed: 0, contract: { ok: false, reason: '不同' } });
  });
});

describe('插件构建对比', () => {
  const build = (buildId, files) => ({ buildId, files });
  it('编号和每个文件的指纹都相同才合格', () => {
    expect(extCompare(build('aaaa1111', { 'sw.js': '1', 'manifest.json': '2' }), build('aaaa1111', { 'sw.js': '1', 'manifest.json': '2' }))).toEqual({ ok: true, buildIds: ['aaaa1111', 'aaaa1111'], files: 2, different: [] });
    expect(extCompare(build('aaaa1111', { 'sw.js': '1' }), build('bbbb2222', { 'sw.js': '9', 'new.js': '3' }))).toEqual({ ok: false, buildIds: ['aaaa1111', 'bbbb2222'], files: 2, different: ['new.js', 'sw.js'] });
    expect(extCompare(build('aaaa1111', { 'sw.js': '1' }), build('aaaa1111', { 'sw.js': '2' })).ok).toBe(false);
  });
});

const ROOT = path.resolve(import.meta.dirname, '..');
const HAS_BACKEND = fs.existsSync(path.join(ROOT, 'services/backend/.venv/bin/python')) && !process.env.VCO_PYTHON;

describe.skipIf(!HAS_BACKEND)('接口定义文件核对（真的按后端代码生成，需要本机后端环境）', () => {
  it('现在的代码生成的和仓库里存的相同', () => {
    expect(checkContract()).toEqual({ ok: true, reason: '' });
  }, 60_000);

  it('改了接口函数或数据格式定义上的说明文字：不同', () => {
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-contract-copy-'));
    made.push(copy);
    fs.cpSync(path.join(ROOT, 'services/backend/vco'), path.join(copy, 'services/backend/vco'), { recursive: true, filter: (src) => !src.endsWith('__pycache__') });
    fs.cpSync(path.join(ROOT, 'packages/contracts/src'), path.join(copy, 'packages/contracts/src'), { recursive: true });
    const before = process.env.PYTHONPATH;
    process.env.PYTHONPATH = path.join(copy, 'services/backend');
    try {
      expect(checkContract(copy)).toEqual({ ok: true, reason: '' });
      const edit = (rel, find) => {
        const file = path.join(copy, 'services/backend/vco', rel);
        const text = fs.readFileSync(file, 'utf8');
        const at = text.indexOf(find);
        expect(at).toBeGreaterThan(-1);
        fs.writeFileSync(file, `${text.slice(0, at)}（试改）${text.slice(at)}`);
        return () => fs.writeFileSync(file, text);
      };
      const undo = edit('api/main.py', '注册与登录的输入规则');
      expect(checkContract(copy)).toMatchObject({ ok: false, reason: expect.stringContaining('openapi.json') });
      undo();
      expect(checkContract(copy).ok).toBe(true);
    } finally {
      if (before === undefined) delete process.env.PYTHONPATH;
      else process.env.PYTHONPATH = before;
    }
  }, 120_000);
});

describe('插件构建到临时文件夹', () => {
  it('同样的代码构建两次，编号和文件指纹相同；不动 apps/extension/dist', () => {
    const dist = path.join(ROOT, 'apps/extension/dist');
    const stamp = () => (fs.existsSync(dist) ? fs.statSync(dist).mtimeMs : null);
    const before = stamp();
    const a = extBuild();
    const b = extBuild();
    expect(a.buildId).toMatch(/^[0-9a-f]{8}$/);
    expect(Object.keys(a.files)).toContain('manifest.json');
    expect(extCompare(a, b)).toMatchObject({ ok: true, different: [] });
    expect(stamp()).toBe(before);
  }, 180_000);
});
