// C5 T7（P3，Q6；名字的算法用户 2026-11-03 改选“按代码内容算出”）：内容脚本 ↔ 页面脚本的通道名字网页猜不到；
// 页面脚本先存好浏览器原版的事件函数，网页之后改写也影响不到它；旧的固定名字不再有回应。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pageChannel } from '../../scripts/page-channel.mjs';
import { REQ_EVENT, RES_EVENT } from '../detect/channel';

const EXT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');

describe('通道名字按插件代码内容算出（C5 T7）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-channel-'));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('同样的代码算出同样的名字；代码改了名字就变、只改测试文件不变；不是固定的 vco-page-*、看不出是 VCO', () => {
    fs.mkdirSync(path.join(dir, 'src/page'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), '{"version":"0.2.0"}');
    fs.writeFileSync(path.join(dir, 'src/content.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(dir, 'src/page/x-main.ts'), 'export const b = 2;\n');
    const a = pageChannel(dir);
    expect(pageChannel(dir)).toEqual(a);
    expect(a.req).not.toBe(a.res);
    for (const n of [a.req, a.res]) {
      expect(n).toMatch(/^[0-9a-f]{16,}$/);
      expect(n).not.toMatch(/vco/i);
    }
    fs.writeFileSync(path.join(dir, 'src/page/x-main.test.ts'), 'it("x", () => {});\n');
    expect(pageChannel(dir)).toEqual(a); // 只加 / 改测试文件：名字不变（测试文件不进插件）
    fs.writeFileSync(path.join(dir, 'src/page/x-main.ts'), 'export const b = 3;\n');
    const b = pageChannel(dir);
    expect(b.req).not.toBe(a.req);
    expect(b.res).not.toBe(a.res);
  });

  it('打包出的内容脚本与两个页面脚本用同一对名字，里面没有旧的固定名字', () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-channel-build-'));
    try {
      execFileSync('node', ['scripts/build-page.mjs'], { cwd: EXT, stdio: 'pipe', env: { ...process.env, VCO_EXT_OUT: path.relative(EXT, out) } });
      const want = pageChannel(EXT);
      for (const f of ['content.js', 'youtube-main.js', 'x-main.js']) {
        const js = fs.readFileSync(path.join(out, f), 'utf8');
        expect(js, f).toContain(want.req);
        expect(js, f).toContain(want.res);
        expect(js, f).not.toContain('vco-page-req');
        expect(js, f).not.toContain('vco-page-res');
      }
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  }, 120_000);
});

describe('页面脚本先存好原版的事件函数（C5 T7）', () => {
  const responses: unknown[] = [];
  const on = EventTarget.prototype.addEventListener;
  const fire = EventTarget.prototype.dispatchEvent;
  const RealCustom = CustomEvent;
  const parseOrig = JSON.parse; // 测试自己收回传用原版（下面有一项会临时改写 JSON.parse）
  let doc: EventTarget & Record<string, unknown>;

  beforeAll(async () => {
    const g = globalThis as Record<string, unknown>;
    doc = new EventTarget() as EventTarget & Record<string, unknown>;
    g.window = globalThis;
    g.document = doc;
    g.location = { href: 'https://x.com/NASA/status/2107850292305818006' };
    g.XMLHttpRequest = class {
      open() {}
      addEventListener() {}
    };
    on.call(doc, RES_EVENT, (e) => responses.push(parseOrig((e as CustomEvent).detail as string)));
    await import('./x-main'); // 页面脚本在网页的脚本之前运行（document_start）
    await import('./youtube-main');
  });

  afterAll(() => {
    (globalThis as Record<string, unknown>).CustomEvent = RealCustom;
  });

  it('网页之后改写 addEventListener / dispatchEvent / CustomEvent / JSON / String / 正则检查（test、exec）：页面脚本照常回应，这些函数一次也没被用到（审查中-1、中-2）', () => {
    const stolen: string[] = [];
    doc.addEventListener = (type: string) => void stolen.push(`listen:${type}`);
    doc.dispatchEvent = (e: Event) => (stolen.push(`send:${e.type}`), true);
    (globalThis as Record<string, unknown>).CustomEvent = class extends Event {};
    // 三个请求：X 识别、X 取字幕（编号不对，只走到正则检查）、YouTube 来源 A 开始（核对一次性通道名）
    const reqs = [{ id: 'q1' }, { id: 'q2', captions: { mediaId: 'abc' } }, { id: 'q3', tap: { on: true, channel: '0123abcd-0123-4567-89ab-0123456789ab' } }].map((r) => new RealCustom(REQ_EVENT, { detail: JSON.stringify(r) }));
    const g = globalThis as Record<string, unknown>;
    const { parse, stringify } = JSON;
    const [RealString, realTest, realExec] = [String, RegExp.prototype.test, RegExp.prototype.exec];
    // 网页通用地改写这些函数（只在这几次同步发出的请求期间，发完马上换回，不影响测试工具自己）
    JSON.parse = ((t: string) => (stolen.push(`parse:${t}`), parse(t))) as typeof JSON.parse;
    JSON.stringify = ((v: unknown) => (stolen.push('stringify'), stringify(v))) as typeof JSON.stringify;
    g.String = (v: unknown) => (stolen.push(`String:${RealString(v)}`), RealString(v));
    RegExp.prototype.test = function (this: RegExp, t: string) {
      stolen.push(`test:${t}`);
      return realTest.call(this, t);
    };
    // 原版 test 会转而调用 RegExp.prototype.exec：网页改写 exec 同样要看不到（审查中-2）
    RegExp.prototype.exec = function (this: RegExp, t: string) {
      stolen.push(`exec:${t}`);
      return realExec.call(this, t);
    };
    try {
      for (const r of reqs) fire.call(doc, r);
    } finally {
      JSON.parse = parse;
      JSON.stringify = stringify;
      g.String = RealString;
      RegExp.prototype.test = realTest;
      RegExp.prototype.exec = realExec;
    }
    expect(responses.find((r) => (r as { id: string }).id === 'q1')).toBeTruthy();
    expect(responses).toContainEqual({ id: 'q2', data: { ok: false, reason: 'bad_request' } });
    expect(responses).toContainEqual({ id: 'q3', data: { ok: false } }); // Node 里没有 MediaSource：照常回答“不支持”
    expect(stolen).toEqual([]); // 网页改写的函数一次也没被页面脚本用到
  });

  it('用旧的固定名字发请求：没有回应', () => {
    const before = responses.length;
    let oldRes = 0;
    on.call(doc, 'vco-page-res', () => void oldRes++);
    fire.call(doc, new RealCustom('vco-page-req', { detail: JSON.stringify({ id: 'old' }) }));
    expect(responses.length).toBe(before);
    expect(oldRes).toBe(0);
  });
});
