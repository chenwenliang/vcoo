import { describe, expect, it } from 'vitest';
import type { AudioRules } from './rules';
import { Segmenter, type Clock, type SegOut, type VadLike } from './segmenter';

const R: AudioRules = { format: 'opus', bitrate: 24000, vad_on: 0.5, vad_off: 0.35, min_gap_s: 0.2, min_speech_s: 0.3, min_seg_s: 2, target_seg_s: 6, max_seg_s: 10, lead_keep_s: 0.1, idle_flush_s: 2.5, ahead_flush_s: 8, ahead_stall_s: 5, ahead_stall_window_s: 30, ahead_quiet_flush_s: 0.5 };
const SR = 16000;
const FRAME = 512;

/** 假的语音检测：每格的说话概率 = 这一格第一个样本 / 1000（声音里直接写“概率”） */
class FakeVad implements VadLike {
  pending: number[] = [];
  async push(pcm: Int16Array): Promise<number[]> {
    this.pending.push(...pcm);
    const out: number[] = [];
    while (this.pending.length >= FRAME) out.push(this.pending.splice(0, FRAME)[0] / 1000);
    return out;
  }
}

/** 按“说话 / 停顿”秒数生成声音：说话格概率 0.9，停顿 0.1 */
function talk(pattern: [number, boolean][]): Int16Array {
  const out: number[] = [];
  for (const [s, on] of pattern) for (let i = 0; i < Math.round(s * SR); i++) out.push(on ? 900 : 100);
  return Int16Array.from(out);
}

class FakeClock implements Clock {
  t = 0;
  timers = new Map<number, { at: number; fn: () => void }>();
  id = 0;
  now() {
    return this.t;
  }
  setTimeout(fn: () => void, ms: number) {
    this.timers.set(++this.id, { at: this.t + ms, fn });
    return this.id;
  }
  clearTimeout(h: unknown) {
    this.timers.delete(h as number);
  }
  advance(ms: number) {
    this.t += ms;
    for (const [k, v] of [...this.timers]) if (v.at <= this.t) (this.timers.delete(k), v.fn());
  }
}

function setup(rules = R) {
  const out: SegOut[] = [];
  const clock = new FakeClock();
  const seg = new Segmenter(rules, () => new FakeVad(), (s) => out.push(s), clock);
  return { out, clock, seg };
}

/** 一秒一块送进去 */
async function feed(seg: Segmenter, epoch: number, source: 'a' | 'b' | 'c', start: number, pcm: Int16Array) {
  for (let i = 0; i < pcm.length; i += SR) await seg.push(epoch, source, start + i, pcm.subarray(i, i + SR));
}

const brief = (s: SegOut) => [s.start, s.end, s.silent];

