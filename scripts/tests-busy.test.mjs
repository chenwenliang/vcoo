import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import { parsePs, running, show, waitIdle, SHOW_MAX, TEST_PATTERN, WAIT_MAX_S } from './tests-busy.mjs';

// ISS-159 / PLAN-016-v1：统一检查“有没有测试在运行”。
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SCRIPT = path.join(ROOT, 'scripts/tests-busy.mjs');
const HOOK = path.join(ROOT, 'scripts/hooks/stop-tests.sh');

const made = [];
const kids = [];
afterAll(() => {
  for (const k of kids) try { k.kill('SIGKILL'); } catch { /* 已结束 */ }
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});
function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-busy-'));
  made.push(d);
  return d;
}
function proc(pid, ppid, command) { return { pid, ppid, command }; }
const pids = (list) => list.map((p) => p.pid);

/** 跑检查脚本（可指定 PATH 等），返回 { code, out } */
function cli(args, { cwd = ROOT, env = process.env, wrap } = {}) {
  return new Promise((resolve) => {
    const [file, argv] = wrap ? ['/bin/sh', ['-c', wrap]] : [process.execPath, [SCRIPT, ...args]];
    execFile(file, argv, { cwd, env, encoding: 'utf8' }, (err, stdout, stderr) => {
      resolve({ code: err ? err.code : 0, out: stdout + stderr });
    });
  });
}

