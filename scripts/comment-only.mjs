#!/usr/bin/env node
// 只改注释核对（PLAN-028-v2-R1）：证明一批改动只动了注释，程序内容完全相同。用法见 docs/reference/README.md“维护规则”。
//   node scripts/comment-only.mjs [--base <版本，默认 HEAD>] [--out <结果文件>] [只核对这些路径…]
//   node scripts/comment-only.mjs --pair <改前文件> <改后文件>
//   node scripts/comment-only.mjs ext-build <结果文件>          按现在的代码把插件构建到临时文件夹，记下构建编号和每个文件的指纹
//   node scripts/comment-only.mjs ext-compare <结果文件 1> <结果文件 2>
// 退出码：0 合格；1 不合格；2 用法不对（含版本或路径不存在）。拿不准的一律判不合格。
// 后端 Python 默认用 services/backend/.venv/bin/python，可用环境变量 VCO_PYTHON 指定。
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { buildId } from '../apps/extension/scripts/build-id.mjs';
import { isMain } from './is-main.mjs';
import { isDoc } from './pre-commit.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PY_TOOL = path.join(ROOT, 'scripts/comment_only_py.py');
const BACKEND = path.join(ROOT, 'services/backend');
const EXT = path.join(ROOT, 'apps/extension');
const CONTRACTS = path.join(ROOT, 'packages/contracts');
/** 由后端代码生成、仓库里存着的文件：接口函数和数据格式定义上的说明文字会写进这里 */
const CONTRACT_FILES = ['openapi.json', 'error-codes.json'];
/** 清理注释的一批里不许有改动的生成文件（重新生成后，“按现在的代码生成的和存的相同”就核对不出说明文字被改了） */
const GENERATED_FILES = [...CONTRACT_FILES, 'api.d.ts'].map((f) => `packages/contracts/src/${f}`);

/** 用法不对：给的版本或路径不存在等，退出码 2 */
export class UsageError extends Error {}
const TS_EXT = ['.ts', '.tsx', '.mts', '.cts'];
const PY_EXT = ['.py'];
/** 构建插件时会改变结果的环境变量：对比时一律不带，按开发版默认值构建 */
const EXT_BUILD_ENV = ['VCO_EXT_OUT', 'VCO_SERVER_ORIGIN', 'VCO_STORE_BUILD', 'VCO_RELEASE_BUILD', 'NODE_ENV'];

/** 特殊标记注释：会影响类型检查、代码检查、打包或运行，不是普通注释。每个文件里改前改后必须按顺序完全相同 */
export const DIRECTIVES = [
  /@ts-(?:ignore|expect-error|nocheck|check)\b/g,
  /\beslint-(?:disable(?:-next-line|-line)?|enable)\b(?:[ \t]+[\w@/-]+(?:,[ \t]*[\w@/-]+)*)?/g,
  /@vite-ignore\b/g,
  /@vitest-environment[ \t]+[\w-]+/g,
  /\/\/\/[ \t]*<(?:reference|amd-module|amd-dependency)\b[^>\n]*>/g,
  /[@#]__(?:PURE|NO_SIDE_EFFECTS)__/g,
  /\/\*!/g,
  /@(?:license|preserve|jsxImportSource|jsxRuntime|jsxFrag|jsx)\b(?:[ \t]+[\w./@-]+)?/g,
  /\b(?:istanbul|v8|c8)[ \t]+ignore\b(?:[ \t]+(?:next|file|start|stop|if|else))?(?:[ \t]+\d+)?/g,
  /\b(?:prettier|biome)-ignore\b/g,
  /\bwebpack[A-Z]\w*:/g,
  /[#@][ \t]*sourceMappingURL=\S+/g,
  /\beslint-env\b[ \t]+[\w, -]+|\/\*[ \t]*globals?\b[^*\n]*/g,
  /@refresh[ \t]+reset\b/g,
  /#[ \t]*noqa\b(?::[ \t]*[A-Z]+[0-9]+(?:[ \t]*,[ \t]*[A-Z]+[0-9]+)*)?/gi,
  /#[ \t]*type:[ \t]*(?:ignore(?:\[[^\]\n]*\])?|[^#\n]+)/g,
  /#[ \t]*(?:pragma|fmt|isort|pylint|mypy|pyright|ruff|flake8)\b:?[ \t]*[\w=,\-[\]]*(?:[ \t]+[\w=,\-[\]]+)*/g,
  /#[ \t]*(?:nosec|nosemgrep)\b|#[ \t]*noinspection[ \t]+\w+/g,
  /^#![^\n]*/g,
  /^[ \t\f]*#[^\n]*?coding[:=][ \t]*[-\w.]+/gm,
];

/** 一行里注释开始之前的代码（按第一个 //、/*、# 截断；改前改后截法一样，只用来比较） */
const codeOf = (line) => {
  const i = line.search(/\/\/|\/\*|#/);
  return (i < 0 ? line : line.slice(0, i)).replace(/\{\s*$/, '').replace(/\s+/g, ' ').trim();
};

/** 每个标记连同它管的那行代码：同一行有代码就是这一行，否则是后面第一行代码 */
export function directiveKeys(text) {
  const found = [];
  for (const rx of DIRECTIVES) for (const m of text.matchAll(rx)) found.push([m.index, m[0].replace(/\s+/g, ' ').trim()]);
  found.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : 1));
  return found.map(([index, mark]) => {
    const start = text.lastIndexOf('\n', index - 1) + 1;
    const rest = text.slice(start).split('\n');
    const same = codeOf(rest[0].slice(0, index - start));
    const code = same || rest.slice(1).map((l) => (/^\s*\*/.test(l) ? '' : codeOf(l))).find(Boolean) || '';
    return { mark, code: `${same ? '同一行' : '后一行'}：${code}` };
  });
}

export const directives = (text) => directiveKeys(text).map((d) => d.mark);

const COMPILE = { removeComments: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX, newLine: ts.NewLineKind.LineFeed };

function compiled(text, fileName) {
  const out = ts.transpileModule(text, { fileName, compilerOptions: COMPILE, reportDiagnostics: true });
  return { text: out.outputText, broken: out.diagnostics.length > 0 };
}

/** 带类型的源代码，去掉注释、排版归一。页面标签之间的文字和空的 {} 不看（它们由 compiled 的结果核对） */
function typedSource(text, fileName) {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.ESNext, true);
  const dropJsxNoise = (context) => {
    const visit = (node) => {
      if (ts.isJsxText(node) || (ts.isJsxExpression(node) && !node.expression && (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent)))) return undefined;
      return ts.visitEachChild(node, visit, context);
    };
    return (root) => ts.visitNode(root, visit);
  };
  const result = ts.transform(source, [dropJsxNoise]);
  try {
    return ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed }).printFile(result.transformed[0]);
  } finally {
    result.dispose();
  }
}

