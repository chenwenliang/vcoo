/** 说明书：docs/reference/modules.md 3.4（来源 A）（改这里时同步更新）。S1 决定 D1；广告数据不处理（N5）；跳跃后已识别过的由后端去重（S2b P1）。 */
import { readChannels } from './capture';
import { primingSeconds, type CodecConfig } from './media';
import { Chunker, mixDown } from './model';

export interface AheadSink {
  /** 新段号（与边看边录共用一个计数，段号不重复） */
  alloc(): number;
  pushAhead(source: 'a' | 'b', epoch: number, start: number, pcm: Int16Array): void;
}

interface Wire {
  sb: number;
  ad: boolean;
  cfg: { codec: string; sampleRate: number; numberOfChannels: number; description: string | null };
  frames: [number, number, string][];
}

/**
 * ISS-054：网页可能伪造声音帧。不按 video.buffered 核对（第二次独立审查重要 1）：它是声音、画面两个缓冲区的交集，
 * 真实 YouTube 声音常比画面多缓冲几秒，会把真声音拒收。
 */
const ACCEPT_BEHIND_S = 10;
const ACCEPT_AHEAD_S = 180;
/** 播放器开头、每次拖动各约下载 40 秒 */
const MAX_MEDIA_S_PER_MIN = 240;
const JUMP_S = 0.25;
const RANGE_GAP_MS = 120;

