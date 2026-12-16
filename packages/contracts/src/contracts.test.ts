import { describe, expect, it, vi } from 'vitest';
import { ApiError, createClient, mergeCue, SseParser, type CueEvent, type SseMessage } from './index';

const enc = new TextEncoder();

function parseChunks(chunks: (string | Uint8Array)[]): SseMessage[] {
  const out: SseMessage[] = [];
  const p = new SseParser((m) => out.push(m));
  for (const c of chunks) p.push(typeof c === 'string' ? enc.encode(c) : c);
  p.end();
  return out;
}

describe('SseParser', () => {
  it('parses events across arbitrary chunk boundaries', () => {
    const raw = 'retry: 2000\n: connected\n\nid: 1\nevent: job.state\ndata: {"a":1}\n\nid: 2\nevent: cue.upsert\ndata: {"b":2}\n\n';
    const whole = parseChunks([raw]);
    for (let size = 1; size < 12; size++) {
      const parts: string[] = [];
      for (let i = 0; i < raw.length; i += size) parts.push(raw.slice(i, i + size));
      expect(parseChunks(parts)).toEqual(whole);
    }
    expect(whole.map((m) => [m.id, m.event, m.data])).toEqual([
      ['1', 'job.state', '{"a":1}'],
      ['2', 'cue.upsert', '{"b":2}'],
    ]);
    expect(whole[0].retry).toBe(2000);
  });

  it('joins multi-line data, handles CRLF and ignores comments', () => {
    const msgs = parseChunks(['event: x\r\ndata: line1\r\ndata: line2\r\n: ping\r\n\r\n']);
    expect(msgs).toEqual([{ id: undefined, event: 'x', data: 'line1\nline2', retry: undefined }]);
  });

  it('handles CR split from LF across chunks', () => {
    expect(parseChunks(['data: a\r', '\n\r\n'])).toHaveLength(1);
  });

  it('decodes UTF-8 split in the middle of a character', () => {
    const bytes = enc.encode('data: 缓存可以避免重复请求。\n\n');
    const msgs = parseChunks([bytes.slice(0, 8), bytes.slice(8, 9), bytes.slice(9)]);
    expect(msgs[0].data).toBe('缓存可以避免重复请求。');
  });

  it('keeps last id for messages without id (reconnect cursor)', () => {
    const msgs = parseChunks(['id: 7\ndata: a\n\ndata: b\n\n']);
    expect(msgs.map((m) => m.id)).toEqual(['7', '7']);
  });
});

describe('mergeCue', () => {
  const cue = (o: Partial<CueEvent>): CueEvent => ({ schema_version: 1, job_id: 'j', version_id: 'v', cue_id: 'c', revision: 1, epoch: 0, start_ms: 0, end_ms: 1, source_text: 's', target_text: 't', finalized: false, ...o });
  it('is idempotent, never goes back in revision, finalized is final', () => {
    const m = new Map<string, CueEvent>();
    expect(mergeCue(m, cue({ revision: 2 }))).toBe(true);
    expect(mergeCue(m, cue({ revision: 2 }))).toBe(false);
    expect(mergeCue(m, cue({ revision: 1, target_text: 'old' }))).toBe(false);
    expect(mergeCue(m, cue({ revision: 3, finalized: true }))).toBe(true);
    expect(mergeCue(m, cue({ revision: 4, target_text: 'late' }))).toBe(false);
    expect(m.get('v:c')!.revision).toBe(3);
  });
});

describe('createClient', () => {
  it('maps error body to ApiError code', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ code: 'auth.bad_credentials', retryable: false, details: {} }), { status: 400 }));
    const c = createClient({ baseUrl: '', fetchImpl: f as unknown as typeof fetch });
    await expect(c.post('/auth/login', { email: 'a@example.com', password: 'x', captcha_id: 'c', captcha_answer: '1' })).rejects.toMatchObject({ code: 'auth.bad_credentials', status: 400 }); // F04.9：原示例为已删除的验证码登录
  });
  it('network failure becomes ApiError("network")', async () => {
    const c = createClient({ baseUrl: '', fetchImpl: (async () => { throw new TypeError('fail'); }) as unknown as typeof fetch });
    await expect(c.get('/me')).rejects.toBeInstanceOf(ApiError);
    await expect(c.get('/me')).rejects.toMatchObject({ code: 'network' });
  });
  it('sends CSRF for web writes and Bearer for extension', async () => {
    const calls: RequestInit[] = [];
    const f = (async (_u: string, init: RequestInit) => { calls.push(init); return new Response('{}', { status: 200 }); }) as unknown as typeof fetch;
    await createClient({ baseUrl: '', csrf: () => 'tok', fetchImpl: f }).patch('/me/preferences', {});
    await createClient({ baseUrl: 'https://x', getToken: () => 'acc', fetchImpl: f }).get('/me');
    expect((calls[0].headers as Record<string, string>)['x-vco-csrf']).toBe('tok');
    expect((calls[1].headers as Record<string, string>).authorization).toBe('Bearer acc');
    expect(calls[1].credentials).toBe('omit');
  });
  it('upload sends the file as-is with its own type and CSRF (F18.7)', async () => {
    const calls: RequestInit[] = [];
    const f = (async (_u: string, init: RequestInit) => { calls.push(init); return new Response('{}', { status: 200 }); }) as unknown as typeof fetch;
    const file = new Blob([new Uint8Array([80, 75, 3, 4])], { type: 'application/zip' });
    await createClient({ baseUrl: '', csrf: () => 'tok', fetchImpl: f }).upload('/admin/release/upload', file);
    expect(calls[0].method).toBe('POST');
    expect(calls[0].body).toBe(file);
    expect((calls[0].headers as Record<string, string>)['content-type']).toBe('application/zip');
    expect((calls[0].headers as Record<string, string>)['x-vco-csrf']).toBe('tok');
    await createClient({ baseUrl: '', fetchImpl: f }).post('/auth/refresh', { refresh_token: 'r' }); // B1：路径与请求内容要在接口清单里
    expect(calls[1].body).toBe('{"refresh_token":"r"}');
  });
});
