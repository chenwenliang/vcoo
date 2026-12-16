/** 说明书：docs/reference/modules.md 3.6（改这里时同步更新）。时间点挑 [起点 − 4 秒, 终点 + 1 秒]，比后端检查的 −5 / +2 秒留余量。 */
import { wav } from './ogg';
import type { Anchor, FromSeg, SegmentBody, ToSeg } from './protocol';
import { SAMPLE_RATE, type AudioRules } from './rules';
import { Segmenter, type Clock, type SegOut, type VadLike } from './segmenter';

export interface SessionDeps {
  makeVad: () => VadLike;
  encodeOpus: (pcm: Int16Array, bitrate: number) => Promise<Uint8Array>;
  sha256: (b: Uint8Array) => Promise<string>;
  toBase64: (b: Uint8Array) => string;
  fromBase64: (s: string) => Int16Array;
  tail: (body: SegmentBody) => void;
  clock: Clock;
}

const NEAR_BEFORE = 4 * SAMPLE_RATE;
const NEAR_AFTER = SAMPLE_RATE;
/** 与后端 app/audio.py MAX_ANCHORS 一致 */
const MAX_ANCHORS = 60;

/** 只留最后 60 个会让段的前半没有时间点（独立审查 L1） */
export function spread<T>(list: T[], n: number): T[] {
  if (list.length <= n) return list;
  return Array.from({ length: n }, (_, i) => list[Math.round((i * (list.length - 1)) / (n - 1))]);
}

export class SegSession {
  private seg: Segmenter | null = null;
  private rules: AudioRules | null = null;
  private seq = 0;
  private anchors = new Map<number, Anchor[]>();
  private out: Promise<void> = Promise.resolve();
  private connected = true;

  constructor(
    private post: (m: FromSeg) => void,
    private deps: SessionDeps,
  ) {}

  onMessage(m: ToSeg): Promise<void> {
    if (m.type === 'rules') {
      this.rules = m.rules;
      this.seq = Math.max(this.seq, m.seq);
      if (this.seg) this.seg.setRules(m.rules);
      else this.seg = new Segmenter(m.rules, this.deps.makeVad, (s) => this.emit(s), this.deps.clock);
      return Promise.resolve();
    }
    if (!this.seg || !this.rules) return Promise.resolve();
    if (m.type === 'pcm') {
      const list = this.anchors.get(m.epoch) ?? [];
      list.push(...m.anchors);
      if (list.length > 2000) list.splice(0, list.length - 2000);
      this.anchors.set(m.epoch, list);
      for (const k of this.anchors.keys()) if (k < m.epoch - 4) this.anchors.delete(k);
      return this.seg.push(m.epoch, m.source, m.start, this.deps.fromBase64(m.pcm));
    }
    if (m.type === 'pos') return this.seg.position(m.ms, m.waiting);
    if (m.type === 'format') {
      this.rules = { ...this.rules, format: m.format };
      return Promise.resolve();
    }
    return this.seg
      .end()
      .then(() => this.out)
      .then(() => {
        if (this.connected) this.post({ type: 'ended' });
      });
  }

  disconnected(): Promise<void> {
    this.connected = false;
    return (this.seg?.end() ?? Promise.resolve()).then(() => this.out);
  }

  private emit(s: SegOut): void {
    const rules = this.rules!;
    const seq = this.seq++;
    const near = spread((this.anchors.get(s.epoch) ?? []).filter((a) => a.f >= s.start - NEAR_BEFORE && a.f <= s.end + NEAR_AFTER), MAX_ANCHORS);
    const job = async () => {
      let audio: Uint8Array | null = null;
      let format: SegmentBody['format'] = 'silent';
      if (!s.silent && s.pcm) {
        format = rules.format;
        if (format === 'opus') {
          try {
            audio = await this.deps.encodeOpus(s.pcm, rules.bitrate);
          } catch {
            format = 'wav'; // 编码出错（极少见）：后端两种都收
          }
        }
        if (!audio) audio = wav(s.pcm);
      }
      const body: SegmentBody = {
        epoch: s.epoch,
        seq,
        source: s.source,
        start_frame: s.start,
        end_frame: s.end,
        audio_start_frame: s.audioStart,
        format,
        audio: audio ? this.deps.toBase64(audio) : null,
        sha256: audio ? await this.deps.sha256(audio) : null,
        anchors: near,
        idle_ms: s.idleMs,
      };
      if (this.connected) this.post({ type: 'seg', body });
      else this.deps.tail(body);
    };
    this.out = this.out.then(job, job);
  }
}
