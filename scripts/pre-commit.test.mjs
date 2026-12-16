import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { DOC_FILES } from './reference-check.mjs';

// PLAN-015-v1-B5（R-P2-24）：git commit 前的本机检查。每项都在临时 Git 仓库里真的 git commit（模拟：假的 package.json 与 tests-busy）。
// PLAN-028-v2-R10：另放一个假的说明书检查（scripts/reference-check.mjs），跑过就写进 ref.log（不进提交），不写 ran.log，已有各项的判断不变。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOK = path.join(ROOT, 'scripts/git-hooks/pre-commit');
const COPY = ['scripts/pre-commit.mjs', 'scripts/is-main.mjs', 'scripts/check-node.mjs', 'scripts/git-hooks/pre-commit', 'scripts/reference-docs.mjs'];
// 本测试可能正被提交前检查调用：不带上一层 git commit 给的 GIT_INDEX_FILE 等，免得写到真实仓库；
// 也不读这台电脑的全局 Git 设置（例如要求提交签名时，临时仓库提交会失败，审查低 3）
const ENV = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

const made = [];
afterAll(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

const script = (name, code) => `node -e "require('fs').appendFileSync('ran.log','${name}\\n');console.log('${name} 的输出');process.exit(${code})"`;

/** 说明书检查“读的代码”：后端代码、事件契约，加一个模块写到的文件（真的要读 modules.md，这里写死） */
const FAKE_CODE_INPUTS = ['services/backend/vco/', 'packages/contracts/src/events.schema.json', 'apps/extension/src/sw.ts'];
/** 假的说明书检查：被提交前检查引用时给出说明书清单和“读的代码”；被运行时把参数和标准输入里的文件清单写进 ref.log，退出码和输出由参数决定（sleep：先等这么多毫秒） */
const fakeReferenceCheck = ({ code, out, sleep = 0 }) => `import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
export const DOC_FILES = ${JSON.stringify(DOC_FILES)};
export const codeInputs = () => ${JSON.stringify(FAKE_CODE_INPUTS)};
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const staged = fs.readFileSync(0, 'utf8').split('\\0').filter(Boolean);
  fs.appendFileSync('ref.log', JSON.stringify({ args: process.argv.slice(2), staged }) + '\\n');
  if (${sleep}) await new Promise((r) => setTimeout(r, ${sleep}));
  process.stdout.write(${JSON.stringify(out)});
  process.exit(${code});
}
`;

/** 临时仓库（路径带空格与中文）：类型检查 / 单元测试 / tests-busy 的退出码由参数决定，跑过的写进 ran.log（不进提交） */
function repo({ typecheck = 0, test = 0, busy = 0, engines = `^${process.versions.node}`, ref = { code: 0, out: '说明书检查的输出\n' } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco 提交 检查-'));
  made.push(dir);
  for (const f of COPY) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, f), path.join(dir, f));
  }
  fs.chmodSync(path.join(dir, 'scripts/git-hooks/pre-commit'), 0o755);
  fs.writeFileSync(path.join(dir, 'scripts/tests-busy.mjs'), `console.log('假的 tests-busy');process.exit(${busy});\n`);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', private: true, engines: { node: engines }, scripts: { typecheck: script('typecheck', typecheck), test: script('test', test) } }));
  fs.writeFileSync(path.join(dir, 'scripts/reference-check.mjs'), fakeReferenceCheck(ref));
  fs.writeFileSync(path.join(dir, '.gitignore'), 'ran.log\nref.log\n');
  fs.mkdirSync(path.join(dir, 'apps/web'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'apps/web/a.ts'), 'export const a = 1;\n');
  fs.mkdirSync(path.join(dir, 'docs'));
  fs.writeFileSync(path.join(dir, 'docs/a.md'), '# a\n');
  fs.writeFileSync(path.join(dir, 'README.md'), '# r\n');
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'core.hooksPath', 'scripts/git-hooks');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--no-verify', '-m', '初始');
  return dir;
}

function git(dir, ...args) {
  return execFileSync('git', args, { cwd: dir, env: ENV, encoding: 'utf8', stdio: 'pipe' });
}