describe('切段器（ISS-181 S3 D2、D3）', () => {
  it('切在停顿中间；尾巴先留着，等后面的声音', async () => {
    const { out, seg } = setup();
    await feed(seg, 0, 'c', 0, talk([[3, true], [0.5, false], [3, true]]));
    // 3 秒说话后停顿：停顿从第 94 格开始，满 6 格（0.2 秒）处往回半个停顿 → 第 96 格
    expect(out.map(brief)).toEqual([[0, 96 * FRAME, false]]);
    expect(seg.pendingFrames).toBe(Math.round(6.5 * SR) - 96 * FRAME);
  });

  it('边看边录 idle_flush_s 没有新声音：尾巴切下', async () => {
    const { out, seg, clock } = setup();
    await feed(seg, 0, 'c', 0, talk([[1.5, true]]));
    expect(out).toEqual([]);
    clock.advance(2400);
    await seg.position(0, false);
    expect(out).toEqual([]);
    clock.advance(200);
    await seg.position(0, false);
    expect(out.map(brief)).toEqual([[0, 24000, false]]);
  });

  it('送识别的起点去掉段首不说话的部分，留 0.1 秒；说话不足 0.3 秒的报静音、不带声音', async () => {
    const { out, seg } = setup();
    await feed(seg, 0, 'c', 0, talk([[1, false], [2, true], [0.5, false], [0.2, true], [2.5, false]]));
    await seg.end();
    const [a, b] = out;
    expect(a.silent).toBe(false);
    expect(a.audioStart).toBe(Math.floor(SR / FRAME) * FRAME + FRAME - 1600); // 第一个说话格往前 0.1 秒
    expect(a.pcm?.length).toBe(a.end - (a.audioStart as number));
    expect(b.silent).toBe(true);
    expect(b.pcm).toBeNull();
    expect(b.audioStart).toBeNull();
  });

  it('一直说话：到 6 秒后切在 6–10 秒说话概率最低处', async () => {
    const { out, seg } = setup();
    const pcm = talk([[12, true]]);
    pcm.fill(600, Math.round(7.5 * SR), Math.round(7.5 * SR) + FRAME); // 7.5 秒处有一格概率低一点（仍在说话）
    await feed(seg, 0, 'c', 0, pcm);
    expect(out.length).toBe(1);
    expect(out[0].end).toBe(Math.ceil((7.5 * SR) / FRAME) * FRAME);
  });

  it('每段至少 min_seg_s（后端按识别配置给，Groq 6 秒）', async () => {
    const { out, seg } = setup({ ...R, min_seg_s: 6 });
    await feed(seg, 0, 'c', 0, talk([[3, true], [0.5, false], [3, true], [0.5, false], [3, true]]));
    expect(out.map((s) => s.end)).toEqual([206 * FRAME]); // 3 秒处的停顿不到 6 秒，跳过；6.5 秒处的停顿从第 204 格开始 → 第 206 格
  });

  it('换段号：旧段号手上的全部切下；同一段号不连续：旧的那串切下、新的一串重新算', async () => {
    const { out, seg } = setup();
    await feed(seg, 0, 'c', 0, talk([[1.5, true]]));
    await feed(seg, 1, 'c', 50 * SR, talk([[1, true]]));
    expect(out.map(brief)).toEqual([[0, 24000, false]]);
    await feed(seg, 1, 'c', 60 * SR, talk([[1, true]])); // 同一段号，帧号跳开（暂停后继续）
    expect(out.map(brief)).toEqual([[0, 24000, false], [50 * SR, 51 * SR, false]]);
  });

  it('提前拿到的声音：播放位置离这块末尾不到 ahead_flush_s 时切下尾巴；不按闲置', async () => {
    const { out, seg, clock } = setup();
    await seg.position(0, false);
    await feed(seg, 1, 'b', 20 * SR, talk([[1.5, true]])); // 视频 20–21.5 秒
    clock.advance(10_000);
    expect(out).toEqual([]); // 知道播放位置：不因闲置切下
    await seg.position(13_000, false);
    expect(out).toEqual([]); // 末尾 21.5 秒 − 13 秒 = 8.5 秒
    await seg.position(13_600, false);
    expect(out.map(brief)).toEqual([[20 * SR, 21.5 * SR, false]]);
  });

  it('提前拿到的声音：正在等字幕且这块在当前位置往后 30 秒内，安静 ahead_quiet_flush_s 后切下尾巴（修订 4）；等字幕的报告超过 5 秒不算', async () => {
    const { out, seg, clock } = setup();
    await seg.position(0, true);
    clock.advance(6000);
    await feed(seg, 1, 'b', 25 * SR, talk([[1.5, true]]));
    clock.advance(600);
    expect(out).toEqual([]); // 等字幕的报告已过 6 秒：不算
    await seg.position(0, true);
    expect(out.map(brief)).toEqual([[25 * SR, 26.5 * SR, false]]); // 新的报告、这一串已安静 0.6 秒：切下
  });

  it('提前拿到的声音离位置近、声音还在快速到来（8 倍速预读）：照常按规则切，不切成 1 秒一段的碎片（修订 4）', async () => {
    const { out, seg, clock } = setup();
    await seg.position(0, false);
    // 视频 0–12 秒：说 3 秒、停 0.5 秒……每 125 毫秒到 1 秒声音（8 倍速）；都离位置不到 8 秒或刚超过
    const pcm = talk([[3, true], [0.5, false], [3, true], [0.5, false], [3, true], [0.5, false], [1.5, true]]);
    for (let i = 0; i < pcm.length; i += SR) {
      await seg.push(1, 'b', i, pcm.subarray(i, i + SR));
      clock.advance(125);
    }
    expect(out.length).toBeGreaterThan(0);
    expect(out.every((s) => s.end - s.start >= 2 * SR)).toBe(true); // 每段至少 min_seg_s
    expect(out.every((s) => s.idleMs === null)).toBe(true); // 手上还有后面的声音
    const before = out.length;
    clock.advance(500); // 预读暂停：这一串已安静 0.5 秒，但末尾（12 秒）离位置 0 超过 8 秒：还不切
    expect(out.length).toBe(before);
    await seg.position(5000, false); // 播到 5 秒：末尾离位置 7 秒（不到 8 秒）且安静 → 不满一段的尾巴切下
    expect(out.length).toBe(before + 1);
    expect(out.at(-1)!.end).toBe(pcm.length);
    expect(out.at(-1)!.idleMs).toBeGreaterThanOrEqual(500);
  });

  it('Groq（每段至少 6 秒）：离位置近时每段也至少 6 秒（修订 4）', async () => {
    const { out, seg, clock } = setup({ ...R, min_seg_s: 6 });
    await seg.position(0, false);
    const pcm = talk([[2, true], [0.5, false], [2, true], [0.5, false], [2, true], [0.5, false], [2, true], [0.5, false], [2, true]]);
    for (let i = 0; i < pcm.length; i += SR) {
      await seg.push(1, 'b', i, pcm.subarray(i, i + SR));
      clock.advance(125);
    }
    expect(out.length).toBeGreaterThan(0);
    expect(out.every((s) => s.end - s.start >= 6 * SR - FRAME)).toBe(true);
  });

  it('提前拿到的声音：后面紧接着已切过的部分，切到那里为止', async () => {
    const { out, seg } = setup();
    await seg.position(0, false);
    await feed(seg, 1, 'b', 10 * SR, talk([[3, true], [0.5, false], [1, true]]));
    expect(out.map(brief)).toEqual([[10 * SR, 10 * SR + 96 * FRAME, false]]);
    // 回头补前面跳过的 8–10 秒：同一段号里新的一串，旧串手上的尾巴先切下（原后端：已有后面的一串）；新的一串接到已切过的 10 秒处就切下
    await feed(seg, 1, 'b', 8 * SR, talk([[2, true]]));
    expect(out.map(brief).slice(1)).toEqual([
      [10 * SR + 96 * FRAME, 14.5 * SR, false],
      [8 * SR, 10 * SR, false],
    ]);
  });

  it('录音结束：手上的全部切下，之后不再收', async () => {
    const { out, seg } = setup();
    await feed(seg, 0, 'c', 0, talk([[1.2, true]]));
    await seg.end();
    expect(out.map(brief)).toEqual([[0, 1.2 * SR, false]]);
    await feed(seg, 0, 'c', 1.2 * SR, talk([[1, true]]));
    expect(out.length).toBe(1);
  });

  it('切到末尾、末尾不在整格上：之后接着来的声音重新开始算（与原后端缓存对不上整格时一样）', async () => {
    const made: FakeVad[] = [];
    const out: SegOut[] = [];
    const clock = new FakeClock();
    const seg = new Segmenter(R, () => (made.push(new FakeVad()), made.at(-1)!), (s) => out.push(s), clock);
    await seg.push(0, 'c', 0, talk([[1.01, true]]));
    clock.advance(2500);
    await seg.position(0, false);
    expect(out.length).toBe(1);
    await seg.push(0, 'c', 16160, talk([[1, true]]));
    expect(made.length).toBe(2);
  });

  it('每段带“手上是否还有声音”（独立审查 H1）：连续说话中切出的段为 null；没有新声音切下的尾巴带闲了多久', async () => {
    const { out, seg, clock } = setup();
    await feed(seg, 0, 'c', 0, talk([[3, true], [0.5, false], [3, true]]));
    expect(out.map((s) => s.idleMs)).toEqual([null]); // 停顿处切下，后面的话还在手上
    clock.advance(2600); // 2.5 秒没有新声音：尾巴切下
    await seg.position(0, false);
    expect(out.length).toBe(2);
    expect(out[1].idleMs).toBe(2600); // 距最后一块声音的时间（假时钟一次走到 2.6 秒才触发计时器；真实时钟约 2.5 秒）
  });

  it('同一段号别的来源手上还有声音：切下的尾巴也算“手上还有”', async () => {
    const { out, seg, clock } = setup();
    await feed(seg, 0, 'c', 0, talk([[1, true]]));
    await feed(seg, 0, 'b', 32000, talk([[3, true]]));
    await seg.position(0, false);
    clock.advance(500); // b：提前拿到、离位置不到 8 秒，安静 0.5 秒后全部切下（修订 4）；c 还在手上（边看边录 2.5 秒才切）
    await seg.position(0, false);
    const b = out.filter((s) => s.source === 'b');
    expect(b.length).toBeGreaterThan(0);
    expect(b[b.length - 1].idleMs).toBe(null);
    await seg.end();
    expect(out[out.length - 1].idleMs).toBe(500); // 结束：全部切下，手上没有了；距最后一次收到声音 0.5 秒
  });
});