/** TS / TSX：编译结果（实际执行的内容）和带类型的源代码结构都必须相同 */
export function compareTs(before, after, fileName) {
  try {
    const a = compiled(before, fileName);
    const b = compiled(after, fileName);
    if (a.broken) return { ok: false, reason: '改前的文件编译失败' };
    if (b.broken) return { ok: false, reason: '改后的文件编译失败' };
    if (a.text !== b.text) return { ok: false, reason: '编译结果不同' };
    if (typedSource(before, fileName) !== typedSource(after, fileName)) return { ok: false, reason: '编译结果相同，但类型或其他不参与执行的代码不同' };
    return { ok: true, reason: '' };
  } catch (e) {
    // 编译器自己出错（如 .d.ts 不产生输出）：没法比较，按不合格算
    return { ok: false, reason: `编译器没能处理这个文件：${String(e.message ?? e).split('\n')[0]}` };
  }
}

export function compareDirectives(before, after) {
  const a = directiveKeys(before);
  const b = directiveKeys(after);
  const sameMarks = a.length === b.length && a.every((d, i) => d.mark === b[i].mark);
  if (sameMarks) {
    const moved = a.filter((d, i) => d.code !== b[i].code).map((d) => d.mark);
    return moved.length ? { ok: false, reason: `特殊标记注释管的那行代码变了：${moved.join('、')}` } : { ok: true, reason: '' };
  }
  const [x, y] = [a.map((d) => d.mark), b.map((d) => d.mark)];
  const gone = x.filter((d) => !y.includes(d));
  const added = y.filter((d) => !x.includes(d));
  const detail = [gone.length ? `少了 ${gone.join('、')}` : '', added.length ? `多了 ${added.join('、')}` : ''].filter(Boolean).join('；') || '顺序或个数变了';
  return { ok: false, reason: `特殊标记注释不同：${detail}` };
}

const BOM = '\uFEFF';
const kindOf = (file) => (TS_EXT.includes(path.extname(file)) ? 'ts' : PY_EXT.includes(path.extname(file)) ? 'py' : 'other');

export function pythonCommand() {
  const venv = path.join(BACKEND, '.venv/bin/python');
  return process.env.VCO_PYTHON ?? (fs.existsSync(venv) ? venv : 'python3');
}