/** 真的 git commit；返回 { ok, out, ran（跑过哪些检查） } */
function commit(dir, ...args) {
  fs.rmSync(path.join(dir, 'ran.log'), { force: true });
  const r = spawnSync('git', ['commit', '-m', '改动', ...args], { cwd: dir, env: ENV, encoding: 'utf8' });
  const ran = fs.existsSync(path.join(dir, 'ran.log')) ? fs.readFileSync(path.join(dir, 'ran.log'), 'utf8').trim().split('\n') : [];
  return { ok: r.status === 0, out: `${r.stdout}${r.stderr}`, ran };
}

const edit = (dir, f, text = `// ${Math.random()}\n`) => {
  fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
  fs.appendFileSync(path.join(dir, f), text);
};
const head = (dir) => git(dir, 'rev-parse', 'HEAD').trim();

describe('提交前检查', () => {
  it('T1 全部通过：提交成功，跑了类型检查与单元测试', () => {
    const d = repo();
    edit(d, 'apps/web/a.ts');
    git(d, 'add', '-A');
    const r = commit(d);
    expect(r.ok, r.out).toBe(true);
    expect(r.ran).toEqual(['typecheck', 'test']);
    expect(r.out).toContain('类型检查通过');
    expect(r.out).toContain('单元测试通过');
  });

  it('T2 类型检查不过：不让提交，写明哪一项并带输出', () => {
    const d = repo({ typecheck: 1 });
    edit(d, 'apps/web/a.ts');
    git(d, 'add', '-A');
    const before = head(d);
    const r = commit(d);
    expect(r.ok).toBe(false);
    expect(head(d)).toBe(before);
    expect(r.out).toContain('类型检查没通过');
    expect(r.out).toContain('typecheck 的输出');
    expect(r.ran).toEqual(['typecheck']);
  });

  it('T2 单元测试不过：不让提交，写明哪一项并带输出', () => {
    const d = repo({ test: 1 });
    edit(d, 'scripts/x.mjs');
    git(d, 'add', '-A');
    const r = commit(d);
    expect(r.ok).toBe(false);
    expect(r.out).toContain('单元测试没通过');
    expect(r.out).toContain('test 的输出');
  });

  it('T3 Node 版本不对：不让提交，说明需要的版本，不跑后面的检查', () => {
    const d = repo({ engines: '^99.0.0' });
    edit(d, 'apps/web/a.ts');
    git(d, 'add', '-A');
    const r = commit(d);
    expect(r.ok).toBe(false);
    expect(r.out).toContain('Node 版本');
    expect(r.out).toContain('^99.0.0');
    expect(r.ran).toEqual([]);
  });

  it('T4 只改了文档（docs/ 与根目录 .md）：不跑检查，提交成功', () => {
    const d = repo({ typecheck: 1, test: 1 });
    edit(d, 'docs/a.md');
    edit(d, 'docs/新 文档.md');
    edit(d, 'README.md');
    git(d, 'add', '-A');
    const r = commit(d);
    expect(r.ok, r.out).toBe(true);
    expect(r.out).toContain('只改了文档');
    expect(r.ran).toEqual([]);
  });

  it('T4 文档加上一个代码文件：照常检查', () => {
    const d = repo({ typecheck: 1 });
    edit(d, 'docs/a.md');
    edit(d, 'package.json', ' ');
    git(d, 'add', '-A');
    const r = commit(d);
    expect(r.ok).toBe(false);
    expect(r.out).toContain('类型检查没通过');
  });

  it('T4 子目录里的 .md 不算文档', () => {
    const d = repo({ typecheck: 1 });
    edit(d, 'apps/web/说明.md');
    git(d, 'add', '-A');
    expect(commit(d).ok).toBe(false);
  });

  it('T5 代码文件改了没加入：不让提交，列出文件，不跑检查', () => {
    const d = repo();
    edit(d, 'package.json', ' ');
    git(d, 'add', '-A');
    edit(d, 'apps/web/a.ts');
    const r = commit(d);
    expect(r.ok).toBe(false);
    expect(r.out).toContain('apps/web/a.ts');
    expect(r.ran).toEqual([]);
  });

  it('T5 新建代码文件没加入（名字带空格与中文）：不让提交，列出文件', () => {
    const d = repo();
    edit(d, 'apps/web/a.ts');
    git(d, 'add', '-A');
    edit(d, 'scripts/新 脚本.mjs');
    edit(d, 'services/backend/x.py');
    const r = commit(d);
    expect(r.ok).toBe(false);
    expect(r.out).toContain('scripts/新 脚本.mjs');
    expect(r.out).toContain('services/backend/x.py');
  });

  it('T5 删了代码文件没加入：不让提交', () => {
    const d = repo();
    edit(d, 'package.json', ' ');
    git(d, 'add', '-A');
    fs.rmSync(path.join(d, 'apps/web/a.ts'));
    const r = commit(d);
    expect(r.ok).toBe(false);
    expect(r.out).toContain('apps/web/a.ts');
  });

  it('T5 只提交文档、代码改动留着没加入：不拦（代码不进这次提交）', () => {
    const d = repo({ typecheck: 1 });
    edit(d, 'docs/a.md');
    git(d, 'add', '-A');
    edit(d, 'apps/web/a.ts');
    const r = commit(d);
    expect(r.ok, r.out).toBe(true);
    expect(r.ran).toEqual([]);
  });

  it('T5 同一文件加入后又改：不让提交', () => {
    const d = repo();
    edit(d, 'apps/web/a.ts');
    git(d, 'add', '-A');
    edit(d, 'apps/web/a.ts');
    expect(commit(d).ok).toBe(false);
  });

  it('T5 tmp/ 与文档的改动没加入：不拦', () => {
    const d = repo();
    edit(d, 'apps/web/a.ts');
    git(d, 'add', '-A');
    edit(d, 'tmp/x.txt');
    edit(d, 'docs/a.md');
    const r = commit(d);
    expect(r.ok, r.out).toBe(true);
  });

  it('T5 git commit -a 把改动带进提交：通过', () => {
    const d = repo();
    edit(d, 'apps/web/a.ts');
    const r = commit(d, '-a');
    expect(r.ok, r.out).toBe(true);
    expect(r.ran).toEqual(['typecheck', 'test']);
  });

  it('T5 git commit 文件名（只提交其中一个）：另一个代码改动没进提交，不让提交', () => {
    const d = repo();
    edit(d, 'apps/web/a.ts');
    edit(d, 'package.json', ' ');
    const r = commit(d, '--', 'apps/web/a.ts');
    expect(r.ok).toBe(false);
    expect(r.out).toContain('package.json');
  });

  it('T5 改名并加入：通过', () => {
    const d = repo();
    git(d, 'mv', 'apps/web/a.ts', 'apps/web/b.ts');
    const r = commit(d);
    expect(r.ok, r.out).toBe(true);
  });

  it('T5 改名时旧路径不被当成一条单独的改动（旧路径去掉前 3 个字正好像代码路径）', () => {
    const d = repo();
    edit(d, 'zz/scripts/x.mjs');
    git(d, 'add', '-A');
    git(d, 'commit', '-q', '--no-verify', '-m', '加文件');
    git(d, 'mv', 'zz/scripts/x.mjs', 'zz/scripts/y.mjs');
    const r = commit(d);
    expect(r.ok, r.out).toBe(true);
  });

  it('T5 git add -N 之后的改名（在 Y 列）：旧路径不被当成一条单独的改动（审查低 1）', () => {
    const d = repo();
    edit(d, 'zz/scripts/x.mjs');
    git(d, 'add', '-A');
    git(d, 'commit', '-q', '--no-verify', '-m', '加文件');
    fs.renameSync(path.join(d, 'zz/scripts/x.mjs'), path.join(d, 'zz/scripts/y.mjs'));
    git(d, 'add', '-N', 'zz/scripts/y.mjs');
    edit(d, 'package.json', ' ');
    git(d, 'add', 'package.json');
    const r = commit(d);
    expect(r.ok, r.out).toBe(true);
  });

  it('T5 git add -N 之后把代码文件挪到代码目录外：旧位置算没加入的改动，不让提交（复核新低 1）', () => {
    const d = repo();
    edit(d, 'apps/web/big.ts');
    git(d, 'add', '-A');
    git(d, 'commit', '-q', '--no-verify', '-m', '加文件');
    fs.mkdirSync(path.join(d, 'zz'));
    fs.renameSync(path.join(d, 'apps/web/big.ts'), path.join(d, 'zz/big.ts'));
    git(d, 'add', '-N', 'zz/big.ts');
    edit(d, 'apps/web/a.ts');
    git(d, 'add', 'apps/web/a.ts');
    const r = commit(d);
    expect(r.ok).toBe(false);
    expect(r.out).toContain('apps/web/big.ts');
  });

  it('T5 infra/ 改了没加入：不让提交（单元测试会读它，审查低 2）', () => {
    const d = repo();
    edit(d, 'package.json', ' ');
    git(d, 'add', '-A');
    edit(d, 'infra/extension-release.json', '{}');
    const r = commit(d);
    expect(r.ok).toBe(false);
    expect(r.out).toContain('infra/extension-release.json');
  });

  it('T6 其他测试正在运行：不让提交，提示等结束', () => {
    const d = repo({ busy: 1 });
    edit(d, 'apps/web/a.ts');
    git(d, 'add', '-A');
    const r = commit(d);
    expect(r.ok).toBe(false);
    expect(r.out).toContain('其他测试正在运行');
    expect(r.ran).toEqual([]);
  });

  it('T6 确认不了有没有测试在运行：不让提交', () => {
    const d = repo({ busy: 3 });
    edit(d, 'apps/web/a.ts');
    git(d, 'add', '-A');
    const r = commit(d);
    expect(r.ok).toBe(false);
    expect(r.out).toContain('确认不了');
  });

  it('T7 git commit --no-verify：跳过检查（Git 本来的行为）', () => {
    const d = repo({ typecheck: 1 });
    edit(d, 'apps/web/a.ts');
    git(d, 'add', '-A');
    const r = commit(d, '--no-verify');
    expect(r.ok, r.out).toBe(true);
    expect(r.ran).toEqual([]);
  });

  it('检查跑的命令拿不到上一层 git commit 的 GIT_ 环境变量', () => {
    const d = repo();
    const pkg = JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8'));
    pkg.scripts.typecheck = `node -e "const k=Object.keys(process.env).filter(k=>k.startsWith('GIT_'));require('fs').appendFileSync('ran.log','typecheck\\n');console.log('GIT变量:'+k.join(','));process.exit(k.length?1:0)"`;
    fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify(pkg));
    const r = commit(d, '-a');
    expect(r.ok, r.out).toBe(true);
  });

  it('找不到 npm：不让提交，写明找不到 npm（不说成类型检查没通过，审查低 4）', () => {
    const d = repo();
    edit(d, 'apps/web/a.ts');
    git(d, 'add', '-A');
    // PATH 里只有 git：npm 找不到；检查脚本自己用当前 node 直接运行
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-bin-'));
    made.push(bin);
    fs.symlinkSync(path.join(execFileSync('git', ['--exec-path'], { env: ENV, encoding: 'utf8' }).trim(), 'git'), path.join(bin, 'git'));
    const r = spawnSync(process.execPath, [path.join(d, 'scripts/pre-commit.mjs')], { cwd: d, env: { ...ENV, PATH: bin }, encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(`${r.stdout}${r.stderr}`).toContain('找不到 npm');
    expect(`${r.stdout}${r.stderr}`).not.toContain('没通过');
  });

  it('检查自己出错（不在 Git 仓库里）：不让提交，只显示最后几行', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-nogit-'));
    made.push(d);
    for (const f of COPY) {
      fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
      fs.copyFileSync(path.join(ROOT, f), path.join(d, f));
    }
    const r = spawnSync(process.execPath, [path.join(d, 'scripts/pre-commit.mjs')], { cwd: d, env: { ...ENV, GIT_CEILING_DIRECTORIES: path.dirname(d) }, encoding: 'utf8' });
    const out = `${r.stdout}${r.stderr}`;
    expect(r.status).toBe(1);
    expect(out).toContain('检查自己出错了');
    expect(out.trim().split('\n').length).toBeLessThanOrEqual(35);
  });

  it('T8 仓库里的检查文件可执行（Git 记为 100755）', () => {
    expect(fs.statSync(HOOK).mode & 0o111).not.toBe(0);
    expect(execFileSync('git', ['ls-files', '-s', 'scripts/git-hooks/pre-commit'], { cwd: ROOT, env: ENV, encoding: 'utf8' })).toMatch(/^100755 /);
  });
});

