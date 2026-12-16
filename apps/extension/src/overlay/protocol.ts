/** 说明书：docs/reference/modules.md 3.7（改这里时同步更新）。字幕数据与登录凭据只在插件后台，网页拿不到。 */
import type { CueEvent, JobStatus } from '@vco/contracts';
import type { UiLang } from '@vco/i18n';
import type { Platform } from '../detect/types';
import type { HeightMode, OverlayStyle, SavedHeights, SourceCue } from './model';

export const PORT_NAME = 'vco-overlay';
/** 让 Chrome 不休眠插件后台（后台持着推送连接） */
export const KEEPALIVE_MS = 20_000;

export interface JobEntry {
  key: string;
  jobId?: string;
  versionId?: string;
}

export interface SavedSession {
  versionId: string;
  partial: boolean;
  shared?: boolean;
  missing?: [number, number | null][];
}

export interface SessionJob {
  id: string;
  status: JobStatus;
  version_id: string;
  target_language: string | null;
}

export type AutoNote = 'started' | 'waiting' | 'clickPlay' | 'noAudio' | 'changed' | 'done' | 'busy' | 'failed';

export type ToWorker =
  | { type: 'hello'; platform: Platform }
  | { type: 'open'; key: string }
  | { type: 'ping' }
  | { type: 'playback'; jobId: string; positionMs: number; rate: number; epoch: number }
  | { type: 'hide'; key: string }
  | { type: 'style'; platform: Platform; style: OverlayStyle; bilingual: boolean }
  | { type: 'position'; platform: Platform; pos: { rx: number; ry: number } | null }
  /** PLAN-039：拉过的高度（px 为空表示清掉这种模式的；size 是拉的时候的译文字号） */
  | { type: 'height'; platform: Platform; mode: HeightMode; px: number | null; size?: number }
  | { type: 'replay'; versionId: string; ms: number | null; pageKey: string | null }
  | { type: 'replayResult'; key: string; kind: 'ok' | 'seekfail' | 'mismatch'; ms: number | null; job?: boolean }
  | { type: 'watch'; key: string; positionMs: number }
  | { type: 'autoPlay'; key: string }
  | { type: 'autoSlow'; key: string }
  | { type: 'watchTime'; items: { versionId: string; ms: number }[] }
  | { type: 'watchFlush' };

export type ToContent =
  | { type: 'jobs'; entries: JobEntry[]; open?: string }
  | {
      type: 'session';
      key: string;
      job: SessionJob;
      cues: CueEvent[];
      source: SourceCue[];
      style: OverlayStyle;
      bilingual: boolean;
      position: { rx: number; ry: number } | null;
      /** 这个网站拉过的高度（PLAN-039；旧版本插件后台不带） */
      height?: SavedHeights;
      hidden: boolean;
      uiLang: UiLang;
      simulated: boolean;
      saved?: SavedSession;
      buffering?: boolean;
      failed?: [number, number][];
    }
  | { type: 'cue'; key: string; cue: CueEvent }
  | { type: 'failed'; key: string; ranges: [number, number][] }
  | { type: 'status'; key: string; status: JobStatus }
  | { type: 'prepared'; key: string; from: number | null; until: number | null }
  | { type: 'visible'; key: string; on: boolean }
  | { type: 'auth' }
  | { type: 'uiLang'; lang: UiLang }
  | { type: 'seek'; key: string; ms: number | null; waitForKey: boolean; job?: boolean }
  | { type: 'replayDone' }
  | { type: 'autoArm'; key: string }
  | { type: 'autoNote'; key: string; note: AutoNote | null };
