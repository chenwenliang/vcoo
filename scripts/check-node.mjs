#!/usr/bin/env node
// 检查当前 Node 是否符合根 package.json 的 engines.node（PLAN-015-v1-B2，R-P2-26）。版本要求只写在 package.json 一处。
// 用法：node scripts/check-node.mjs    符合返回 0；不符合返回 1 并说明需要的版本。
// 只认 ^主.次.修 与用 || 连接的写法；看不懂的写法也当作不符合（宁可停下）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './is-main.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'); // 路径带空格、中文时也对（审查中 1）
const VERSION = /^v?(\d+)\.(\d+)\.(\d+)$/;
const CARET = /^\^(\d+)\.(\d+)\.(\d+)$/;

/** 范围写法是否看得懂（^主.次.修，可用 || 连接） */
export function readable(range) {
  return String(range).split('||').every((part) => CARET.test(part.trim()));
}

/** 版本 v 是否符合范围 range（^a.b.c：主版本相同且不低于 a.b.c） */
export function satisfies(v, range) {
  const have = String(v).match(VERSION);
  if (!have) return false;
  const [maj, min, pat] = have.slice(1).map(Number);
  const parts = String(range).split('||').map((part) => part.trim().match(CARET));
  if (parts.some((want) => !want)) return false; // 有一段看不懂，整个范围都不认
  return parts.some((want) => {
    const [a, b, c] = want.slice(1).map(Number);
    return maj === a && (min > b || (min === b && pat >= c));
  });
}

/** 根 package.json 写的 engines.node；没有就报错 */
export function required(root = ROOT) {
  const range = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).engines?.node;
  if (!range) throw new Error(`${path.join(root, 'package.json')} 没有写 engines.node`);
  return range;
}

/** 不符合时返回说明，符合返回 null */
export function problem(v = process.version, root = ROOT) {
  let range;
  try {
    range = required(root);
  } catch (e) {
    return `读不出需要的 Node 版本（package.json）：${e.message}`;
  }
  if (!readable(range)) return `package.json 的 engines.node 写法看不懂（${range}）：只支持 ^主.次.修 和用 || 连接的写法。`;
  if (satisfies(v, range)) return null;
  return `Node 版本不对：需要 ${range}（package.json 的 engines.node），当前是 ${String(v).replace(/^v/, '')}。请换到符合要求的 Node 再运行。`;
}

if (isMain(import.meta.url)) {
  const msg = problem();
  if (msg) {
    console.error(msg);
    process.exit(1);
  }
}
