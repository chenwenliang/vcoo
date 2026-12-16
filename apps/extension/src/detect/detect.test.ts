// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { sanitizeX, sanitizeYt, safeThumb, youtubeIdFromUrl, type XSnapshot } from './types';
import { youtubeDetect, youtubeIdFromLocation, youtubePlayable } from './youtube';
import { xDetect, xVideoFor, type Geometry } from './x';
import { extractTweets, subtitleLanguages } from './x-parse';

const loc = (href: string) => new URL(href);

describe('YouTube', () => {
  it('video id from watch, shorts, live; other pages are not video pages', () => {
    expect(youtubeIdFromLocation(loc('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=30'))).toBe('dQw4w9WgXcQ');
    expect(youtubeIdFromLocation(loc('https://www.youtube.com/shorts/abcdefghijk'))).toBe('abcdefghijk');
    expect(youtubeIdFromLocation(loc('https://www.youtube.com/live/abcdefghijk?si=x'))).toBe('abcdefghijk');
    expect(youtubeIdFromLocation(loc('https://www.youtube.com/'))).toBeNull();
    expect(youtubeIdFromLocation(loc('https://www.youtube.com/results?search_query=a'))).toBeNull();
    expect(youtubeIdFromLocation(loc('https://www.youtube.com/watch?v=bad'))).toBeNull();
  });

  const snap = (over: object = {}) =>
    sanitizeYt({ videoId: 'dQw4w9WgXcQ', title: 'T', author: 'A', lengthSeconds: '212', isLive: false, isUpcoming: false, playability: 'OK', tracks: [{ lang: 'en', kind: 'manual' }, { lang: 'en', kind: 'auto' }], ...over });

  it('builds a candidate with captions, duration and current time', () => {
    const v = document.createElement('video');
    Object.defineProperty(v, 'currentTime', { value: 42.5 });
    const d = youtubeDetect(loc('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), snap(), v);
    expect(d.status).toBe('ok');
    if (d.status !== 'ok') return;
    const c = d.candidates[0];
    expect(c).toMatchObject({ platform: 'youtube', videoId: 'dQw4w9WgXcQ', durationMs: 212000, currentMs: 42500, isLive: false, playable: 'ok', captionsKnown: true });
    expect(c.tracks).toEqual([{ lang: 'en', kind: 'manual' }, { lang: 'en', kind: 'auto' }]);
    expect(c.thumb).toBe('https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg');
  });

  it('waits while the player still shows the previous video (in-page navigation)', () => {
    expect(youtubeDetect(loc('https://www.youtube.com/watch?v=aaaaaaaaaaa'), snap(), null).status).toBe('loading');
    expect(youtubeDetect(loc('https://www.youtube.com/watch?v=aaaaaaaaaaa'), null, null).status).toBe('loading');
  });

  it('live, upcoming and restricted', () => {
    const live = youtubeDetect(loc('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), snap({ isLive: true }), null);
    expect(live.status === 'ok' && live.candidates[0].isLive && live.candidates[0].durationMs === null).toBe(true);
    const up = youtubeDetect(loc('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), snap({ playability: 'LIVE_STREAM_OFFLINE' }), null);
    expect(up.status === 'ok' && up.candidates[0].isLive).toBe(true);
    for (const s of ['LOGIN_REQUIRED', 'AGE_CHECK_REQUIRED', 'UNPLAYABLE', 'ERROR', 'CONTENT_CHECK_REQUIRED']) expect(youtubePlayable(s)).toBe('restricted');
    expect(youtubePlayable('OK')).toBe('ok');
    expect(youtubePlayable('')).toBe('unknown');
  });

  it('rejects malformed page data', () => {
    expect(sanitizeYt(null)).toBeNull();
    expect(sanitizeYt({ videoId: '<img>' })).toBeNull();
    const s = sanitizeYt({ videoId: 'dQw4w9WgXcQ', title: 42, tracks: [{ lang: '<x>', kind: 'manual' }, { lang: 'ja', kind: 'weird' }, { lang: 'zh-Hans', kind: 'manual' }] })!;
    expect(s.title).toBe('');
    expect(s.tracks).toEqual([{ lang: 'zh-Hans', kind: 'manual' }]);
  });
});

describe('links and thumbnails', () => {
  it('youtube ids from any link form', () => {
    expect(youtubeIdFromUrl('https://youtu.be/dQw4w9WgXcQ?t=3')).toBe('dQw4w9WgXcQ');
    expect(youtubeIdFromUrl('https://m.youtube.com/watch?v=dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(youtubeIdFromUrl('https://www.youtube.com/shorts/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(youtubeIdFromUrl('https://evil.example/watch?v=dQw4w9WgXcQ')).toBeNull();
    expect(youtubeIdFromUrl('javascript:alert(1)')).toBeNull();
  });
  it('thumbnails only from platform image hosts over https', () => {
    expect(safeThumb('https://pbs.twimg.com/amplify_video_thumb/1/img/a.jpg')).toBeTruthy();
    expect(safeThumb('http://pbs.twimg.com/a.jpg')).toBeNull();
    expect(safeThumb('https://evil.example/a.jpg')).toBeNull();
  });
});

describe('X data parsing', () => {
  const graphql = {
    data: {
      tweetResult: {
        result: {
          __typename: 'TweetWithVisibilityResults',
          tweet: {
            rest_id: '100',
            core: { user_results: { result: { core: { name: 'NASA' } } } },
            legacy: {
              full_text: 'Two clips',
              entities: { urls: [] },
              extended_entities: {
                media: [
                  { id_str: '201', type: 'video', media_url_https: 'https://pbs.twimg.com/amplify_video_thumb/201/img/a.jpg', video_info: { duration_millis: 60000 } },
                  { id_str: '202', type: 'video', media_url_https: 'https://pbs.twimg.com/media/xyz.jpg', video_info: { duration_millis: 90000 }, ext_media_availability: { status: 'Unavailable' } },
                  { id_str: '203', type: 'animated_gif', media_url_https: 'https://pbs.twimg.com/tweet_video_thumb/g.jpg' },
                ],
              },
            },
            quoted_status_result: { result: { rest_id: '300', legacy: { full_text: 'see https://t.co/x', entities: { urls: [{ expanded_url: 'https://youtu.be/dQw4w9WgXcQ' }] } } } },
          },
        },
      },
    },
  };

  it('extracts posts, videos (not gifs), quoted posts and YouTube links', () => {
    const t = extractTweets(graphql);
    expect(t.map((x) => x.postId)).toEqual(['100', '300']);
    expect(t[0].media.map((m) => m.id)).toEqual(['201', '202']);
    expect(t[0].media[1].available).toBe(false);
    expect(t[1].youtube).toEqual(['dQw4w9WgXcQ']);
  });

  it('ISS-183：帖子数据里视频的主播放清单地址（video_info.variants 中的 .m3u8；只收 video.twimg.com 上、编号一致的）', () => {
    const media = (id: string, variants: unknown[]) => ({ id_str: id, type: 'video', media_url_https: `https://pbs.twimg.com/amplify_video_thumb/${id}/img/a.jpg`, video_info: { duration_millis: 1000, variants } });
    const t = extractTweets({
      rest_id: '400',
      legacy: {
        full_text: 'x',
        entities: { urls: [] },
        extended_entities: {
          media: [
            media('401', [{ content_type: 'video/mp4', url: 'https://video.twimg.com/amplify_video/401/vid/avc1/a.mp4' }, { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/amplify_video/401/pl/abc.m3u8?tag=29&v=361' }]),
            media('402', [{ content_type: 'application/x-mpegURL', url: 'https://evil.example/amplify_video/402/pl/abc.m3u8' }]),
            media('403', [{ content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/amplify_video/999/pl/abc.m3u8' }]),
            media('404', [{ content_type: 'application/x-mpegURL', url: 'http://video.twimg.com/ext_tw_video/404/pl/abc.m3u8' }]),
            media('405', [{ content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/ext_tw_video/405/pu/pl/abc.m3u8?tag=12' }]),
          ],
        },
      },
    });
    expect(t[0].media.map((m) => m.master)).toEqual(['https://video.twimg.com/amplify_video/401/pl/abc.m3u8?tag=29&v=361', null, null, null, 'https://video.twimg.com/ext_tw_video/405/pu/pl/abc.m3u8?tag=12']);
  });

  it('subtitle languages from master playlist only', () => {
    expect(subtitleLanguages('#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",LANGUAGE="en",NAME="English"\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8')).toEqual([{ lang: 'en', kind: 'manual' }]);
    expect(subtitleLanguages('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8')).toEqual([]);
    expect(subtitleLanguages('#EXTM3U\n#EXTINF:3,\nseg.mp4')).toBeNull();
  });

  it('ISS-082: X auto-generated subtitle tracks are marked auto, creator tracks stay manual', () => {
    // 2026-10-17 真实 X（thepage_jp）主清单里的字幕行格式
    const auto = '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="ja (auto-generated)",DEFAULT=NO,FORCED=NO,URI="/amplify_video/1/pl/subs/ja.m3u8",LANGUAGE="ja",AUTOSELECT=YES,CHARACTERISTICS="twitter.show-text-when-muted,twitter.auto-generated"';
    const creator = '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",URI="/amplify_video/1/pl/subs/en.m3u8",LANGUAGE="en"';
    const master = (...lines: string[]) => ['#EXTM3U', ...lines, '#EXT-X-STREAM-INF:BANDWIDTH=1', 'v.m3u8'].join('\n');
    expect(subtitleLanguages(master(auto))).toEqual([{ lang: 'ja', kind: 'auto' }]);
    expect(subtitleLanguages(master(creator, auto))).toEqual([{ lang: 'en', kind: 'manual' }, { lang: 'ja', kind: 'auto' }]);
    // 只有其中一种标记也算自动
    expect(subtitleLanguages(master(auto.replace('ja (auto-generated)', 'ja')))).toEqual([{ lang: 'ja', kind: 'auto' }]);
    expect(subtitleLanguages(master(auto.replace('twitter.show-text-when-muted,twitter.auto-generated', 'twitter.show-text-when-muted')))).toEqual([{ lang: 'ja', kind: 'auto' }]);
    // 没有名称、没有特征：按人工处理（与以前一致）
    expect(subtitleLanguages(master('#EXT-X-MEDIA:TYPE=SUBTITLES,LANGUAGE="fr",URI="f.m3u8"'))).toEqual([{ lang: 'fr', kind: 'manual' }]);
  });

  it('sanitizes page data', () => {
    const s = sanitizeX({ tweets: [{ postId: 'abc' }, { postId: '1', media: [{ id: 'x' }, { id: '5', thumb: 'https://evil/a.jpg' }], youtube: ['bad', 'dQw4w9WgXcQ'] }], subs: { '5': [{ lang: 'en', kind: 'manual' }, { lang: '<b>', kind: 'manual' }, { lang: 'ja', kind: 'other' }, { lang: 'en', kind: 'manual' }], nope: [{ lang: 'en', kind: 'manual' }] } });
    expect(s.tweets).toHaveLength(1);
    expect(s.tweets[0].media).toEqual([{ id: '5', durationMs: null, thumb: null, available: true }]);
    expect(s.tweets[0].youtube).toEqual(['dQw4w9WgXcQ']);
    expect(s.subs).toEqual({ '5': [{ lang: 'en', kind: 'manual' }] });
    // 旧格式（只有语言）不认：当作字幕清单还没加载
    expect(sanitizeX({ subs: { '5': ['en'] } }).subs).toEqual({});
  });
});

describe('X detection', () => {
  const snap: XSnapshot = sanitizeX({
    tweets: [
      { postId: '100', author: 'NASA', text: 'Two clips', media: [{ id: '201', thumb: 'https://pbs.twimg.com/amplify_video_thumb/201/img/a.jpg', durationMs: 60000 }, { id: '202', thumb: 'https://pbs.twimg.com/media/xyz.jpg', durationMs: 90000 }], youtube: [] },
      { postId: '400', author: 'B', text: 'link only', media: [], youtube: ['dQw4w9WgXcQ'] },
    ],
    subs: { '201': [{ lang: 'en', kind: 'manual' }], '203': [{ lang: 'ja', kind: 'auto' }] },
  });
  const all: Geometry = { rect: () => ({ top: 100, bottom: 300, left: 0, right: 400 }), viewport: { width: 800, height: 800 } };

  function page(html: string) {
    document.body.innerHTML = html;
    for (const v of document.querySelectorAll('video')) Object.defineProperty(v, 'paused', { value: v.hasAttribute('data-playing') ? false : true });
  }
  const article = (id: string, inner: string) => `<article><a href="/u/status/${id}"><time>t</time></a><div data-testid="tweetText">${id} text</div>${inner}</article>`;

  it('multi-video post: both videos are candidates, the playing one is selected', () => {
    page(article('100', '<video poster="https://pbs.twimg.com/amplify_video_thumb/201/img/a.jpg?name=small"></video><video data-playing poster="https://pbs.twimg.com/media/xyz.jpg"></video>'));
    // 只在帖子页认候选视频（PLAN-006-v2-ISS-088-089-v2；原用 /home，信息流已改为只列帖子）
    const d = xDetect(document, { pathname: '/u/status/100' }, snap, all, null);
    expect(d.status).toBe('ok');
    if (d.status !== 'ok') return;
    expect(d.candidates.map((c) => c.videoId)).toEqual(['201', '202']);
    expect(d.selected).toBe(1);
    expect(d.candidates[0]).toMatchObject({ postId: '100', author: 'NASA', durationMs: 60000, captionsKnown: true, tracks: [{ lang: 'en', kind: 'manual' }] });
    expect(d.candidates[1]).toMatchObject({ captionsKnown: false, tracks: [] });
  });

  it('ISS-082: video with only X auto-generated subtitles has no manual track', () => {
    page(article('100', '<video data-playing poster="https://pbs.twimg.com/amplify_video_thumb/203/img/c.jpg"></video>'));
    const d = xDetect(document, { pathname: '/u/status/100' }, snap, all, null);
    expect(d.status === 'ok' && d.candidates[0]).toMatchObject({ videoId: '203', captionsKnown: true, tracks: [{ lang: 'ja', kind: 'auto' }] });
  });

  it('status page: main post with only a YouTube link', () => {
    page(article('400', '<div data-testid="card.wrapper"><a href="https://t.co/abc">youtube.com</a></div>'));
    expect(xDetect(document, { pathname: '/b/status/400' }, snap, all, null)).toEqual({ status: 'youtube_link', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' });
  });

  it('status page (logged out): YouTube link taken from the page link itself', () => {
    page(article('401', '<a href="https://www.youtube.com/watch?v=kad45HAoGGA">youtube.com/watch?v=kad45H…</a><a href="https://abema.tv/x">abema</a>'));
    expect(xDetect(document, { pathname: '/b/status/401' }, sanitizeX({}), all, null)).toEqual({ status: 'youtube_link', url: 'https://www.youtube.com/watch?v=kad45HAoGGA' });
  });

  it('status page not rendered yet → loading; post without video → none', () => {
    page('');
    expect(xDetect(document, { pathname: '/b/status/999' }, snap, all, null).status).toBe('loading');
    page(article('999', '<p>just text</p>'));
    expect(xDetect(document, { pathname: '/b/status/999' }, snap, all, null).status).toBe('none');
  });

  it('status page: unknown video id falls back to the playing segment id, otherwise waits', () => {
    page(article('500', '<video data-playing poster="https://pbs.twimg.com/media/unknown.jpg"></video>'));
    expect(xDetect(document, { pathname: '/u/status/500' }, snap, all, null).status).toBe('loading');
    const d = xDetect(document, { pathname: '/u/status/500' }, snap, all, '777');
    expect(d.status === 'ok' && d.candidates[0].videoId === '777' && d.candidates[0].postId === '500').toBe(true);
  });

  it('logged-out title: text inside double quotes of the page title, author from profile link', () => {
    page('<article><a href="/tenken_official">TVアニメ「転生」公式</a><a href="/tenken_official/status/402">t</a><video poster="https://pbs.twimg.com/amplify_video_thumb/403/img/a.jpg"></video></article>');
    document.title = 'X 上的 TVアニメ「転生したら剣でした」公式：“🐱YouTubeにて第1話” / X';
    const d = xDetect(document, { pathname: '/tenken_official/status/402' }, sanitizeX({}), all, null);
    expect(d.status === 'ok' && d.candidates[0]).toMatchObject({ title: '🐱YouTubeにて第1話', author: '@tenken_official', videoId: '403', postId: '402' });
    // 正文过长被截断（无结束引号）
    document.title = 'X 上的 公式：“🐱YouTubeにて第1話 期間限定 #転生したら剣… / X';
    const d2 = xDetect(document, { pathname: '/tenken_official/status/402' }, sanitizeX({}), all, null);
    expect(d2.status === 'ok' && d2.candidates[0].title).toBe('🐱YouTubeにて第1話 期間限定 #転生したら剣');
  });

  it('gifs are not videos; no visible video → none', () => {
    page(article('600', '<video poster="https://pbs.twimg.com/tweet_video_thumb/g.jpg"></video>'));
    expect(xDetect(document, { pathname: '/home' }, snap, { ...all, rect: () => null }, null).status).toBe('none');
    expect(xDetect(document, { pathname: '/home' }, snap, all, null).status).toBe('none');
  });

  // ---- PLAN-006-v2-ISS-088-089-v2：X 只在帖子页翻译 ----
  it('feed (not a post page): lists on-screen posts with videos top to bottom (max 3), no candidates', () => {
    page(article('100', '<video data-playing poster="https://pbs.twimg.com/amplify_video_thumb/201/img/a.jpg"></video>') + article('701', '<p>text only</p>') + article('702', '<video poster="https://pbs.twimg.com/amplify_video_thumb/7021/img/b.jpg"></video>') + article('703', '<video poster="https://pbs.twimg.com/amplify_video_thumb/7031/img/c.jpg"></video>') + article('704', '<video poster="https://pbs.twimg.com/amplify_video_thumb/7041/img/d.jpg"></video>'));
    const vids = [...document.querySelectorAll('video')];
    // 屏幕上：第 2 个视频排在最上面（按位置排，不按页面先后）；全部看得见
    const tops = [200, 50, 300, 400];
    const geo: Geometry = { rect: (el) => ({ top: tops[vids.indexOf(el as HTMLVideoElement)], bottom: tops[vids.indexOf(el as HTMLVideoElement)] + 80, left: 0, right: 400 }), viewport: { width: 800, height: 800 } };
    const d = xDetect(document, { pathname: '/home' }, snap, geo, null);
    expect(d).toEqual({ status: 'x_feed', posts: [
      { postId: '702', author: '', text: '702 text' },
      { postId: '100', author: 'NASA', text: 'Two clips' },
      { postId: '703', author: '', text: '703 text' },
    ] });
  });

  it('feed: off-screen videos are not listed; one post with two videos is listed once; other non-post pages behave the same', () => {
    page(article('100', '<video poster="https://pbs.twimg.com/amplify_video_thumb/201/img/a.jpg"></video><video poster="https://pbs.twimg.com/media/xyz.jpg"></video>') + article('702', '<video poster="https://pbs.twimg.com/amplify_video_thumb/7021/img/b.jpg"></video>'));
    const vids = [...document.querySelectorAll('video')];
    const geo: Geometry = { rect: (el) => (el === vids[2] ? null : { top: 100, bottom: 200, left: 0, right: 400 }), viewport: { width: 800, height: 800 } };
    for (const pathname of ['/home', '/NASA', '/search', '/i/lists/1']) expect(xDetect(document, { pathname }, snap, geo, null)).toEqual({ status: 'x_feed', posts: [{ postId: '100', author: 'NASA', text: 'Two clips' }] });
  });

  it('feed: no on-screen video post → none', () => {
    page(article('701', '<p>text only</p>'));
    expect(xDetect(document, { pathname: '/home' }, snap, all, null)).toEqual({ status: 'none' });
  });

  it('ISS-089: on a post page, a playing video in the parent post above does not win over the post’s own (paused) video', () => {
    // 照 NASA 2105662944889675873：上方父帖（引用的直播）在自动播放，主帖自己的视频暂停
    page(article('100', '<video data-playing poster="https://pbs.twimg.com/amplify_video_thumb/201/img/a.jpg"></video>') + article('800', '<video poster="https://pbs.twimg.com/amplify_video_thumb/8001/img/m.jpg"></video>') + article('801', '<video data-playing poster="https://pbs.twimg.com/amplify_video_thumb/8011/img/r.jpg"></video>'));
    const d = xDetect(document, { pathname: '/u/status/800' }, snap, all, null);
    expect(d.status === 'ok' && d.candidates.map((c) => c.videoId)).toEqual(['8001']);
    expect(d.status === 'ok' && d.candidates[d.selected].postId).toBe('800');
  });

  it('Q1: post page whose post has no video → none, even if a reply video is playing', () => {
    page(article('900', '<p>just text</p>') + article('901', '<video data-playing poster="https://pbs.twimg.com/amplify_video_thumb/9011/img/r.jpg"></video>'));
    expect(xDetect(document, { pathname: '/u/status/900' }, snap, all, null)).toEqual({ status: 'none' });
  });

  it('post page: a video quoted inside the post counts as the post’s video', () => {
    page(article('910', '<div data-testid="quote"><video poster="https://pbs.twimg.com/amplify_video_thumb/201/img/a.jpg"></video></div>'));
    const d = xDetect(document, { pathname: '/u/status/910' }, snap, all, null);
    expect(d.status === 'ok' && d.candidates[0].videoId).toBe('201');
  });

  // PLAN-006-v2-ISS-088-089-r1 T-c：帖子页的照片 / 视频弹层（地址仍含 /status/<编号>/photo|video/1）按帖子页处理、只认这条帖子的视频。
  // 弹层的真实页面结构没有真实记录（假设）：按两种可能写——弹层里的视频在帖子元素里 / 不在任何帖子元素里（背后页面仍有这条帖子）
  it('r1 T-c: media viewer path /status/<id>/video/1 — video inside the post article → the post’s own video', () => {
    page(article('100', '<video data-playing poster="https://pbs.twimg.com/amplify_video_thumb/201/img/a.jpg"></video>') + article('801', '<video data-playing poster="https://pbs.twimg.com/amplify_video_thumb/8011/img/r.jpg"></video>'));
    for (const p of ['/u/status/100/video/1', '/u/status/100/photo/1']) {
      const d = xDetect(document, { pathname: p }, snap, all, null);
      expect(d.status === 'ok' && d.candidates[d.selected].videoId).toBe('201');
      expect(d.status === 'ok' && d.candidates[d.selected].postId).toBe('100');
    }
  });

  it('r1 T-c: media viewer path, only a reply video is playing → still the post’s own (paused) video (ISS-089 rule; review r1 中 1)', () => {
    page(article('100', '<video poster="https://pbs.twimg.com/amplify_video_thumb/201/img/a.jpg"></video>') + article('801', '<video data-playing poster="https://pbs.twimg.com/amplify_video_thumb/8011/img/r.jpg"></video>'));
    const d = xDetect(document, { pathname: '/u/status/100/video/1' }, snap, all, '8011');
    expect(d.status === 'ok' && d.candidates.map((c) => c.videoId)).toEqual(['201']);
  });

  it('r1 T-c: media viewer outside any article (assumed structure) — a playing video in the viewer does not pull in another post’s video', () => {
    // 背后页面：这条帖子（100，暂停）+ 一条回复（801）；弹层（不在帖子元素里）在播放回复的视频
    page(article('100', '<video poster="https://pbs.twimg.com/amplify_video_thumb/201/img/a.jpg"></video>') + article('801', '<video poster="https://pbs.twimg.com/amplify_video_thumb/8011/img/r.jpg"></video>') + '<div role="dialog"><video data-playing poster="https://pbs.twimg.com/amplify_video_thumb/8011/img/r.jpg"></video></div>');
    const d = xDetect(document, { pathname: '/u/status/100/video/1' }, snap, all, '8011');
    expect(d.status === 'ok' && d.candidates.map((c) => c.videoId)).toEqual(['201']);
    // 弹层打开的是回复（地址是回复的编号）：认回复自己的视频
    const r = xDetect(document, { pathname: '/u/status/801/video/1' }, snap, all, '8011');
    expect(r.status === 'ok' && r.candidates[r.selected].videoId).toBe('8011');
  });

  it('ISS-088 Q3: with more than one video playing, the last segment id is not used for a video whose poster has no id', () => {
    page(article('500', '<video data-playing poster="https://pbs.twimg.com/media/unknown.jpg"></video>') + article('501', '<video data-playing poster="https://pbs.twimg.com/media/unknown2.jpg"></video>'));
    expect(xDetect(document, { pathname: '/u/status/500' }, snap, all, '777').status).toBe('loading');
    expect(xVideoFor(document, snap, ['777'], '777', all, null)).toBeNull();
    // 只有一个在播放时照旧
    page(article('500', '<video data-playing poster="https://pbs.twimg.com/media/unknown.jpg"></video>') + article('501', '<video poster="https://pbs.twimg.com/media/unknown2.jpg"></video>'));
    const d = xDetect(document, { pathname: '/u/status/500' }, snap, all, '777');
    expect(d.status === 'ok' && d.candidates[0].videoId).toBe('777');
  });

  it('F08.1：暂停中、封面不含编号的视频沿用浮窗之前认出的编号；同一元素播放别的视频时以新编号为准', () => {
    page(article('500', '<video poster="https://pbs.twimg.com/media/unknown.jpg"></video>'));
    const v = document.querySelector('video')!;
    expect(xDetect(document, { pathname: '/u/status/500' }, snap, all, '777').status).toBe('loading'); // 暂停：取不到编号
    const known = new Map([[v, '777']]);
    const d = xDetect(document, { pathname: '/u/status/500' }, snap, all, '888', known);
    expect(d.status === 'ok' && d.candidates[0].videoId).toBe('777');
    expect(xVideoFor(document, snap, ['777'], '888', all, null, known)?.video).toBe(v);
    // 同一元素开始播放别的视频（分段编号变了）：不再沿用
    page(article('500', '<video data-playing poster="https://pbs.twimg.com/media/unknown.jpg"></video>'));
    const playing = document.querySelector('video')!;
    expect(xVideoFor(document, snap, ['777'], '888', all, null, new Map([[playing, '777']]))).toBeNull();
  });
});
