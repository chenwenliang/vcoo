/**
 * 说明书：docs/reference/modules.md 3.6（改这里时同步更新）。规则原样来自原后端（worker/audio.py _cut、domain/audio_rules.py should_flush、
 * worker/vad.py）；提前拿到的声音什么时候切尾巴见 PLAN-025-v4-S3 修订 4。时间与计时器由调用者传入（单元测试用假的）。
 */
import { FRAME, SAMPLE_RATE, chooseCut, firstSpeech, isSilent, type AudioRules } from './rules';

export type Source = 'a' | 'b' | 'c';

export interface SegOut {
  epoch: number;
  source: Source;
  start: number;
  end: number;
  silent: boolean;
  audioStart: number | null;
  pcm: Int16Array | null;
  idleMs: number | null;
}

export interface VadLike {
  push(pcm: Int16Array): Promise<number[]>;
}

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
}

const ahead = (s: Source) => s === 'a' || s === 'b';
const ms = (frame: number) => (frame * 1000) / SAMPLE_RATE;

class Stream {
  pcm = new Int16Array(0);
  probs: number[] = [];
  origin: number;
  timer: unknown = null;
  lastAt = 0;
  constructor(
    readonly epoch: number,
    readonly source: Source,
    public start: number,
    public vad: VadLike,
  ) {
    this.origin = start;
  }
  get end(): number {
    return this.start + this.pcm.length;
  }
}

export class Segmenter {
  private streams = new Map<string, Stream>();
  private cut = new Map<number, [number, number][]>();
  private newest = -1;
  private posMs: number | null = null;
  private waitingAt = -Infinity;
  private chain: Promise<void> = Promise.resolve();
  private ended = false;
  private heardAt = new Map<number, number>();

  constructor(
    private rules: AudioRules,
    private makeVad: () => VadLike,
    private emit: (s: SegOut) => void,
    private clock: Clock,
  ) {}

  setRules(r: AudioRules): void {
    this.rules = r;
  }

  private run(fn: () => Promise<void> | void): Promise<void> {
    this.chain = this.chain.then(fn, fn);
    return this.chain;
  }

  push(epoch: number, source: Source, start: number, pcm: Int16Array): Promise<void> {
    return this.run(async () => {
      if (this.ended || !pcm.length) return;
      this.heardAt.set(epoch, this.clock.now());
      for (const k of this.heardAt.keys()) if (k < epoch - 4) this.heardAt.delete(k);
      if (epoch > this.newest) {
        this.newest = epoch;
        for (const s of [...this.streams.values()]) if (s.epoch < epoch) this.flush(s, true);
      }
      const key = `${epoch}:${source}`;
      let s = this.streams.get(key);
      if (s && s.end !== start) {
        this.flush(s, true);
        this.streams.delete(key);
        s = undefined;
      }
      if (!s) {
        s = new Stream(epoch, source, start, this.makeVad());
        this.streams.set(key, s);
      }
      s.lastAt = this.clock.now();
      const merged = new Int16Array(s.pcm.length + pcm.length);
      merged.set(s.pcm);
      merged.set(pcm, s.pcm.length);
      s.pcm = merged;
      s.probs.push(...(await s.vad.push(pcm)));
      this.cutStream(s, false);
      this.checkAhead(s);
      this.arm(s);
    });
  }

  /** waiting：插件正在自动暂停等字幕（ISS-063） */
  position(posMs: number, waiting: boolean): Promise<void> {
    return this.run(() => {
      this.posMs = posMs;
      if (waiting) this.waitingAt = this.clock.now();
      for (const s of [...this.streams.values()]) this.checkAhead(s);
    });
  }

  end(): Promise<void> {
    return this.run(() => {
      for (const s of [...this.streams.values()]) this.flush(s, true);
      this.streams.clear();
      this.ended = true;
    });
  }

  get pendingFrames(): number {
    let n = 0;
    for (const s of this.streams.values()) n += s.pcm.length;
    return n;
  }

