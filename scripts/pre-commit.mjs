#!/usr/bin/env node
// git commit 前的本机检查（PLAN-015-v1-B5，R-P2-24；说明书检查 PLAN-028-v2-R10）。由 scripts/git-hooks/pre-commit 调用；
// 每台电脑开启一次：git config core.hooksPath scripts/git-hooks。跳过（只在用户明确要求时）：git commit --no-verify。
// 只改了文档 → 不跑；其中改到了说明书（scripts/reference-docs.mjs 的 DOC_FILES）→ 只跑说明书检查。
// 不让提交（退出码 1）：有没加入这次提交的代码改动、其他测试正在运行、Node 版本不对、说明书和代码对不上、类型检查或单元测试不过。
// 后端全部（约 20 分钟）不在这里跑，由 GitHub 每天检查一次（.github/workflows/check.yml）。
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './is-main.mjs';
import { DOC_FILES } from './reference-docs.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** 算作代码的路径（以 / 结尾的是目录）：这里有改动没加入这次提交时不让提交 */
export const CODE_PATHS = ['apps/', 'packages/', 'services/', 'scripts/', 'tests/', 'infra/', '.github/', 'package.json', 'package-lock.json', 'tsconfig.base.json', '.npmrc', 'vitest.config.ts'];
/** 不通过时显示输出的最后几行 */
const TAIL_LINES = 30;
/** 说明书检查最多等多久（VCO_REF_TIMEOUT_MS 只供测试缩短，用来测“等不到就不让提交”） */
const REF_TIMEOUT_MS = Number(process.env.VCO_REF_TIMEOUT_MS) || 90_000;
const REF_CHECK = 'scripts/reference-check.mjs';
/** 说明书检查判为不合格时输出的最后一段（renderCoverage）；退出码 1 却没有这一句的（工具自己崩了、文件不在），按没能运行处理 */
const REF_FAILED = '结果：不合格';
// 检查跑的命令不带 git commit 给的 GIT_INDEX_FILE 等：测试里会在临时仓库运行 git，带上会写到这个仓库的暂存区
const CHILD_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));

const inPaths = (paths, f) => paths.some((c) => (c.endsWith('/') ? f.startsWith(c) : f === c));
/** docs/ 下的文件与根目录的 .md */
export const isDoc = (f) => f.startsWith('docs/') || (!f.includes('/') && f.endsWith('.md'));
export const isCode = (f) => inPaths(CODE_PATHS, f);

