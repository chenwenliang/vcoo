// C5 T6（P3，Q5）：同一次“开始”用同一个防重复编号。服务器按“编号 + 请求内容”认重发（app/jobs.py create_job），
// 所以没拿到回答再点开始时，原样重发第一次的请求（含当时的播放位置），服务器才会认出是同一次、直接返回刚才建好的任务。
import { ApiError } from '@vco/contracts';
import { describe, expect, it } from 'vitest';
import { dropStart, pickStart, START_KEY_TTL_MS, unanswered, type PendingStarts } from './start-key';

const V = 'youtube:abcdefghijk';
const body = (over: Record<string, unknown> = {}) => ({
  video_id: 'vid_1',
  source_language: 'en',
  target_language: 'zh-Hans',
  domain: { id: 'general', custom_text: null },
  translation_profile_id: 'mp_1',
  source_path: 'human_caption',
  force_regenerate: false,
  continue_version_id: undefined,
  continue_shared_version_id: undefined,
  initial_position_ms: 1000,
  video_meta: { title: 'T', author: 'A', cover_url: null, duration_ms: 60000 },
  ...over,
});
let n = 0;
const fresh = () => `key-${++n}`;

describe('同一次开始用同一个防重复编号（C5 T6）', () => {
  it('第一次：新编号，并记下这次的请求', () => {
    const m: PendingStarts = {};
    const p = pickStart(m, V, body(), 0, fresh);
    expect(p.reused).toBe(false);
    expect(m[V]).toMatchObject({ key: p.key, at: 0 });
  });

  it('① 没拿到回答、再点开始（播放位置已变）：用回原编号，原样重发第一次的请求', () => {
    const m: PendingStarts = {};
    const first = pickStart(m, V, body({ initial_position_ms: 1000 }), 0, fresh);
    const again = pickStart(m, V, body({ initial_position_ms: 7000, video_meta: { title: 'T2', author: 'A', cover_url: null, duration_ms: 60000 } }), 5_000, fresh);
    expect(again).toEqual({ key: first.key, body: first.body, reused: true });
    expect((again.body as { initial_position_ms: number }).initial_position_ms).toBe(1000);
  });

  it('③ 换了语言 / 领域 / 重新生成 / 接着生成：新编号', () => {
    for (const over of [{ target_language: 'ja' }, { source_language: 'ja' }, { domain: { id: 'medical', custom_text: null } }, { force_regenerate: true }, { continue_version_id: 'ver_x' }, { continue_shared_version_id: 'ver_y' }, { source_path: 'platform_auto' }, { translation_profile_id: 'mp_2' }]) {
      const m: PendingStarts = {};
      const first = pickStart(m, V, body(), 0, fresh);
      const next = pickStart(m, V, body(over), 1_000, fresh);
      expect(next.reused).toBe(false);
      expect(next.key).not.toBe(first.key);
      expect(m[V].key).toBe(next.key); // 记下的换成这一次
    }
  });

  it('⑤ 超过 10 分钟：新编号；10 分钟内仍用回', () => {
    const m: PendingStarts = {};
    const first = pickStart(m, V, body(), 0, fresh);
    expect(pickStart(m, V, body(), START_KEY_TTL_MS - 1, fresh).key).toBe(first.key);
    const late = pickStart(m, V, body(), START_KEY_TTL_MS, fresh);
    expect(late.reused).toBe(false);
    expect(late.key).not.toBe(first.key);
  });

  it('拿到明确回答后清掉：下次开始用新编号；清的不是这一个编号时不动', () => {
    const m: PendingStarts = {};
    const first = pickStart(m, V, body(), 0, fresh);
    dropStart(m, V, 'other-key');
    expect(m[V]?.key).toBe(first.key);
    dropStart(m, V, first.key);
    expect(m[V]).toBeUndefined();
    expect(pickStart(m, V, body(), 1, fresh).key).not.toBe(first.key);
  });

  it('不同视频各记各的；过期的顺手清掉', () => {
    const m: PendingStarts = {};
    pickStart(m, 'youtube:old00000000', body({ video_id: 'vid_old' }), 0, fresh);
    const a = pickStart(m, V, body(), START_KEY_TTL_MS + 1, fresh);
    expect(Object.keys(m)).toEqual([V]);
    expect(m[V].key).toBe(a.key);
  });
});

describe('哪些算“没拿到回答”（C5 T6）', () => {
  it('断网、超时、服务器出错：没拿到回答（留着编号）', () => {
    expect(unanswered(new ApiError('network', 0, true))).toBe(true);
    expect(unanswered(new ApiError('service.unavailable', 503, true))).toBe(true);
    expect(unanswered(new ApiError('internal', 500))).toBe(true);
    expect(unanswered(new TypeError('Failed to fetch'))).toBe(true);
  });
  it('服务器明确拒绝：拿到了回答（清掉编号）', () => {
    expect(unanswered(new ApiError('job.active_exists', 409))).toBe(false);
    expect(unanswered(new ApiError('version.not_continuable', 409))).toBe(false);
    expect(unanswered(new ApiError('request.invalid', 422))).toBe(false);
    expect(unanswered(new ApiError('rate_limited', 429, true))).toBe(false);
    expect(unanswered(new ApiError('auth.session_expired', 401))).toBe(false);
  });
});
