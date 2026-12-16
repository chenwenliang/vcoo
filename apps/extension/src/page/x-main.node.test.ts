// X 页面环境脚本：播放器用 XMLHttpRequest 下载主播放清单时，也能认出创作者字幕语言（ISS-059，M2.9 真实 X NASA 核实播放清单走 XHR）。
// 在 Node 里搭一个最小的网页环境（window / document / XMLHttpRequest），不访问网站。
// C5 起页面脚本用浏览器原版的事件函数收发（page/channel.ts），document 改用 Node 自带的 EventTarget、事件用 Node 自带的 CustomEvent。
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { REQ_EVENT, RES_EVENT } from '../detect/channel';
import { MASTER_RETRY_MS, MASTER_WAIT_MS } from '../detect/x-parse';

const MASTER = `#EXTM3U
#EXT-X-MEDIA:NAME="English",TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="en",URI="/amplify_video/2107850214744698880/pl/subs/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=256000,RESOLUTION=320x568,SUBTITLES="subs"
/amplify_video/2107850214744698880/pl/avc1/320x568/a.m3u8
`;

class FakeXhr {
  responseType = '';
  responseText = '';
  private url = '';
  private listeners: (() => void)[] = [];
  open(_method: string, url: string): void {
    this.url = url;
  }
  addEventListener(type: string, fn: () => void): void {
    if (type === 'load') this.listeners.push(fn);
  }
  /** 模拟收到响应 */
  respond(text: string): void {
    this.responseText = text;
    for (const fn of this.listeners) fn();
  }
  get target(): string {
    return this.url;
  }
}

// 字幕文件（/subs/ 下）返回一小段 WebVTT，其余返回空（ISS-085：确认取到的是哪一条、带回什么标记）
const VTT = 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nこんにちは\n';

const responses: unknown[] = [];
const fetched: string[] = [];
/** ISS-183：按地址给出的回复（帖子数据、主清单）；fail 里的地址请求失败，hang 里的地址一直不回 */
const bodies = new Map<string, string>();
const fail = new Set<string>();
const hang = new Set<string>();

beforeAll(async () => {
  const g = globalThis as Record<string, unknown>;
  g.window = globalThis;
  g.location = { href: 'https://x.com/NASA/status/2107850292305818006' };
  g.fetch = async (u: unknown) => {
    fetched.push(String(u));
    if (fail.has(String(u))) throw new Error('network');
    if (hang.has(String(u))) return new Promise<Response>(() => undefined);
    if (bodies.has(String(u))) return new Response(bodies.get(String(u)));
    return new Response(String(u).includes('/subs/') ? VTT : '');
  };
  g.XMLHttpRequest = FakeXhr;
  const doc = new EventTarget();
  doc.addEventListener(RES_EVENT, (e) => responses.push(JSON.parse(String((e as CustomEvent).detail))));
  g.document = doc;
  await import('./x-main');
});

/** 内容脚本发来的请求 */
const ask = (req: unknown) => (globalThis as unknown as { document: EventTarget }).document.dispatchEvent(new CustomEvent(REQ_EVENT, { detail: JSON.stringify(req) }));