/** jobs：[{ file, before, after }]（改前、改后的文字）→ [{ file, kind, ok, reason }] */
export function comparePairs(jobs) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-comment-only-'));
  try {
    const results = new Map();
    const py = [];
    jobs.forEach((job, i) => {
      const kind = kindOf(job.file);
      if (kind === 'other') return results.set(i, { ok: false, reason: '这类文件不在只改注释的范围内，不应有改动' });
      if (job.before.startsWith(BOM) !== job.after.startsWith(BOM)) return results.set(i, { ok: false, reason: '文件开头的 BOM 变了' });
      const marks = compareDirectives(job.before, job.after);
      if (!marks.ok) return results.set(i, marks);
      if (kind === 'ts') return results.set(i, compareTs(job.before, job.after, path.basename(job.file)));
      const before = path.join(tmp, `${i}-before.py`);
      const after = path.join(tmp, `${i}-after.py`);
      fs.writeFileSync(before, job.before);
      fs.writeFileSync(after, job.after);
      return py.push({ file: String(i), before, after });
    });
    if (py.length) {
      const done = spawnSync(pythonCommand(), [PY_TOOL], { input: JSON.stringify(py), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      const answers = done.status === 0 ? JSON.parse(done.stdout) : py.map((j) => ({ file: j.file, ok: false, reason: `Python 核对没有运行成功：${(done.stderr || String(done.error ?? '')).trim().split('\n').pop()}` }));
      for (const r of answers) results.set(Number(r.file), { ok: r.ok, reason: r.reason });
    }
    return jobs.map((job, i) => ({ file: job.file, kind: kindOf(job.file), ...results.get(i) }));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const inScope = (file, scope) => !scope.length || scope.some((s) => file === s || file.startsWith(s.endsWith('/') ? s : `${s}/`));

/** 用现在的代码重新生成接口定义文件和错误码清单，和仓库里存的比较 */
export function checkContract(root = ROOT) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-contract-'));
  try {
    const done = spawnSync(pythonCommand(), [path.join(CONTRACTS, 'scripts/export.py'), tmp], { cwd: path.join(root, 'services/backend'), encoding: 'utf8', env: { ...process.env, VCO_ENV: 'test' } });
    if (done.status !== 0) return { ok: false, reason: `接口定义文件没有生成成功：${(done.stderr || String(done.error ?? '')).trim().split('\n').pop()}` };
    const changed = CONTRACT_FILES.filter((f) => !fs.readFileSync(path.join(tmp, f)).equals(fs.readFileSync(path.join(root, 'packages/contracts/src', f))));
    return changed.length ? { ok: false, reason: `按现在的代码生成的结果和仓库里存的不同：${changed.join('、')}（接口函数或数据格式定义上的说明文字被改了，或代码改了）` } : { ok: true, reason: '' };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }); // 文件开头的 BOM 留着一起比
/** 按 UTF-8 读成文字；不是合法的 UTF-8 时返回 null（两边都被读成替代字符就比不出差别） */
const utf8 = (buffer) => {
  try {
    return decoder.decode(buffer);
  } catch {
    return null;
  }
};

/** 比较 base 版本和现在的文件。scope 为空时核对全部非文档改动；contract 传函数时最后核对接口定义文件 */
export function checkTree({ root = ROOT, base = 'HEAD', scope = [], contract = checkContract } = {}) {
  const run = (args, encoding = 'utf8') => execFileSync('git', args, { cwd: root, encoding, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  let commit;
  try {
    // --end-of-options：版本写成 --output=… 之类时不会被当成 git 的选项
    commit = run(['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`]).trim();
  } catch {
    throw new UsageError(`找不到要比较的版本：${base}`);
  }
  const parts = run(['diff', '--raw', '--no-renames', '--abbrev=40', '-z', commit, '--']).split('\0').filter(Boolean);
  const changes = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [oldMode, newMode, , , status] = parts[i].slice(1).split(' ');
    changes.push({ status, file: parts[i + 1], modeChanged: status === 'M' && oldMode !== newMode });
  }
  for (const file of run(['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean)) changes.push({ status: 'A', file, modeChanged: false });
  // 路径存不存在按 Git 里的写法判断（区分大小写）；按文件系统判断时 macOS 会把大小写写错的也当成存在
  const inBase = (rel) => spawnSync('git', ['cat-file', '-e', `${commit}:${rel}`], { cwd: root }).status === 0;
  const paths = scope.map((given) => {
    const rel = path.relative(root, path.resolve(root, given)).split(path.sep).join('/');
    if (!rel) throw new UsageError(`路径不能是整个仓库（要核对全部就不带路径）：${given}`);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new UsageError(`路径不在仓库里：${given}`);
    if (!inBase(rel) && !changes.some((c) => inScope(c.file, [rel]))) throw new UsageError(`路径不存在（改前的版本里没有，这次改动里也没有）：${given}`);
    return rel;
  });
  const code = changes.filter((c) => !isDoc(c.file));
  const mine = code.filter((c) => inScope(c.file, paths));
  const outOfScope = code.filter((c) => !inScope(c.file, paths)).map((c) => c.file).sort();
  const files = [];
  const jobs = [];
  const fail = (file, reason) => files.push({ file, kind: kindOf(file), ok: false, reason });
  for (const { status, file, modeChanged } of mine) {
    if (status !== 'M') fail(file, status === 'A' ? '新增的文件（这一批不应该有）' : status === 'D' ? '删除的文件（这一批不应该有）' : `文件状态 ${status}（这一批只应该有内容修改）`);
    else if (modeChanged) fail(file, '文件的权限位变了');
    else {
      const before = utf8(run(['show', `${commit}:${file}`], 'buffer'));
      const after = utf8(fs.readFileSync(path.join(root, file)));
      if (before === null || after === null) fail(file, '文件不是合法的 UTF-8 文字，没法比较');
      else jobs.push({ file, before, after });
    }
  }
  files.push(...comparePairs(jobs));
  files.sort((a, b) => (a.file < b.file ? -1 : 1));

  const problems = [];
  const regenerated = code.map((c) => c.file).filter((f) => GENERATED_FILES.includes(f));
  if (regenerated.length) problems.push(`由代码生成的文件有改动：${regenerated.join('、')}（清理注释的一批里不应该重新生成它们）`);
  if (paths.length && !mine.length && outOfScope.length) problems.push('给的路径里没有任何改动，而路径外有改动：请核对路径有没有写错');
  const contractResult = contract ? contract(root) : { ok: true, reason: '没有核对（调用时关掉了）' };
  return {
    time: new Date().toISOString(),
    base: commit,
    scope: paths,
    checked: files.length,
    failed: files.filter((f) => !f.ok).length,
    outOfScope,
    problems,
    contract: contractResult,
    files,
    ok: files.every((f) => f.ok) && contractResult.ok && !problems.length,
  };
}

const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function walk(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name), base) : [path.relative(base, path.join(dir, e.name)).split(path.sep).join('/')]));
}

export function extBuild() {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-ext-build-'));
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !EXT_BUILD_ENV.includes(k)));
    execFileSync('npm', ['run', 'build'], { cwd: EXT, stdio: 'pipe', env: { ...env, VCO_EXT_OUT: path.relative(EXT, out) } });
    return { time: new Date().toISOString(), buildId: buildId(out), files: Object.fromEntries(walk(out).sort().map((f) => [f, sha(path.join(out, f))])) };
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

export function extCompare(a, b) {
  const names = [...new Set([...Object.keys(a.files), ...Object.keys(b.files)])].sort();
  const different = names.filter((f) => a.files[f] !== b.files[f]);
  return { ok: a.buildId === b.buildId && !different.length, buildIds: [a.buildId, b.buildId], files: names.length, different };
}

function usage() {
  console.error('用法见 scripts/comment-only.mjs 开头');
  return 2;
}

export function main(argv, { root = ROOT, contract = checkContract } = {}) {
  const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
  const finish = (result, out) => {
    const text = `${JSON.stringify(result, null, 2)}\n`;
    if (out) fs.writeFileSync(out, text);
    console.log(text);
    return result.ok ? 0 : 1;
  };
  if (argv[0] === 'ext-build') {
    if (!argv[1]) return usage();
    fs.writeFileSync(argv[1], `${JSON.stringify(extBuild(), null, 2)}\n`);
    console.log(`构建编号 ${readJson(argv[1]).buildId}，已写入 ${argv[1]}`);
    return 0;
  }
  if (argv[0] === 'ext-compare') return argv.length === 3 ? finish(extCompare(readJson(argv[1]), readJson(argv[2]))) : usage();
  if (argv[0] === '--pair') {
    if (argv.length !== 3) return usage();
    const [r] = comparePairs([{ file: argv[2], before: fs.readFileSync(argv[1], 'utf8'), after: fs.readFileSync(argv[2], 'utf8') }]);
    return finish({ ...r, note: '只比了这一对文件，没有核对接口定义文件' });
  }
  let base = 'HEAD';
  let out;
  const scope = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--base' || argv[i] === '--out') {
      if (!argv[i + 1]) return usage();
      if (argv[i] === '--base') base = argv[i + 1];
      else out = argv[i + 1];
      i += 1;
    } else if (argv[i].startsWith('-')) return usage();
    else scope.push(argv[i].replace(/\/+$/, ''));
  }
  try {
    return finish(checkTree({ root, base, scope, contract }), out);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    console.error(e.message);
    return 2;
  }
}

if (isMain(import.meta.url)) process.exit(main(process.argv.slice(2)));