describe('进程表判断（固定进程表）', () => {
  // 1 launchd ← 100 claude ← 200 zsh -c（调用者，命令文字带字样）← 300 检查脚本
  const base = [
    proc(1, 0, '/sbin/launchd'),
    proc(100, 1, 'claude'),
    proc(200, 100, "/bin/zsh -c source snap.sh && eval 'while pgrep -fl \"pytest|vitest|playwright|e2e.sh|collect-evidence\" | grep -v x; do sleep 10; done'"),
    proc(300, 200, `node ${SCRIPT} wait`),
    proc(400, 1, 'node /app/node_modules/.bin/vite --port 8710'),
    proc(401, 1, '.venv/bin/uvicorn vco.api.main:app --port 8700'),
  ];

  it('T1 没有测试：结果为空', () => {
    expect(running(base, 300)).toEqual([]);
  });

  it('T2 自己和上级（命令文字带 pytest、vitest 的等待循环）不算', () => {
    const list = running([...base, proc(301, 300, 'ps -A -ww -o pid=,ppid=,command=')], 300);
    expect(list).toEqual([]);
  });

  it('T3 管道另开的命令行解释程序副本（兄弟进程，带同样命令文字）不算', () => {
    const sib = proc(210, 200, base[2].command);
    const sib2 = proc(211, 200, 'bash -lc "npx vitest run"');
    const sib3 = proc(212, 200, 'sh -ec "pytest -q"');
    const opts = [
      proc(213, 200, 'bash -o pipefail -c "npx vitest run | tee x"'),
      proc(214, 200, 'bash --noprofile -c "pytest -q"'),
      proc(215, 200, 'zsh -eo pipefail -c "sh scripts/e2e.sh"'),
      proc(216, 200, 'bash --rcfile my.rc -c "playwright test"'),
      proc(217, 200, 'bash -O extglob -c "pytest"'),
      proc(218, 200, 'bash --rcfile=my.rc -c "pytest"'),
      proc(219, 200, 'zsh --emulate sh -c "npx vitest run"'),
    ];
    expect(running([...base, sib, sib2, sib3, ...opts], 300)).toEqual([]);
  });

  it('T4 真的测试进程算', () => {
    const tests = [
      proc(500, 1, '.venv/bin/python -m pytest -q -rf'),
      proc(501, 1, '/Users/x/vco/services/backend/.venv/bin/pytest tests/test_a.py'),
      proc(502, 1, 'node /Users/x/vco/node_modules/.bin/vitest run'),
      proc(503, 1, 'node /Users/x/vco/node_modules/@playwright/test/cli.js test'),
      proc(504, 1, 'sh scripts/e2e.sh'),
      proc(505, 1, '/bin/sh /Users/x/vco/scripts/collect-evidence.sh'),
      proc(506, 1, 'sh -e scripts/e2e.sh'),
      proc(507, 1, 'bash --norc scripts/collect-evidence.sh'),
      proc(508, 1, 'npm exec vitest run'),
      proc(509, 1, 'sh scripts/e2e.sh --grep x -c'),
      proc(510, 1, 'bash -o pipefail scripts/collect-evidence.sh'),
      proc(511, 1, 'bash --rcfile my.rc scripts/e2e.sh'),
      proc(512, 1, 'bash -- scripts/e2e.sh -c'),
      proc(513, 1, 'bash --rcfile=my.rc scripts/e2e.sh'),
      proc(514, 1, 'zsh --emulate sh scripts/collect-evidence.sh'),
    ];
    expect(pids(running([...base, ...tests], 300))).toEqual(pids(tests));
  });

  it('T4 测试正好是检查脚本的上级时不算（例如单元测试里调用检查脚本）', () => {
    const procs = [proc(1, 0, 'launchd'), proc(10, 1, 'node node_modules/.bin/vitest run'), proc(11, 10, `node ${SCRIPT}`)];
    expect(running(procs, 11)).toEqual([]);
  });

  it('T5 查找工具本身不算', () => {
    const finders = [
      proc(600, 200, 'pgrep -fl pytest|vitest'),
      proc(601, 200, 'grep -v pytest'),
      proc(602, 200, 'ugrep -G --hidden -v pytest-vitest'),
      proc(603, 200, '/usr/bin/egrep vitest'),
      proc(604, 200, 'rg playwright'),
      proc(605, 200, 'ps -ax -o command= pytest'),
    ];
    expect(running([...base, ...finders], 300)).toEqual([]);
  });

  it('自己不在进程表的上级链里（上级号断开）也不会死循环', () => {
    expect(running([proc(5, 5, 'sh -c x'), proc(6, 9, 'pytest')], 5).map((p) => p.pid)).toEqual([6]);
  });

  it('列出时最多 20 个，其余只写个数', () => {
    const many = Array.from({ length: 25 }, (_, i) => proc(1000 + i, 1, `chrome ${i} playwright`));
    const lines = show(many).split('\n');
    expect(SHOW_MAX).toBe(20);
    expect(lines).toHaveLength(21);
    expect(lines[19]).toContain('1019');
    expect(lines[20]).toBe('  …还有 5 个');
    expect(show(many.slice(0, 20)).split('\n')).toHaveLength(20);
    expect(show(many.slice(0, 20))).not.toContain('还有');
  });

  it('parsePs 解析 ps 输出（前导空格、命令里的空格）', () => {
    expect(parsePs('    1     0 /sbin/launchd\n  2416  1425 /bin/zsh -c a b  c\n\nbad line\n')).toEqual([
      proc(1, 0, '/sbin/launchd'),
      proc(2416, 1425, '/bin/zsh -c a b  c'),
    ]);
  });

  it('认作测试的范围与默认最长等待按 Plan（Q1 30 分钟、Q2 原有 5 种，PLAN-033 修订 1 加分路工作进程）', () => {
    expect(WAIT_MAX_S).toBe(1800);
    for (const w of ['pytest', 'vitest', 'playwright', 'e2e.sh', 'collect-evidence', 'exec(eval(sys.stdin.readline()))']) expect(TEST_PATTERN.test(w)).toBe(true);
    for (const w of ['node tests/real/iss138_cost_check.mjs', 'scripts/e2e-stack.sh', 'uvicorn', 'vite', 'exec(eval(sys.stdin.read()))', 'exec(eval(sysXstdinXreadline()))']) expect(TEST_PATTERN.test(w)).toBe(false);
  });

  it('PLAN-033 修订 1：分路工作进程算；搜索命令、sh -c 里只是提到这串字的不算', () => {
    const boot = 'import sys;exec(eval(sys.stdin.readline()))';
    const workers = [
      proc(700, 1, `/opt/homebrew/Cellar/python@3.11/3.11.14_1/Frameworks/Python.framework/Versions/3.11/Resources/Python.app/Contents/MacOS/Python -c ${boot}`),
      proc(701, 1, `/Users/x/vco/services/backend/.venv/bin/python -c ${boot}`),
    ];
    const mentions = [
      proc(702, 200, `grep -F exec(eval(sys.stdin.readline())) a.py`),
      proc(703, 200, `rg ${boot}`),
      proc(704, 200, `sh -c "python -c '${boot}'"`),
      proc(705, 200, `bash -o pipefail -c "echo ${boot} | tee x"`),
    ];
    expect(pids(running([...base, ...workers, ...mentions], 300))).toEqual(pids(workers));
  });
});

