/** 说明书：docs/reference/modules.md 3.8（改这里时同步更新）。用户 2026-10-21 选口径 A。 */

/** 页面被浏览器节流、电脑休眠回来时不多算 */
export const WATCH_STEP_CAP_MS = 2500;
export const WATCH_HANDOFF_MS = 5000;

export interface WatchState {
  versionId: string | null;
  playing: boolean;
  shown: boolean;
  visible: boolean;
  preparing: boolean;
  ready: boolean;
}

export function subtitlesReady(hasAnyTranslation: boolean, kind: 'none' | 'translated' | 'pending' | 'failed' | 'stopped' | 'gap'): boolean {
  return hasAnyTranslation && kind !== 'pending' && kind !== 'stopped' && kind !== 'gap';
}

export class WatchClock {
  private last: { at: number; versionId: string } | null = null;
  private pending = new Map<string, number>();

  /** 每秒取一次样，前后误差互相抵消 */
  step(now: number, s: WatchState): void {
    if (this.last && now > this.last.at) {
      const add = Math.min(now - this.last.at, WATCH_STEP_CAP_MS);
      this.pending.set(this.last.versionId, (this.pending.get(this.last.versionId) ?? 0) + add);
    }
    const counting = !!s.versionId && s.playing && s.shown && s.visible && !s.preparing && s.ready;
    this.last = counting ? { at: now, versionId: s.versionId! } : null;
  }

  take(): { versionId: string; ms: number }[] {
    const out = [...this.pending].map(([versionId, ms]) => ({ versionId, ms: Math.round(ms) })).filter((x) => x.ms > 0);
    this.pending.clear();
    return out;
  }
}