describe('X 页面环境脚本：XHR 下载的主播放清单', () => {
  it('认出创作者字幕语言（只读旁听，不改请求）', async () => {
    const xhr = new (globalThis as unknown as { XMLHttpRequest: typeof FakeXhr }).XMLHttpRequest();
    xhr.open('GET', 'https://video.twimg.com/amplify_video/2107850214744698880/pl/rX-nKpygHifLr2wW.m3u8?variant_version=1');
    expect(xhr.target).toContain('/pl/rX-nKpygHifLr2wW.m3u8'); // 请求地址原样交给原来的 open
    xhr.respond(MASTER);
    await new Promise((r) => setTimeout(r, 0));
    ask({ id: 'q1' });
    const res = responses.at(-1) as { id: string; data: { subs: Record<string, unknown[]> } };
    expect(res.id).toBe('q1');
    expect(res.data.subs['2107850214744698880']).toEqual([{ lang: 'en', kind: 'manual' }]);
  });

  it('ISS-082 / ISS-085：只有 X 自动生成字幕时标为 auto；没有作者字幕，取字幕用这条自动字幕并带回 auto（ISS-082 时为“不用它”）', async () => {
    const id = '2110969247581233152';
    const xhr = new (globalThis as unknown as { XMLHttpRequest: typeof FakeXhr }).XMLHttpRequest();
    xhr.open('GET', `https://video.twimg.com/amplify_video/${id}/pl/SlYRdddJFB2kUvcA.m3u8`);
    xhr.respond(`#EXTM3U
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="ja (auto-generated)",DEFAULT=NO,FORCED=NO,URI="/amplify_video/${id}/pl/subs/ja.m3u8",LANGUAGE="ja",AUTOSELECT=YES,CHARACTERISTICS="twitter.show-text-when-muted,twitter.auto-generated"
#EXT-X-STREAM-INF:BANDWIDTH=256000,RESOLUTION=640x360,SUBTITLES="subs"
/amplify_video/${id}/pl/avc1/640x360/a.m3u8
`);
    await new Promise((r) => setTimeout(r, 0));
    ask({ id: 'q2' });
    expect((responses.at(-1) as { data: { subs: Record<string, unknown[]> } }).data.subs[id]).toEqual([{ lang: 'ja', kind: 'auto' }]);
    fetched.length = 0;
    ask({ id: 'q3', captions: { mediaId: id, source: 'auto', target: 'zh-Hans' } });
    await new Promise((r) => setTimeout(r, 0));
    expect(fetched).toEqual([`https://video.twimg.com/amplify_video/${id}/pl/subs/ja.m3u8`]);
    expect(responses.at(-1)).toMatchObject({ id: 'q3', data: { ok: true, lang: 'ja', label: 'ja (auto-generated)', kind: 'auto', cues: [{ start_ms: 0, end_ms: 2000, text: 'こんにちは' }] } });
    // 指定的源语言没有字幕（作者的、自动的都没有）：不取
    fetched.length = 0;
    ask({ id: 'q3b', captions: { mediaId: id, source: 'en', target: 'zh-Hans' } });
    await new Promise((r) => setTimeout(r, 0));
    expect(fetched).toEqual([]);
    expect(responses.at(-1)).toEqual({ id: 'q3b', data: { ok: false, reason: 'no_manual_track' } });
  });

  it('ISS-082：同一语言既有自动又有人工、或自动字幕是原声语言时，只下载人工那条', async () => {
    const media = (id: string, lines: string[]) => {
      const xhr = new (globalThis as unknown as { XMLHttpRequest: typeof FakeXhr }).XMLHttpRequest();
      xhr.open('GET', `https://video.twimg.com/amplify_video/${id}/pl/m.m3u8`);
      xhr.respond(['#EXTM3U', ...lines, '#EXT-X-STREAM-INF:BANDWIDTH=1,SUBTITLES="subs"', `/amplify_video/${id}/pl/avc1/a.m3u8`, ''].join('\n'));
    };
    const line = (id: string, lang: string, auto: boolean) =>
      `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="${lang}${auto ? ' (auto-generated)' : ''}",URI="/amplify_video/${id}/pl/subs/${lang}-${auto ? 'auto' : 'creator'}.m3u8",LANGUAGE="${lang}"${auto ? ',CHARACTERISTICS="twitter.auto-generated"' : ''}`;
    media('31', [line('31', 'ja', true), line('31', 'ja', false)]);
    media('32', [line('32', 'ja', true), line('32', 'en', false)]);
    await new Promise((r) => setTimeout(r, 0));
    for (const [q, id, source] of [['q4', '31', 'ja'], ['q5', '31', 'auto'], ['q6', '32', 'auto']]) {
      fetched.length = 0;
      ask({ id: q, captions: { mediaId: id, source, target: 'zh-Hans' } });
      await new Promise((r) => setTimeout(r, 0));
      expect(fetched.filter((u) => u.includes('/subs/'))).toEqual([`https://video.twimg.com/amplify_video/${id}/pl/subs/${id === '31' ? 'ja' : 'en'}-creator.m3u8`]);
    }
  });
});

