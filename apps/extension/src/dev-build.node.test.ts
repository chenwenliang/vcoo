/// <reference types="node" />
// 需要 Node（读写临时目录、调用构建脚本）：由 vitest 运行；类型检查时用上面引用的 Node 类型说明（B1）

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildId } from '../scripts/build-id.mjs';
import { buildOf, devStale } from './dev-build';

describe('F16.5 构建编号', () => {
  const dir = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-build-'));
    fs.mkdirSync(path.join(d, 'chunks'));
    fs.writeFileSync(path.join(d, 'sw.js'), 'a');
    fs.writeFileSync(path.join(d, 'chunks', 'x.js'), 'b');
    return d;
  };

  it('内容不变编号不变；清单不计入；内容或文件名变了编号就变', () => {
    const a = dir();
    const b = dir();
    const id = buildId(a);
    expect(id).toMatch(/^[0-9a-f]{8}$/);
    expect(buildId(b)).toBe(id);
    fs.writeFileSync(path.join(b, 'manifest.json'), '{"version_name":"0.1.0 (00000000)"}');
    expect(buildId(b)).toBe(id);
    fs.writeFileSync(path.join(b, 'sw.js'), 'a2');
    expect(buildId(b)).not.toBe(id);
    fs.renameSync(path.join(a, 'chunks', 'x.js'), path.join(a, 'chunks', 'y.js'));
    expect(buildId(a)).not.toBe(id);
  });

  it('从版本名称读出编号', () => {
    expect(buildOf('0.1.0 (1a2b3c4d)')).toBe('1a2b3c4d');
    expect(buildOf('0.1.0')).toBeNull();
    expect(buildOf(undefined)).toBeNull();
    expect(buildOf('0.1.0 (XYZ)')).toBeNull();
  });

  it('是否过旧', () => {
    expect(devStale('development', '1a2b3c4d', '9f9f9f9f')).toBe(true);
    expect(devStale('development', null, '9f9f9f9f')).toBe(false); // 没有编号 = 发布包（直接下载版）：不提示（M4.9 用户选 A）
    expect(devStale('development', '1a2b3c4d', '1a2b3c4d')).toBe(false);
    expect(devStale('development', '1a2b3c4d', null)).toBe(false); // 正式环境 / 未构建 / 读不出
    expect(devStale('normal', '1a2b3c4d', '9f9f9f9f')).toBe(false); // 商店安装
    expect(devStale('other', null, '9f9f9f9f')).toBe(false);
  });
});