describe('等待（时钟与睡眠用假的）', () => {
  /** 假时钟；睡超过 1000 次就报错，等待不按时停时测试直接失败而不是卡住 */
  function clock() {
    let t = 0;
    let n = 0;
    return { now: () => t, sleep: async (ms) => { if (++n > 1000) throw new Error('等待没有按时停下'); t += ms; } };
  }

  it('T1 一开始就没有测试：立刻返回、不睡', async () => {
    const c = clock();
    let slept = 0;
    const r = await waitIdle(() => [], 60_000, { ...c, sleep: async () => { slept++; } });
    expect(r).toEqual({ idle: true, list: [] });
    expect(slept).toBe(0);
  });

  it('T6 测试在等待中结束：结束后返回 idle', async () => {
    const c = clock();
    let n = 0;
    const r = await waitIdle(() => (++n <= 3 ? [proc(9, 1, 'pytest')] : []), 60_000, { ...c, pollMs: 10_000 });
    expect(r.idle).toBe(true);
    expect(n).toBe(4);
    expect(c.now()).toBe(30_000);
  });

  it('T7 超过最长时间仍有测试：按时停下、列出还在运行的测试，每分钟报一次', async () => {
    const c = clock();
    const logs = [];
    let n = 0;
    const r = await waitIdle(() => { n++; return [proc(9, 1, 'pytest -q')]; }, 125_000, { ...c, pollMs: 10_000, reportMs: 60_000, log: (m) => logs.push(m) });
    expect(r.idle).toBe(false);
    expect(pids(r.list)).toEqual([9]);
    expect(c.now()).toBe(125_000);
    expect(n).toBe(14);
    expect(logs).toHaveLength(2);
    expect(logs[0]).toContain('pytest -q');
  });
});