describe('ISS-183：没旁听到主播放清单时按帖子数据里的地址读一次', () => {
  const g = globalThis as unknown as { location: { href: string }; fetch: typeof fetch };
  /** 页面请求一次帖子数据（经页面脚本的旁听），帖子 post 带视频 media，清单地址 url */
  async function loadPost(post: string, media: string, url: string) {
    const gql = `https://x.com/i/api/graphql/t/TweetDetail?p=${post}`;
    bodies.set(gql, JSON.stringify({ data: { tweetResult: { result: { rest_id: post, legacy: { full_text: 'x', entities: { urls: [] }, extended_entities: { media: [{ id_str: media, type: 'video', media_url_https: `https://pbs.twimg.com/amplify_video_thumb/${media}/img/a.jpg`, video_info: { duration_millis: 1000, variants: [{ content_type: 'application/x-mpegURL', url }] } }] } } } } } }));
    await g.fetch(gql);
    await new Promise((r) => setTimeout(r, 0));
  }
  const autoMaster = (id: string) => `#EXTM3U
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="en (auto-generated)",URI="/amplify_video/${id}/pl/s0/a.m3u8",LANGUAGE="en",CHARACTERISTICS="twitter.show-text-when-muted,twitter.auto-generated"
#EXT-X-STREAM-INF:BANDWIDTH=1,SUBTITLES="subs"
/amplify_video/${id}/pl/avc1/a.m3u8
`;
  const last = () => responses.at(-1) as { id: string; data: { subs: Record<string, unknown[]> } };

  it('当前帖子的视频还没有字幕清单：读一次帖子数据给的主清单，认出 X 自动字幕；之后不再读', async () => {
    const [post, media] = ['2111150000000000501', '2111140000000000501'];
    const url = `https://video.twimg.com/amplify_video/${media}/pl/m.m3u8?tag=29`;
    bodies.set(url, autoMaster(media));
    g.location.href = `https://x.com/Eng/status/${post}`;
    await loadPost(post, media, url);
    fetched.length = 0;
    ask({ id: 'm1', readMasters: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(last().id).toBe('m1');
    expect(last().data.subs[media]).toEqual([{ lang: 'en', kind: 'auto' }]);
    expect(fetched).toEqual([url]);
    fetched.length = 0;
    ask({ id: 'm2', readMasters: true }); // 已认出：立即回复，不再读
    expect(last().id).toBe('m2');
    expect(fetched).toEqual([]);
    vi.useFakeTimers({ now: Date.now() + MASTER_RETRY_MS + 1000 }); // 过了“隔多久再读”也不再读（已认出）
    try {
      ask({ id: 'm2b', readMasters: true });
      expect(last().id).toBe('m2b');
      expect(fetched).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('读失败：照旧不知道（不带这个视频），短时间内再问不重复读', async () => {
    const [post, media] = ['2111150000000000502', '2111140000000000502'];
    const url = `https://video.twimg.com/amplify_video/${media}/pl/m.m3u8`;
    fail.add(url);
    g.location.href = `https://x.com/Eng/status/${post}`;
    await loadPost(post, media, url);
    fetched.length = 0;
    ask({ id: 'm3', readMasters: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(last().id).toBe('m3');
    expect(media in last().data.subs).toBe(false);
    fetched.length = 0;
    ask({ id: 'm4', readMasters: true });
    expect(last().id).toBe('m4');
    expect(fetched).toEqual([]);
    // 过了 MASTER_RETRY_MS 再问（下一次点面板）：再读一次（审查低-3）
    fail.delete(url);
    bodies.set(url, autoMaster(media));
    vi.useFakeTimers({ now: Date.now() + MASTER_RETRY_MS + 1000, toFake: ['Date'] });
    try {
      ask({ id: 'm4b', readMasters: true });
      await new Promise((r) => setTimeout(r, 10));
      expect(fetched).toEqual([url]);
      expect(last().id).toBe('m4b');
      expect(last().data.subs[media]).toEqual([{ lang: 'en', kind: 'auto' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('一条帖子里两个视频：各读一次（审查低-3）', async () => {
    const post = '2111150000000000506';
    const [a, b] = ['2111140000000000506', '2111140000000000507'];
    const url = (id: string) => `https://video.twimg.com/amplify_video/${id}/pl/m.m3u8`;
    bodies.set(url(a), autoMaster(a));
    bodies.set(url(b), autoMaster(b));
    const gql = `https://x.com/i/api/graphql/t/TweetDetail?p=${post}`;
    const m = (id: string) => ({ id_str: id, type: 'video', media_url_https: `https://pbs.twimg.com/amplify_video_thumb/${id}/img/a.jpg`, video_info: { duration_millis: 1000, variants: [{ content_type: 'application/x-mpegURL', url: url(id) }] } });
    bodies.set(gql, JSON.stringify({ data: { tweetResult: { result: { rest_id: post, legacy: { full_text: 'x', entities: { urls: [] }, extended_entities: { media: [m(a), m(b)] } } } } } }));
    g.location.href = `https://x.com/Eng/status/${post}`;
    await g.fetch(gql);
    await new Promise((r) => setTimeout(r, 0));
    fetched.length = 0;
    ask({ id: 'm8', readMasters: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(fetched.sort()).toEqual([url(a), url(b)].sort());
    expect(last().id).toBe('m8');
    expect(last().data.subs[a]).toEqual([{ lang: 'en', kind: 'auto' }]);
    expect(last().data.subs[b]).toEqual([{ lang: 'en', kind: 'auto' }]);
  });

  it(`读不回来：最多等 MASTER_WAIT_MS（${MASTER_WAIT_MS} 毫秒）后照旧回复（不带这个视频）`, async () => {
    const [post, media] = ['2111150000000000503', '2111140000000000503'];
    const url = `https://video.twimg.com/amplify_video/${media}/pl/m.m3u8`;
    hang.add(url);
    g.location.href = `https://x.com/Eng/status/${post}`;
    await loadPost(post, media, url);
    vi.useFakeTimers();
    try {
      const before = responses.length;
      ask({ id: 'm5', readMasters: true });
      await vi.advanceTimersByTimeAsync(MASTER_WAIT_MS - 100);
      expect(responses.length).toBe(before);
      await vi.advanceTimersByTimeAsync(200);
      expect(last().id).toBe('m5');
      expect(media in last().data.subs).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('浮窗找视频的询问（不带 readMasters）：不读、立即回复', async () => {
    const [post, media] = ['2111150000000000505', '2111140000000000505'];
    const url = `https://video.twimg.com/amplify_video/${media}/pl/m.m3u8`;
    bodies.set(url, autoMaster(media));
    g.location.href = `https://x.com/Eng/status/${post}`;
    await loadPost(post, media, url);
    fetched.length = 0;
    ask({ id: 'm7' });
    expect(last().id).toBe('m7');
    expect(fetched).toEqual([]);
  });

  it('不是当前帖子的视频（信息流、回复里的）：不读', async () => {
    const [post, media] = ['2111150000000000504', '2111140000000000504'];
    const url = `https://video.twimg.com/amplify_video/${media}/pl/m.m3u8`;
    bodies.set(url, autoMaster(media));
    g.location.href = 'https://x.com/Eng/status/2111150000000000999';
    await loadPost(post, media, url);
    fetched.length = 0;
    ask({ id: 'm6', readMasters: true });
    expect(last().id).toBe('m6');
    expect(fetched).toEqual([]);
  });
});