// 读 Git 状态时保留 GIT_INDEX_FILE：git commit -a / git commit 文件名 时，它指向这次真正要提交的暂存区
const git = (args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** 这次提交里的文件（改名时新旧路径都算） */
export function staged() {
  return git(['diff', '--cached', '--name-only', '--no-renames', '-z']).split('\0').filter(Boolean);
}

/** paths（默认代码路径）里改了、删了或新建了却没加入这次提交的文件 */
export function notStaged(paths = CODE_PATHS) {
  const parts = git(['status', '--porcelain', '-z', '--untracked-files=all']).split('\0');
  const files = new Set();
  for (let i = 0; i < parts.length; i++) {
    if (!parts[i]) continue;
    const [x, y] = parts[i];
    const file = parts[i].slice(3);
    if ((x === '?' || y !== ' ') && inPaths(paths, file)) files.add(file);
    if (/[RC]/.test(x + y)) {
      // -z：改名、复制时后面紧跟旧路径（加入了的改名在 X 列，git add -N 后的改名在 Y 列）
      const old = parts[++i];
      // 电脑上改了名、没加入：旧文件在电脑上已经没有，提交里却还在（复核新低 1）
      if (y === 'R' && inPaths(paths, old)) files.add(old);
    }
  }
  return [...files].sort();
}

function run(cmd, args) {
  const r = spawnSync(cmd, args, { cwd: ROOT, env: CHILD_ENV, encoding: 'utf8', maxBuffer: 64 << 20 });
  return { code: r.status, missing: r.error?.code === 'ENOENT', out: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? r.error.message : ''}` };
}

const tail = (text) => text.trimEnd().split('\n').slice(-TAIL_LINES).join('\n');
const refuse = (msg) => (console.error(`提交前检查：${msg}\n不让提交。改好后重新提交；确需跳过（只在用户明确要求时）：git commit --no-verify`), 1);

/** 说明书覆盖检查：说明书读暂存区那一份（--index），这次提交的文件清单经标准输入给（模块提醒用）。通过时返回 null */
function referenceCheck(files) {
  console.log('提交前检查：说明书检查…');
  const t = Date.now();
  // 这一项要带着 GIT_INDEX_FILE：它读的是这次真正要提交的暂存区（只读，不写）
  const r = spawnSync(process.execPath, [path.join(ROOT, REF_CHECK), 'coverage', '--index', '--staged', '-'], { cwd: ROOT, input: files.join('\0'), encoding: 'utf8', maxBuffer: 64 << 20, timeout: REF_TIMEOUT_MS });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  if (r.error?.code === 'ETIMEDOUT' || (r.signal && r.status === null)) return refuse(`说明书检查 ${REF_TIMEOUT_MS / 1000} 秒没有结束，按没能运行处理：\n${tail(out)}`);
  if (r.status === 1 && out.includes(REF_FAILED)) return refuse(`说明书和代码对不上（做法见 docs/reference/README.md“说明书检查”）。输出最后 ${TAIL_LINES} 行：\n${tail(out)}`);
  if (r.status !== 0) return refuse(`说明书检查没能运行：\n${tail(out || String(r.error?.message ?? ''))}`);
  process.stdout.write(out);
  console.log(`提交前检查：说明书检查通过（${Math.round((Date.now() - t) / 1000)} 秒）`);
  return null;
}

export async function main() {
  const files = staged();
  if (!files.length) return console.log('提交前检查：这次提交没有文件改动，不跑检查'), 0;
  const docOnly = files.every(isDoc);
  const docs = Object.values(DOC_FILES);
  if (docOnly && !files.some((f) => docs.includes(f))) return console.log('提交前检查：只改了文档，不跑检查'), 0;

  if (docOnly) {
    console.log('提交前检查：只改了文档，其中有说明书，只跑说明书检查');
    const { codeInputs } = await import('./reference-check.mjs');
    const left = notStaged(codeInputs());
    if (left.length) return refuse(`说明书检查要读的代码有改动没有加入这次提交（检查读的是电脑上的代码，必须和这次提交时的一样）：\n  ${left.join('\n  ')}\n请一起加入（git add），或先放到别处`);
  } else {
    const left = notStaged();
    if (left.length) return refuse(`下面这些代码改动没有加入这次提交（检查测的是电脑上的文件，提交的却是另一份）：\n  ${left.join('\n  ')}\n请一起加入（git add），或先放到别处`);

    const busy = run(process.execPath, [path.join(ROOT, 'scripts/tests-busy.mjs')]);
    if (busy.code === 1) return refuse(`其他测试正在运行，等它们结束后再提交：\n${tail(busy.out)}`);
    if (busy.code !== 0) return refuse(`确认不了有没有其他测试在运行：\n${tail(busy.out)}`);
  }

  const node = run(process.execPath, [path.join(ROOT, 'scripts/check-node.mjs')]);
  if (node.code !== 0) return refuse(`Node 版本不对，不跑检查：\n${tail(node.out)}`);

  const refused = referenceCheck(files);
  if (refused !== null || docOnly) return refused ?? 0;

  for (const [name, args] of [['类型检查', ['run', '-s', 'typecheck']], ['单元测试', ['test', '--silent']]]) {
    console.log(`提交前检查：${name}…`);
    const t = Date.now();
    const r = run('npm', args);
    if (r.missing) return refuse(`找不到 npm，跑不了${name}（按 README 装好 Node 24，它自带 npm）`);
    if (r.code !== 0) return refuse(`${name}没通过。输出最后 ${TAIL_LINES} 行：\n${tail(r.out)}`);
    console.log(`提交前检查：${name}通过（${Math.round((Date.now() - t) / 1000)} 秒）`);
  }
  return 0;
}

if (isMain(import.meta.url)) {
  main().then(
    (code) => (process.exitCode = code),
    (e) => (process.exitCode = refuse(`检查自己出错了：${tail(String(e.stderr || e.message))}`)),
  );
}