describe('命令行（本机真实进程）', () => {
  /** 起一个名为 pytest 的假测试程序（sh 脚本，睡 60 秒） */
  function fakePytest() {
    const d = tmp();
    const f = path.join(d, 'pytest');
    fs.writeFileSync(f, '#!/bin/sh\nsleep 60\n', { mode: 0o755 });
    const k = spawn(f, [], { stdio: 'ignore' });
    kids.push(k);
    return k;
  }
  /** 起一个只在命令文字里提到 pytest、vitest 的 sh -c */
  function mention() {
    const k = spawn('/bin/sh', ['-c', 'sleep 60; echo pytest vitest playwright e2e.sh collect-evidence'], { stdio: 'ignore' });
    kids.push(k);
    return k;
  }
  async function until(fn) {
    for (let i = 0; i < 50 && !fn(); i++) await new Promise((r) => setTimeout(r, 100));
  }
  const listed = (out, pid) => new RegExp(`^\\s+${pid}\\s`, 'm').test(out);

  it('T2/T3/T4 ISS-159 原样：在命令文字带字样的循环里、后接管道调用；只列出真的测试', async () => {
    const m = mention();
    const t = fakePytest();
    await until(() => execFileSync('ps', ['-o', 'command=', '-p', String(t.pid)], { encoding: 'utf8' }).includes('pytest'));
    const r = await cli([], { wrap: `n=0; while [ $n -lt 1 ]; do n=1; { "${process.execPath}" "${SCRIPT}"; echo "rc=$?"; } | grep -v zzz-pytest-vitest | cut -c1-300; done` });
    expect(listed(r.out, t.pid)).toBe(true);
    expect(listed(r.out, m.pid)).toBe(false);
    expect(r.out).toContain('rc=1');
    expect(r.out).not.toMatch(/while \[/);
    t.kill('SIGKILL');
    m.kill('SIGKILL');
  });

  it('PLAN-033 修订 1：分路工具启动的工作进程（execnet 的启动写法）按本机 ps 的实际输出认得出', async () => {
    const w = spawn('python3', ['-c', 'import sys;exec(eval(sys.stdin.readline()))'], { stdio: ['pipe', 'ignore', 'ignore'] });
    kids.push(w);
    await until(() => execFileSync('ps', ['-o', 'command=', '-p', String(w.pid)], { encoding: 'utf8' }).includes('readline'));
    const r = await cli([]);
    expect(listed(r.out, w.pid)).toBe(true);
    expect(r.code).toBe(1);
    w.kill('SIGKILL');
  });

  it('T7 wait 超时：按时返回 2 并列出还在运行的测试', async () => {
    const t = fakePytest();
    await until(() => execFileSync('ps', ['-o', 'command=', '-p', String(t.pid)], { encoding: 'utf8' }).includes('pytest'));
    const start = Date.now();
    const r = await cli(['wait', '1']);
    expect(r.code).toBe(2);
    expect(listed(r.out, t.pid)).toBe(true);
    expect(r.out).toContain('不要运行测试');
    expect(Date.now() - start).toBeLessThan(10_000);
    t.kill('SIGKILL');
  });

  it('T8 读不到进程表：返回 3，不当作没有测试', async () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, 'ps'), '#!/bin/sh\necho broken >&2\nexit 1\n', { mode: 0o755 });
    const r = await cli([], { env: { ...process.env, PATH: d } });
    expect(r.code).toBe(3);
    expect(r.out).toContain('无法确认');
    expect(r.out).not.toContain('没有测试在运行');
  });

  it('T8 进程表是空的（读到了但没有自己）：返回 3', async () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, 'ps'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const r = await cli(['wait', '5'], { env: { ...process.env, PATH: d } });
    expect(r.code).toBe(3);
    expect(r.out).toContain('无法确认');
  });

  it('参数不对：返回 3 并说明用法', async () => {
    for (const a of [['wait', '0'], ['wait', 'x'], ['wait', '1.5'], ['other'], ['wait', '5', '6']]) {
      const r = await cli(a);
      expect(r.code).toBe(3);
      expect(r.out).toContain('用法');
    }
  });
});

describe('T9 自动快速测试 stop-tests.sh 用统一检查', () => {
  /** 临时项目目录：只放 stop-tests.sh、Node 版本检查（B2，与真项目相同）和一个按指定结果退出的检查脚本 */
  function project(code, says) {
    const d = tmp();
    fs.mkdirSync(path.join(d, 'scripts/hooks'), { recursive: true });
    fs.mkdirSync(path.join(d, '.claude/hook-state'), { recursive: true });
    fs.copyFileSync(HOOK, path.join(d, 'scripts/hooks/stop-tests.sh'));
    fs.copyFileSync(path.join(ROOT, 'scripts/check-node.mjs'), path.join(d, 'scripts/check-node.mjs'));
    fs.copyFileSync(path.join(ROOT, 'scripts/is-main.mjs'), path.join(d, 'scripts/is-main.mjs')); // check-node 引用它（ISS-166）
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(d, 'package.json'));
    // 与真脚本一致：结果 0 / 1 写普通输出，无法确认写错误输出
    const out = code === 3 ? 'console.error' : 'console.log';
    fs.writeFileSync(path.join(d, 'scripts/tests-busy.mjs'), `${out}(${JSON.stringify(says)}); process.exitCode = ${code};\n`);
    fs.writeFileSync(path.join(d, '.claude/hook-state/changed'), 'docs\n');
    return d;
  }
  function hook(d) {
    const out = execFileSync('/bin/sh', [path.join(d, 'scripts/hooks/stop-tests.sh')], { env: { ...process.env, CLAUDE_PROJECT_DIR: d }, encoding: 'utf8' });
    return JSON.parse(out);
  }

  it('有测试在运行：本轮不跑，保留改动标记', () => {
    const d = project(1, '有测试在运行：\n  9  pytest');
    expect(hook(d).systemMessage).toContain('其他测试正在运行');
    expect(fs.existsSync(path.join(d, '.claude/hook-state/changed'))).toBe(true);
  });

  it('无法确认：本轮不跑，保留改动标记，说明原因', () => {
    const d = project(3, '无法确认是否有测试在运行：broken');
    const m = hook(d).systemMessage;
    expect(m).toContain('无法确认');
    expect(m).toContain('broken');
    expect(fs.existsSync(path.join(d, '.claude/hook-state/changed'))).toBe(true);
  });

  it('没有测试在运行：照常往下走（这里改动标记不涉及单元 / 后端，直接通过并清标记）', () => {
    const d = project(0, '没有测试在运行');
    expect(hook(d).systemMessage).toContain('自动快速测试通过');
    expect(fs.existsSync(path.join(d, '.claude/hook-state/changed'))).toBe(false);
  });
});

