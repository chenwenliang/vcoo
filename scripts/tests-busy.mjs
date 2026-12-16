#!/usr/bin/env node
// 统一检查“有没有测试在运行”（ISS-159，PLAN-016-v1）。
// 用法：node scripts/tests-busy.mjs          检查一次：0 没有测试在运行，1 有（列出）
//       node scripts/tests-busy.mjs wait [秒] 等到没有测试再返回 0；超过最长时间返回 2 并列出还在运行的测试
// 读不到进程表或参数不对返回 3（不当作空闲）。
// 不靠字样过滤：不算自己和所有上级进程、不算只在命令文字里提到这些字样的命令行解释程序（sh -c …，含管道另开的副本）、不算查找工具本身。
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { isMain } from './is-main.mjs';

/** 认作测试的范围（测试规范第 5 节，PLAN-016-v1 Q2）；最后一种是分路工具（pytest-xdist 经 execnet）启动的工作进程，总控进程先退出时它们还可能再跑一小会儿（execnet 最多约 15 秒后自行结束；PLAN-033 修订 1） */
export const TEST_PATTERN = /pytest|vitest|playwright|e2e\.sh|collect-evidence|exec\(eval\(sys\.stdin\.readline\(\)\)\)/;
/** wait 默认最长等待（PLAN-016-v1 Q1） */
export const WAIT_MAX_S = 30 * 60;
/** 最多列出几个进程，其余只写个数（浏览器测试会开上百个进程；2026-10-28 用户同意） */
export const SHOW_MAX = 20;
const POLL_S = 10;
const REPORT_S = 60;
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
const FINDERS = new Set(['pgrep', 'pkill', 'grep', 'egrep', 'fgrep', 'ugrep', 'rg', 'ag', 'ack', 'ps']);

/** ps -o pid=,ppid=,command= 的输出 → [{ pid, ppid, command }] */
export function parsePs(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] });
  }
  return out;
}

/** 命令行解释程序带 -c（命令文字只是参数）或查找工具：命令文字里的字样不代表有测试在跑 */
function mentionOnly(command) {
  const words = command.trim().split(/\s+/);
  const name = path.basename(words[0]).replace(/^-/, '');
  if (FINDERS.has(name)) return true;
  if (!SHELLS.has(name)) return false;
  // 只看命令文字之前的选项：-o / +o / -O 与 --rcfile / --init-file / --emulate 后面跟一个参数（--选项=值 不跟）
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    if (/^--[A-Za-z][\w-]*(=\S*)?$/.test(w)) {
      if (w === '--rcfile' || w === '--init-file' || w === '--emulate') i++;
      continue;
    }
    if (!/^[-+][A-Za-z]+$/.test(w)) break;
    if (w[0] === '-' && w.includes('c')) return true;
    if (/[oO]$/.test(w)) i++;
  }
  return false;
}

/** 进程表中正在运行的测试；selfPid 及其所有上级不算 */
export function running(procs, selfPid) {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const skip = new Set();
  for (let p = selfPid; p && !skip.has(p); p = byPid.get(p)?.ppid) skip.add(p);
  return procs.filter((p) => !skip.has(p.pid) && TEST_PATTERN.test(p.command) && !mentionOnly(p.command));
}

/** 读本机进程表并检查一次；读不到（或表里没有自己）就抛错 */
export function check(selfPid = process.pid) {
  const procs = parsePs(execFileSync('ps', ['-A', '-ww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 64 << 20 }));
  if (!procs.some((p) => p.pid === selfPid)) throw new Error('进程表里找不到检查脚本自己');
  return running(procs, selfPid);
}

/** 每 pollMs 查一次，直到 probe() 为空或超过 maxMs；返回 { idle, list } */
export async function waitIdle(probe, maxMs, { pollMs = POLL_S * 1000, reportMs = REPORT_S * 1000, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {} } = {}) {
  const start = now();
  let reported = start;
  for (;;) {
    const list = probe();
    if (!list.length) return { idle: true, list };
    const used = now() - start;
    if (used >= maxMs) return { idle: false, list };
    if (now() - reported >= reportMs) {
      reported = now();
      log(`已等 ${Math.round(used / 1000)} 秒，还在运行：\n${show(list)}`);
    }
    await sleep(Math.min(pollMs, maxMs - used));
  }
}

export function show(list) {
  const lines = list.slice(0, SHOW_MAX).map((p) => `  ${p.pid}  ${p.command.slice(0, 160)}`);
  if (list.length > SHOW_MAX) lines.push(`  …还有 ${list.length - SHOW_MAX} 个`);
  return lines.join('\n');
}

async function main(args) {
  const [mode, sec] = args;
  if (mode === undefined) {
    const list = check();
    if (!list.length) return console.log('没有测试在运行'), 0;
    console.log(`有测试在运行：\n${show(list)}`);
    return 1;
  }
  const maxS = sec === undefined ? WAIT_MAX_S : Number(sec);
  if (mode !== 'wait' || !Number.isInteger(maxS) || maxS <= 0 || args.length > 2) {
    console.error('用法：node scripts/tests-busy.mjs [wait [最长秒数]]');
    return 3;
  }
  const r = await waitIdle(() => check(), maxS * 1000, { log: (m) => console.log(m) });
  if (r.idle) return console.log('没有测试在运行'), 0;
  console.log(`等了 ${maxS} 秒仍有测试在运行（不要运行测试，如实报告）：\n${show(r.list)}`);
  return 2;
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (e) => { console.error(`无法确认是否有测试在运行：${e.message}`); process.exitCode = 3; },
  );
}
