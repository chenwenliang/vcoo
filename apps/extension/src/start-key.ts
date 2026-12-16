/** 说明书：docs/reference/modules.md 3.2（改这里时同步更新）。不自动重发，再点开始才原样重发（DEC-011）。 */
import { ApiError } from '@vco/contracts';

export const START_KEY_TTL_MS = 10 * 60_000;

export interface PendingStart {
  fp: string;
  key: string;
  body: object;
  at: number;
}

export type PendingStarts = Record<string, PendingStart>;

// 播放位置、视频信息每次点开始都可能不同，不算“选择”
function fingerprint(body: object): string {
  const { initial_position_ms: _pos, video_meta: _meta, ...rest } = body as Record<string, unknown>;
  return JSON.stringify(Object.keys(rest).sort().map((k) => [k, rest[k] ?? null]));
}

// 服务器按“编号 + 请求内容”认重发：用回原编号时必须原样重发第一次的请求（app/jobs.py create_job）
export function pickStart(m: PendingStarts, video: string, body: object, now: number, newKey: () => string): { key: string; body: object; reused: boolean } {
  for (const [k, p] of Object.entries(m)) if (now - p.at >= START_KEY_TTL_MS) delete m[k];
  const fp = fingerprint(body);
  const prev = m[video];
  if (prev?.fp === fp) return { key: prev.key, body: prev.body, reused: true };
  m[video] = { fp, key: newKey(), body, at: now };
  return { key: m[video].key, body, reused: false };
}

export function dropStart(m: PendingStarts, video: string, key: string): void {
  if (m[video]?.key === key) delete m[video];
}

export function unanswered(e: unknown): boolean {
  return !(e instanceof ApiError) || e.code === 'network' || e.status >= 500;
}