// PLAN-028-v2-R10：说明书覆盖检查接进提交前检查（R10-Q1 = A：只改说明书的提交也检查）
/** 真的 git commit，另外读出说明书检查跑了几次、拿到什么参数和文件清单 */
function commitRef(dir, ...args) {
  fs.rmSync(path.join(dir, 'ref.log'), { force: true });
  const r = commit(dir, ...args);
  const log = fs.existsSync(path.join(dir, 'ref.log')) ? fs.readFileSync(path.join(dir, 'ref.log'), 'utf8').trim().split('\n') : [];
  return { ...r, refs: log.map((l) => JSON.parse(l)) };
}

describe('提交前检查 · 说明书检查（R10）', () => {
  it('带代码的提交：类型检查之前跑说明书检查，带 --index，拿到的文件清单就是这次提交的文件', () => {
    const d = repo();
    edit(d, 'apps/web/a.ts');
    edit(d, 'docs/新 文档.md');
    git(d, 'add', '-A');
    const r = commitRef(d);
    expect(r.ok, r.out).toBe(true);
    expect(r.refs).toHaveLength(1);
    expect(r.refs[0].args.slice(0, 2)).toEqual(['coverage', '--index']);
    expect([...r.refs[0].staged].sort()).toEqual(['apps/web/a.ts', 'docs/新 文档.md']);
    expect(r.ran).toEqual(['typecheck', 'test']);
    expect(r.out.indexOf('说明书检查')).toBeLessThan(r.out.indexOf('类型检查'));
  });

  it('git commit -a：文件清单是这次真正提交的文件', () => {
    const d = repo();
    edit(d, 'apps/web/a.ts');
    const r = commitRef(d, '-a');
    expect(r.ok, r.out).toBe(true);
    expect(r.refs[0].staged).toEqual(['apps/web/a.ts']);
  });

  it('说明书检查不合格：不让提交，显示它的输出，不跑类型检查和单元测试', () => {
    const d = repo({ ref: { code: 1, out: '不合格 · 接口 · api.md：代码里登记了 `GET /x`\n结果：不合格（1 项）\n' } });
    edit(d, 'apps/web/a.ts');
    git(d, 'add', '-A');
    const before = head(d);
    const r = commitRef(d);
    expect(r.ok).toBe(false);
    expect(head(d)).toBe(before);
    expect(r.out).toContain('说明书和代码对不上');
    expect(r.out).toContain('代码里登记了 `GET /x`');
    expect(r.ran).toEqual([]);
  });

  it('说明书检查没能运行（退出码 2）：不让提交，写明原因（不当作合格）', () => {
    const d = repo({ ref: { code: 2, out: '说明书检查没能运行：找不到后端 Python\n' } });
    edit(d, 'apps/web/a.ts');
    git(d, 'add', '-A');
    const r = commitRef(d);
    expect(r.ok).toBe(false);
    expect(r.out).toContain('没能运行');
    expect(r.out).toContain('找不到后端 Python');
  });

  it('合格但有模块提醒：显示提醒，提交成功', () => {
    const d = repo({ ref: { code: 0, out: '提醒（不影响结果） · 改了 apps/extension/src/sw.ts（属于 3.1 登录），这次没有改 modules.md\n结果：合格（提醒 1 条）\n' } });
    edit(d, 'apps/web/a.ts');
    git(d, 'add', '-A');
    const r = commitRef(d);
    expect(r.ok, r.out).toBe(true);
    expect(r.out).toContain('提醒（不影响结果）');
    expect(r.ran).toEqual(['typecheck', 'test']);
  });

  it('说明书检查工具不在、或自己崩了（退出码 1 却没有“结果：不合格”）：不让提交，按没能运行处理，不说成“对不上”', () => {
    for (const broken of [null, 'export const DOC_FILES = ;\n', "throw new Error('工具自己出错');\n"]) {
      const d = repo();
      if (broken === null) fs.rmSync(path.join(d, 'scripts/reference-check.mjs'));
      else fs.writeFileSync(path.join(d, 'scripts/reference-check.mjs'), broken);
      edit(d, 'apps/web/a.ts');
      git(d, 'add', '-A');
      const r = commitRef(d);
      expect(r.ok, String(broken)).toBe(false);
      expect(r.out).toContain('说明书检查没能运行');
      expect(r.out).not.toContain('说明书和代码对不上');
      expect(r.ran).toEqual([]);
    }
  });

  it('只改了说明书文件：只跑说明书检查，不跑类型检查、单元测试、“其他测试在运行”', () => {
    const d = repo({ typecheck: 1, test: 1, busy: 1 });
    edit(d, DOC_FILES.api, '# 改\n');
    edit(d, 'docs/a.md');
    git(d, 'add', '-A');
    const r = commitRef(d);
    expect(r.ok, r.out).toBe(true);
    expect(r.refs).toHaveLength(1);
    expect(r.refs[0].args.slice(0, 2)).toEqual(['coverage', '--index']);
    expect(r.ran).toEqual([]);
    expect(r.out).toContain('只跑说明书检查');
  });

  it('只改了说明书文件、说明书检查不合格：不让提交', () => {
    const d = repo({ ref: { code: 1, out: '结果：不合格（1 项）\n' } });
    edit(d, DOC_FILES.errors, '# 改\n');
    git(d, 'add', '-A');
    const r = commitRef(d);
    expect(r.ok).toBe(false);
    expect(r.out).toContain('说明书和代码对不上');
  });

  it('只改了说明书文件、Node 版本不对：不让提交，不跑说明书检查', () => {
    const d = repo({ engines: '^99.0.0' });
    edit(d, DOC_FILES.events, '# 改\n');
    git(d, 'add', '-A');
    const r = commitRef(d);
    expect(r.ok).toBe(false);
    expect(r.out).toContain('Node 版本');
    expect(r.refs).toEqual([]);
  });

  it('只改说明书、说明书检查读的代码（后端代码、事件契约、模块写到的文件）有没加入的改动：不让提交，列出文件', () => {
    for (const f of ['services/backend/vco/x.py', 'packages/contracts/src/events.schema.json', 'apps/extension/src/sw.ts']) {
      const d = repo();
      edit(d, DOC_FILES.modules, '# 改\n');
      git(d, 'add', '-A');
      edit(d, f, '{}\n');
      const r = commitRef(d);
      expect(r.ok, f).toBe(false);
      expect(r.out).toContain(f);
      expect(r.refs).toEqual([]);
    }
  });

  it('只改说明书、别处的代码有没加入的改动：照常检查并提交（那些代码不进这次提交，检查也不读）', () => {
    const d = repo();
    edit(d, DOC_FILES.ops, '# 改\n');
    git(d, 'add', '-A');
    edit(d, 'apps/web/a.ts');
    const r = commitRef(d);
    expect(r.ok, r.out).toBe(true);
    expect(r.refs).toHaveLength(1);
  });

  it('只改了说明书以外的文档（审查记录、README、示例库）：什么都不跑（不变）', () => {
    const d = repo({ ref: { code: 1, out: '不该跑\n' } });
    edit(d, 'docs/reference/reviews/R10.md');
    edit(d, 'docs/reference/README.md');
    edit(d, 'docs/reference/examples/auth.json', '{}\n');
    git(d, 'add', '-A');
    const r = commitRef(d);
    expect(r.ok, r.out).toBe(true);
    expect(r.out).toContain('只改了文档');
    expect(r.refs).toEqual([]);
    expect(r.ran).toEqual([]);
  });

  it('只改了说明书以外的文档、电脑上的说明书检查工具是坏的：照常提交，不加载它（和改前一样什么都不跑；R10 审查低-3）', () => {
    for (const f of ['docs/a.md', 'docs/reference/README.md']) {
      const d = repo();
      fs.writeFileSync(path.join(d, 'scripts/reference-check.mjs'), 'export const DOC_FILES = ;\n');
      edit(d, f);
      git(d, 'add', f);
      const r = commitRef(d);
      expect(r.ok, `${f}\n${r.out}`).toBe(true);
      expect(r.out).toContain('只改了文档，不跑检查');
    }
  });

  it('说明书检查到时限还没结束：不让提交，按没能运行处理（R10 审查低-5）', () => {
    const d = repo({ ref: { code: 0, out: '结果：合格\n', sleep: 3000 } });
    edit(d, 'apps/web/a.ts');
    git(d, 'add', '-A');
    const before = head(d);
    const r = spawnSync('git', ['commit', '-m', '改动'], { cwd: d, env: { ...ENV, VCO_REF_TIMEOUT_MS: '500' }, encoding: 'utf8' });
    const out = `${r.stdout}${r.stderr}`;
    expect(r.status, out).not.toBe(0);
    expect(head(d)).toBe(before);
    expect(out).toContain('0.5 秒没有结束');
    expect(fs.existsSync(path.join(d, 'ran.log'))).toBe(false);
  }, 15_000);

  it('带代码的提交、说明书有没加入的改动：不拦（检查读的是暂存区那一份）', () => {
    const d = repo();
    edit(d, 'apps/web/a.ts');
    git(d, 'add', '-A');
    edit(d, DOC_FILES.api, '# 没加入\n');
    const r = commitRef(d);
    expect(r.ok, r.out).toBe(true);
    expect(r.refs).toHaveLength(1);
  });
});