  private arm(s: Stream): void {
    if (s.timer !== null) this.clock.clearTimeout(s.timer);
    const byPos = ahead(s.source) && this.posMs !== null;
    s.timer = this.clock.setTimeout(
      () => {
        s.timer = null;
        void this.run(() => {
          if (this.streams.get(`${s.epoch}:${s.source}`) !== s) return;
          if (ahead(s.source) && this.posMs !== null) this.checkAhead(s);
          else this.flush(s, false);
        });
      },
      (byPos ? this.rules.ahead_quiet_flush_s : this.rules.idle_flush_s) * 1000,
    );
  }

  private checkAhead(s: Stream): void {
    if (!ahead(s.source) || !s.pcm.length) return;
    const next = (this.cut.get(s.epoch) ?? []).map(([a]) => a).filter((a) => a > s.start).sort((x, y) => x - y)[0];
    if (next !== undefined && next <= s.end) {
      s.pcm = s.pcm.slice(0, next - s.start);
      s.probs = s.probs.slice(0, Math.floor((next - s.start) / FRAME));
      this.flush(s, true);
      this.streams.delete(`${s.epoch}:${s.source}`);
      return;
    }
    if (this.posMs === null) return;
    const r = this.rules;
    const near = ms(s.end) - this.posMs <= r.ahead_flush_s * 1000;
    const stall = this.clock.now() - this.waitingAt < r.ahead_stall_s * 1000 && ms(s.start) - this.posMs <= r.ahead_stall_window_s * 1000;
    // 修订 4：不满一段的尾巴等这一串安静了才切，免得切成 1 秒一段的碎片
    const quiet = this.clock.now() - s.lastAt >= r.ahead_quiet_flush_s * 1000;
    if ((near || stall) && quiet) this.flush(s, false);
  }

  /** reset：之后不会再接着这一串（换段、不连续、结束） */
  private flush(s: Stream, reset: boolean): void {
    if (s.timer !== null) {
      this.clock.clearTimeout(s.timer);
      s.timer = null;
    }
    this.cutStream(s, true);
    if (reset) return;
    // 同原后端：末尾不在整格上时，之后接着来的声音重新开始算
    if ((s.start - s.origin) % FRAME !== 0) {
      s.vad = this.makeVad();
      s.origin = s.start;
      s.probs = [];
    }
  }

  private cutStream(s: Stream, flush: boolean): void {
    const r = this.rules;
    const keep = Math.round(r.lead_keep_s * SAMPLE_RATE);
    for (;;) {
      if (!s.pcm.length) return;
      let cut = chooseCut(s.probs, r.min_seg_s, flush, r);
      if (cut === null && flush && s.probs.length === 0) cut = 0;
      if (cut === null) return;
      const cutFrame = cut >= s.probs.length ? s.end : s.start + cut * FRAME;
      if (cutFrame - s.start < SAMPLE_RATE / 10 && !flush) return;
      const end = Math.max(cutFrame, s.start + 1);
      const segProbs = s.probs.slice(0, cut);
      const silent = isSilent(segProbs, r);
      const lead = silent ? 0 : Math.max(0, firstSpeech(segProbs, r) * FRAME - keep);
      const out = { epoch: s.epoch, source: s.source, start: s.start, end, silent, audioStart: silent ? null : s.start + lead, pcm: silent ? null : s.pcm.slice(lead, end - s.start) };
      const ranges = this.cut.get(s.epoch) ?? [];
      ranges.push([s.start, end]);
      this.cut.set(s.epoch, ranges);
      const used = end - s.start;
      s.pcm = s.pcm.slice(used);
      s.probs = s.probs.slice(Math.min(cut, s.probs.length));
      s.start = end;
      this.emit({ ...out, idleMs: this.idleAfterCut(s.epoch) });
    }
  }

  private idleAfterCut(epoch: number): number | null {
    for (const x of this.streams.values()) if (x.epoch === epoch && x.pcm.length) return null;
    return Math.max(0, Math.round(this.clock.now() - (this.heardAt.get(epoch) ?? this.clock.now())));
  }
}
