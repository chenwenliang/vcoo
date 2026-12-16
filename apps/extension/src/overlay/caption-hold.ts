/** 说明书：docs/reference/modules.md 3.5（改这里时同步更新）。ISS-179，PLAN-023-v2、v3，原型 PROTO-001-v26。 */
import { BufferGate, type GateAction } from '../capture/buffering';
import { activeAt, type SourceCue } from './model';

/** 视频长度可能还不知道：取一个足够长的时间 */
const AFTER_LAST_MS = 24 * 3_600_000;

export interface HoldInput {
  now: number;
  t: number;
  playing: boolean;
  durationMs: number;
  on: boolean;
  ad: boolean;
}

export class CaptionHold {
  readonly gate = new BufferGate();
  phase = true;

  private gapsAdded = false;
  private readonly added = new Set<SourceCue>();

  update(source: SourceCue[], translated: { start_ms: number; end_ms: number }[], failed: [number, number][] = []): void {
    if (!this.gapsAdded) {
      this.gapsAdded = true;
      let cursor = -AFTER_LAST_MS; // 字幕偏移为负时判断时间可小于 0
      for (const c of source) {
        if (c.start_ms > cursor) this.gate.addPrepared(cursor, c.start_ms);
        cursor = Math.max(cursor, c.end_ms);
      }
      this.gate.addPrepared(cursor, cursor + AFTER_LAST_MS);
    }
    for (const c of source)
      if (!this.added.has(c) && (done(translated, c) || failedAt(failed, c))) {
        this.added.add(c);
        this.gate.addPrepared(c.start_ms, c.end_ms);
      }
  }

  static nextDone(source: SourceCue[], translated: { start_ms: number; end_ms: number }[], t: number, failed: [number, number][] = []): boolean {
    const next = source.find((c) => c.end_ms > t);
    return !next || done(translated, next) || failedAt(failed, next);
  }

  step(i: HoldInput & { nextDone: boolean }): GateAction {
    const g = this.gate;
    if (!this.phase && !g.autoPaused) return null;
    const base = { now: i.now, t: i.t, playing: i.playing, durationMs: i.durationMs };
    if (!i.on) {
      this.phase = false;
      return g.step({ ...base, enabled: false });
    }
    if (i.ad) return g.step({ ...base, enabled: false });
    if (!g.autoPaused && i.playing && i.nextDone) {
      this.phase = false;
      return null;
    }
    g.fresh = true; // 开始阶段一直按“往后 6 秒”判断，不进入“追上才停”
    const act = g.step({ ...base, enabled: true });
    if (act === 'play') this.phase = false;
    return act;
  }

  userPlayed(now: number): void {
    if (!this.gate.autoPaused) return;
    this.gate.userPlayed(now);
    this.phase = false;
  }

  end(): void {
    this.phase = false;
    this.gate.autoPaused = false;
  }
}

function done(translated: { start_ms: number; end_ms: number }[], c: SourceCue): boolean {
  const hit = activeAt(translated, c.start_ms);
  return !!hit && hit.start_ms === c.start_ms;
}

// 一句可能有几行：句子时间段盖住这一行
function failedAt(failed: [number, number][], c: SourceCue): boolean {
  return failed.some(([a, b]) => a <= c.start_ms && c.end_ms <= b);
}