describe('其他地方也用统一检查（2026-10-28 用户确认报告第六节 2）', () => {
  /** 临时目录：只放 m4_3_dryrun.sh、按指定结果退出的检查脚本、记录是否被调用的 e2e-stack.sh */
  function dry(code) {
    const d = tmp();
    fs.mkdirSync(path.join(d, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(d, 'tests/real'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'tests/real/m4_3_dryrun.sh'), path.join(d, 'tests/real/m4_3_dryrun.sh'));
    fs.writeFileSync(path.join(d, 'scripts/tests-busy.mjs'), `process.exitCode = ${code};\n`);
    fs.writeFileSync(path.join(d, 'scripts/e2e-stack.sh'), `#!/bin/sh\necho "$1" >> "${d}/stack-called"\nexit 1\n`, { mode: 0o755 });
    return d;
  }
  function run(d) {
    try {
      return { code: 0, out: execFileSync('/bin/sh', [path.join(d, 'tests/real/m4_3_dryrun.sh'), path.join(d, 'out')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
    } catch (e) {
      return { code: e.status, out: `${e.stdout}${e.stderr}` };
    }
  }

  it('m4_3_dryrun.sh：有测试在运行或无法确认时不试跑、不启动测试服务', () => {
    for (const code of [1, 3]) {
      const d = dry(code);
      const r = run(d);
      expect(r.code).toBe(1);
      expect(r.out).toContain('有其他测试在运行，不试跑');
      expect(fs.existsSync(path.join(d, 'stack-called'))).toBe(false);
    }
  });

  it('m4_3_dryrun.sh：没有测试在运行时往下走（这里假的测试服务启动失败就停）', () => {
    const d = dry(0);
    const r = run(d);
    expect(r.out).not.toContain('不试跑');
    expect(fs.readFileSync(path.join(d, 'stack-called'), 'utf8')).toContain('up');
  });

  it('m4_3_preflight.mjs 用统一检查，不再自己按字样找测试', () => {
    const src = fs.readFileSync(path.join(ROOT, 'tests/real/m4_3_preflight.mjs'), 'utf8');
    expect(src).toMatch(/import \{ check as testsRunning \} from '\.\.\/\.\.\/scripts\/tests-busy\.mjs'/);
    expect(src).toMatch(/tests = testsRunning\(\)/);
    expect(src).not.toMatch(/pytest\|vitest/);
  });

  it('scripts/ 与 tests/real/ 里除统一检查外不用 pgrep（注释除外；要找开发服务等别的进程时再按需放宽）', () => {
    const hits = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const f = path.join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== 'node_modules') walk(f); continue; }
        if (!e.isFile()) continue; // 失效链接、套接字（如浏览器资料目录的 SingletonLock）跳过
        if (/tests-busy\.(test\.)?mjs$/.test(f)) continue;
        fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
          const code = line.replace(/^\s*(#|\/\/).*$/, '');
          if (/\bpgrep\b/.test(code)) hits.push(`${path.relative(ROOT, f)}:${i + 1}`);
        });
      }
    };
    walk(path.join(ROOT, 'scripts'));
    walk(path.join(ROOT, 'tests/real'));
    expect(hits).toEqual([]);
  });
});