function fromB64(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

export class Ranges {
  list: [number, number][] = [];

  add(a: number, b: number): void {
    const l = this.list;
    const last = l[l.length - 1];
    if (last && a >= last[0] - RANGE_GAP_MS && a <= last[1] + RANGE_GAP_MS) {
      last[0] = Math.min(last[0], a);
      last[1] = Math.max(last[1], b);
      return;
    }
    l.push([a, b]);
    l.sort((x, y) => x[0] - y[0]);
    const out: [number, number][] = [];
    for (const r of l) {
      const p = out[out.length - 1];
      if (p && r[0] <= p[1] + RANGE_GAP_MS) p[1] = Math.max(p[1], r[1]);
      else out.push([r[0], r[1]]);
    }
    this.list = out;
  }

  until(at: number): number | null {
    const r = this.list.find(([a, b]) => a - RANGE_GAP_MS <= at && at <= b);
    return r ? r[1] : null;
  }
}

interface Stream {
  key: string;
  cfg: CodecConfig;
  decoder: AudioDecoder | null;
  expect: number | null;
  chunker: Chunker | null;
  epoch: number;
  lastEnd: number;
}

export class AheadTap {
  readonly channel = crypto.randomUUID();
  readonly ranges = new Ranges();
  errors = 0;
  frames = 0;
  decoded = 0;
  private streams = new Map<number, Stream>();
  private stopped = false;
  private readonly onEvent = (e: Event) => {
    let w: Wire;
    try {
      w = JSON.parse(String((e as CustomEvent).detail)) as Wire;
    } catch {
      this.errors++;
      return;
    }
    this.onWire(w);
  };

  rejected = 0;
  private window: { at: number; s: number }[] = [];

  constructor(
    private ask: (payload: Record<string, unknown>) => Promise<unknown>,
    private sink: AheadSink,
    private isAd: () => boolean,
    private video?: HTMLVideoElement,
  ) {}

  private plausible(t: number, d: number): boolean {
    const v = this.video;
    if (!v) return true;
    const ct = v.currentTime;
    if (t < ct - ACCEPT_BEHIND_S || t > ct + ACCEPT_AHEAD_S) return false;
    const now = Date.now();
    this.window = this.window.filter((x) => now - x.at < 60_000);
    if (this.window.reduce((a, x) => a + x.s, 0) + d > MAX_MEDIA_S_PER_MIN) return false;
    this.window.push({ at: now, s: d });
    return true;
  }

  static available(): boolean {
    return typeof AudioDecoder === 'function' && typeof EncodedAudioChunk === 'function';
  }

  async start(): Promise<boolean> {
    if (!AheadTap.available()) return false;
    document.addEventListener(this.channel, this.onEvent);
    const r = (await this.ask({ tap: { on: true, channel: this.channel } })) as { ok?: unknown } | null;
    if (r?.ok === true && !this.stopped) return true;
    this.stop();
    return false;
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    document.removeEventListener(this.channel, this.onEvent);
    void this.ask({ tap: { on: false } });
    for (const s of this.streams.values()) {
      s.chunker?.cut();
      this.close(s);
    }
    this.streams.clear();
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  private onWire(w: Wire): void {
    if (this.stopped || !w || typeof w.sb !== 'number' || !Array.isArray(w.frames)) return;
    if (w.ad || this.isAd()) {
      const s = this.streams.get(w.sb);
      if (s) s.expect = null; // 广告：不处理；之后的正片按跳跃重新开始
      return;
    }
    const cfg = this.config(w.cfg);
    if (!cfg) return;
    const key = JSON.stringify(w.cfg);
    let s = this.streams.get(w.sb);
    if (!s || s.key !== key) {
      if (s) this.close(s);
      s = { key, cfg, decoder: null, expect: null, chunker: null, epoch: -1, lastEnd: -1 };
      this.streams.set(w.sb, s);
    }
    for (const [t, d, data] of w.frames) {
      if (!Number.isFinite(t) || !Number.isFinite(d) || t < 0 || d <= 0 || d > 1 || typeof data !== 'string') continue;
      if (!this.plausible(t, d)) {
        this.rejected++;
        s.expect = null;
        continue;
      }
      if (!s.decoder || s.expect == null || Math.abs(t - s.expect) > JUMP_S) this.restart(s);
      try {
        s.decoder!.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round(t * 1e6), duration: Math.round(d * 1e6), data: fromB64(data) }));
        this.frames++;
      } catch {
        this.errors++;
        s.expect = null;
        continue;
      }
      s.expect = t + d;
    }
  }

  private config(c: Wire['cfg']): CodecConfig | null {
    if (!c || (c.codec !== 'opus' && c.codec !== 'mp4a.40.2')) return null;
    if (!(c.sampleRate >= 8000 && c.sampleRate <= 96000) || !(c.numberOfChannels >= 1 && c.numberOfChannels <= 8)) return null;
    return { codec: c.codec, sampleRate: c.sampleRate, numberOfChannels: c.numberOfChannels, ...(c.description ? { description: fromB64(c.description) } : {}) };
  }

  private restart(s: Stream): void {
    this.close(s);
    s.chunker?.cut();
    const priming = primingSeconds(s.cfg) * 1e6;
    const dec = new AudioDecoder({
      output: (a) => {
        try {
          if (this.stopped || s.decoder !== dec) return;
          const tsUs = a.timestamp - priming;
          if (tsUs < 0) return;
          this.decoded++;
          const mono = mixDown(readChannels(a));
          if (!s.chunker || s.chunker.inRate !== a.sampleRate) {
            s.chunker?.cut();
            s.chunker = new Chunker(a.sampleRate, (start, pcm) => this.emit(s, start, pcm));
          }
          s.chunker.push(tsUs, mono);
          this.ranges.add(tsUs / 1000, tsUs / 1000 + (a.numberOfFrames / a.sampleRate) * 1000);
        } finally {
          a.close();
        }
      },
      error: () => {
        this.errors++;
        if (s.decoder === dec) s.decoder = null;
      },
    });
    const { codec, sampleRate, numberOfChannels, description } = s.cfg;
    dec.configure({ codec, sampleRate, numberOfChannels, ...(description ? { description } : {}) });
    s.decoder = dec;
  }

  private emit(s: Stream, start: number, pcm: Int16Array): void {
    if (start !== s.lastEnd) s.epoch = this.sink.alloc();
    s.lastEnd = start + pcm.length;
    this.sink.pushAhead('a', s.epoch, start, pcm);
  }

  private close(s: Stream): void {
    const d = s.decoder;
    s.decoder = null;
    if (d && d.state !== 'closed') {
      void d
        .flush()
        .catch(() => undefined)
        .finally(() => {
          try {
            d.close();
          } catch {
            /* 已关闭 */
          }
        });
    }
  }

  /** 开头预读补到这里（ISS-058） */
  nextStart(posMs: number): number | null {
    const r = this.ranges.list.find(([a]) => a > posMs);
    return r ? r[0] : null;
  }

  aheadMs(posMs: number): number {
    const u = this.ranges.until(posMs);
    return u == null ? 0 : Math.max(0, u - posMs);
  }
}

