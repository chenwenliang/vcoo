import { describe, expect, it } from 'vitest';
import type { FromSeg, SegmentBody, ToSeg } from '../segment/protocol';
import type { AudioRules } from '../segment/rules';
import { SegLink, type PortLike } from './seglink';

const RULES = { format: 'opus', bitrate: 24000 } as AudioRules;

function fakePort() {
  const sent: ToSeg[] = [];
  let onMsg: (m: FromSeg) => void = () => undefined;
  let onDisc: () => void = () => undefined;
  const port: PortLike = {
    postMessage: (m) => void sent.push(m),
    disconnect: () => undefined,
    onMessage: { addListener: (fn) => void (onMsg = fn) },
    onDisconnect: { addListener: (fn) => void (onDisc = fn) },
  };
  return { port, sent, recv: (m: FromSeg) => onMsg(m), drop: () => onDisc() };
}

const body = (start: number, end: number, seq: number): SegmentBody => ({ epoch: 0, seq, source: 'c', start_frame: start, end_frame: end, audio_start_frame: start, format: 'opus', audio: 'AA==', sha256: '0'.repeat(64), anchors: [] });
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('切段连接（录音脚本一侧，ISS-181 S3）', () => {
  it('第一次用时先请插件后台建隐藏页面再连；先发切段设置，再按顺序发声音', async () => {
    const p = fakePort();
    const calls: string[] = [];
    const link = new SegLink('job_1', RULES, () => undefined, () => undefined, { ensure: async () => void calls.push('ensure'), connect: (name) => (calls.push(name), p.port) });
    link.push(0, 'c', 0, new Int16Array(16000), []);
    link.push(0, 'c', 16000, new Int16Array(16000), []);
    await tick();
    expect(calls).toEqual(['ensure', 'vco-seg:job_1']);
    expect(p.sent.map((m) => m.type)).toEqual(['rules', 'pcm', 'pcm']);
    expect(p.sent[0]).toMatchObject({ rules: RULES, seq: 0 });
  });

  it('切回来的段交给上传队列；隐藏页面意外关闭：手上还没切回来的记缺口，下次重连并接着用序号', async () => {
    let p = fakePort();
    const got: SegmentBody[] = [];
    const lost: number[] = [];
    const link = new SegLink('job_1', RULES, (b) => got.push(b), (ms) => lost.push(ms), { ensure: async () => undefined, connect: () => p.port });
    link.push(0, 'c', 0, new Int16Array(48000), []);
    await tick();
    p.recv({ type: 'seg', body: body(0, 32000, 7) });
    expect(got).toHaveLength(1);
    p.drop();
    expect(lost).toEqual([1000]); // 还有 16000 帧没切回来
    p = fakePort();
    link.push(1, 'c', 60000, new Int16Array(16000), []);
    await tick();
    expect(p.sent[0]).toMatchObject({ type: 'rules', seq: 8 });
  });

  it('录音结束：等隐藏页面全部交完（ended）；最多等到时限', async () => {
    const p = fakePort();
    const link = new SegLink('job_1', RULES, () => undefined, () => undefined, { ensure: async () => undefined, connect: () => p.port });
    link.push(0, 'c', 0, new Int16Array(100), []);
    await tick();
    const done = link.end(5000);
    await tick();
    expect(p.sent.at(-1)).toEqual({ type: 'end' });
    p.recv({ type: 'ended' });
    await done;
    const t0 = Date.now();
    const q = fakePort();
    const l2 = new SegLink('job_2', RULES, () => undefined, () => undefined, { ensure: async () => undefined, connect: () => q.port });
    l2.push(0, 'c', 0, new Int16Array(100), []);
    await tick();
    await l2.end(50);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('还没连上时的播放位置不丢：连上后（切段设置之后）送到（开头位置 0 才能让“离播放位置不到 8 秒就切下”生效，同原后端）', async () => {
    const p = fakePort();
    const link = new SegLink('job_1', RULES, () => undefined, () => undefined, { ensure: async () => undefined, connect: () => p.port });
    link.position(0, false);
    await tick();
    expect(p.sent.map((m) => m.type)).toEqual(['rules', 'pos']);
    expect(p.sent[1]).toEqual({ type: 'pos', ms: 0, waiting: false });
  });

  it('改格式：之后的段按新格式编', async () => {
    const p = fakePort();
    const link = new SegLink('job_1', RULES, () => undefined, () => undefined, { ensure: async () => undefined, connect: () => p.port });
    link.setFormat('wav');
    await tick();
    expect(p.sent.map((m) => m.type)).toEqual(['rules', 'format']);
    expect(link.format).toBe('wav');
  });

  it('隐藏页面被关掉、连接方收不到断开（独立审查 H2）：送出的声音 8 秒没有回声，下一次送声音时当连接已断——记缺口、重建隐藏页面再连', async () => {
    let p = fakePort();
    const lost: number[] = [];
    let t = 0;
    let ensured = 0;
    const link = new SegLink('job_1', RULES, () => undefined, (ms) => lost.push(ms), { ensure: async () => void ensured++, connect: () => p.port, now: () => t });
    link.push(0, 'c', 0, new Int16Array(16000), []);
    await tick();
    p.recv({ type: 'got' }); // 有回声：隐藏页面在
    t = 1000;
    link.push(0, 'c', 16000, new Int16Array(16000), []);
    await tick(); // 这一块没有回声（隐藏页面没了）
    t = 9000;
    link.push(0, 'c', 32000, new Int16Array(16000), []); // 8 秒内：还不算断
    await tick();
    expect(lost).toEqual([]);
    const old = p;
    p = fakePort();
    t = 9100; // 最早没回声的一块已过 8.1 秒
    link.push(0, 'c', 48000, new Int16Array(16000), []);
    await tick();
    expect(lost).toEqual([3000]); // 手上还没切回来的 3 秒记缺口
    expect(ensured).toBe(2); // 请插件后台重建隐藏页面
    expect(p.sent.map((m) => m.type)).toEqual(['rules', 'pcm']); // 新连接：先发设置再发这块声音
    old.recv({ type: 'seg', body: body(0, 16000, 0) }); // 旧连接迟到的消息不再算
    expect(lost).toEqual([3000]);
  });

  it('一直有回声：不当断开', async () => {
    const p = fakePort();
    const lost: number[] = [];
    let t = 0;
    const link = new SegLink('job_1', RULES, () => undefined, (ms) => lost.push(ms), { ensure: async () => undefined, connect: () => p.port, now: () => t });
    for (let k = 0; k < 30; k++) {
      t = k * 1000;
      link.push(0, 'c', k * 16000, new Int16Array(16000), []);
      await tick();
      p.recv({ type: 'got' });
    }
    expect(lost).toEqual([]);
    expect(p.sent.filter((m) => m.type === 'pcm')).toHaveLength(30);
  });

  it('连不上隐藏页面（建不起来）：这块声音记为缺口（独立审查 M1），下一块再试', async () => {
    const p = fakePort();
    const lost: number[] = [];
    let fail = true;
    const link = new SegLink('job_1', RULES, () => undefined, (ms) => lost.push(ms), {
      ensure: async () => {
        if (fail) throw new Error('no offscreen');
      },
      connect: () => p.port,
    });
    link.push(0, 'c', 0, new Int16Array(16000), []);
    await tick();
    await tick();
    expect(lost).toEqual([1000]);
    fail = false;
    link.push(1, 'c', 16000, new Int16Array(8000), []);
    await tick();
    await tick();
    expect(lost).toEqual([1000]);
    expect(p.sent.map((m) => m.type)).toEqual(['rules', 'pcm']);
  });
});
