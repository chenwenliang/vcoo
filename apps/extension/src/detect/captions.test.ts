import { describe, expect, it } from 'vitest';
import { humanFor, isXMediaUrl, mergeCues, parseJson3, parseSrv3, parseVtt, pickAutoTrack, pickTrack, sanitizeCaptions, segmentUris, subtitleTracks } from './captions';

const T = (lang: string, kind: 'manual' | 'auto' = 'manual') => ({ lang, kind });

describe('pickTrack（选哪一份人工字幕）', () => {
  it('源语言自动：优先原声语言（自动字幕的语言）', () => {
    expect(pickTrack([T('zh-Hans'), T('ko'), T('ko', 'auto')], 'auto', 'zh-Hans')).toBe('ko');
    expect(pickTrack([T('en-GB'), T('en', 'auto')], 'auto', 'zh-Hans')).toBe('en-GB');
  });
  it('判断不了原声：播放器默认 → 第一份非目标语言 → 第一份（Q2：不直接用目标语言字幕）', () => {
    expect(pickTrack([T('zh-Hans'), T('en'), T('ja')], 'auto', 'zh-Hans', 'ja')).toBe('ja');
    expect(pickTrack([T('zh-Hans'), T('en')], 'auto', 'zh-Hans')).toBe('en');
    expect(pickTrack([T('zh-Hans')], 'auto', 'zh-Hans')).toBe('zh-Hans');
  });
  it('指定源语言：只用该语言；没有返回 null', () => {
    expect(pickTrack([T('en'), T('ja')], 'ja', 'zh-Hans')).toBe('ja');
    expect(pickTrack([T('en-US'), T('ja')], 'en', 'zh-Hans')).toBe('en-US');
    expect(pickTrack([T('en')], 'fr', 'zh-Hans')).toBeNull();
  });
  it('自动字幕永远不选', () => {
    expect(pickTrack([T('en', 'auto')], 'auto', 'zh-Hans')).toBeNull();
    expect(pickTrack([T('en', 'auto')], 'en', 'zh-Hans')).toBeNull();
  });
});

describe('humanFor（面板：指定源语言时是否仍走人工字幕）', () => {
  it('按语种匹配', () => {
    expect(humanFor('auto', ['en'])).toBe(true);
    expect(humanFor('auto', [])).toBe(false);
    expect(humanFor('en', ['en-GB'])).toBe(true);
    expect(humanFor('ja', ['en'])).toBe(false);
  });
});

describe('YouTube 字幕解析', () => {
  it('json3：合并片段、去标签与实体、跳过追加与空事件', () => {
    const text = JSON.stringify({
      events: [
        { tStartMs: 0, dDurationMs: 0 },
        { tStartMs: 1000, dDurationMs: 2000, segs: [{ utf8: 'Hello ' }, { utf8: 'world &amp; <b>you</b>' }] },
        { tStartMs: 3000, dDurationMs: 1000, segs: [{ utf8: '\n' }] },
        { tStartMs: 3000, dDurationMs: 1000, aAppend: 1, segs: [{ utf8: 'x' }] },
        { tStartMs: 4000, dDurationMs: 1500, segs: [{ utf8: 'Line\none' }] },
      ],
    });
    expect(parseJson3(text)).toEqual([
      { start_ms: 1000, end_ms: 3000, text: 'Hello world & you' },
      { start_ms: 4000, end_ms: 5500, text: 'Line one' },
    ]);
    expect(parseJson3('<xml')).toBeNull();
    expect(parseJson3('{"a":1}')).toBeNull();
  });
  it('srv3 备用格式', () => {
    const xml = '<?xml version="1.0"?><timedtext format="3"><body><p t="500" d="1200">Hi &#39;there&#39;</p><p t="2000" d="0">skip</p></body></timedtext>';
    expect(parseSrv3(xml)).toEqual([{ start_ms: 500, end_ms: 1700, text: "Hi 'there'" }]);
    expect(parseSrv3('{}')).toBeNull();
  });
});

describe('X 创作者字幕', () => {
  const master = `#EXTM3U
#EXT-X-MEDIA:NAME="English",TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="EN",URI="/ext_tw_video/1/pu/pl/sub/en.m3u8"
#EXT-X-MEDIA:NAME="Bad",TYPE=SUBTITLES,LANGUAGE="ja",URI="https://evil.example.com/x.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1
/ext_tw_video/1/pu/pl/320x180/a.m3u8`;
  it('主清单里的字幕轨道（相对地址解析）；只允许 X 视频服务器', () => {
    const tracks = subtitleTracks(master, 'https://video.twimg.com/ext_tw_video/1/pu/pl/master.m3u8');
    expect(tracks[0]).toEqual({ lang: 'EN', name: 'English', kind: 'manual', uri: 'https://video.twimg.com/ext_tw_video/1/pu/pl/sub/en.m3u8' });
    expect(tracks.filter((t) => isXMediaUrl(t.uri)).map((t) => t.lang)).toEqual(['EN']);
    expect(isXMediaUrl('http://video.twimg.com/a')).toBe(false);
  });
  it('分段地址与 WebVTT 解析、跨分段去重', () => {
    expect(segmentUris('#EXTM3U\n#EXTINF:6,\nseg0.vtt\n#EXTINF:6,\nseg1.vtt\n', 'https://video.twimg.com/a/sub/en.m3u8')).toEqual(['https://video.twimg.com/a/sub/seg0.vtt', 'https://video.twimg.com/a/sub/seg1.vtt']);
    const seg = `WEBVTT
X-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000

1
00:00:01.000 --> 00:00:03.500 align:center
<c>Hello</c> &amp; welcome

00:01:02.250 --> 00:01:04.000
Second line
two`;
    const cues = parseVtt(seg);
    expect(cues).toEqual([
      { start_ms: 1000, end_ms: 3500, text: 'Hello & welcome' },
      { start_ms: 62250, end_ms: 64000, text: 'Second line two' },
    ]);
    expect(mergeCues([...cues, cues[0]])).toHaveLength(2);
    expect(parseVtt('00:00:05.000 --> 00:00:04.000\nbad')).toEqual([]);
  });
});

describe('sanitizeCaptions（页面回传重新校验）', () => {
  it('校验语言、时间与文字；空结果视为失败', () => {
    expect(sanitizeCaptions(null)).toEqual({ ok: false, reason: 'no_response' });
    expect(sanitizeCaptions({ ok: false, reason: 'not_loaded' })).toEqual({ ok: false, reason: 'not_loaded' });
    expect(sanitizeCaptions({ ok: true, lang: 'english', cues: [] })).toEqual({ ok: false, reason: 'bad_language' });
    expect(sanitizeCaptions({ ok: true, lang: 'en', cues: [{ start_ms: 5, end_ms: 1, text: 'x' }] })).toEqual({ ok: false, reason: 'empty' });
    const r = sanitizeCaptions({ ok: true, lang: 'EN', label: 'English', cues: [{ start_ms: 0, end_ms: 1000, text: 'Hi' }, { start_ms: 'a', end_ms: 2, text: 'x' }, { start_ms: 1, end_ms: 2, text: 5 }] });
    expect(r).toEqual({ ok: true, lang: 'en', label: 'English', cues: [{ start_ms: 0, end_ms: 1000, text: 'Hi' }] });
  });
});

describe('pickAutoTrack（X 没有作者字幕时用哪一份 X 平台自动字幕，ISS-085）', () => {
  it('源语言自动：第一份自动字幕；作者字幕不在这里选', () => {
    expect(pickAutoTrack([T('ja', 'auto'), T('en', 'auto')], 'auto')).toBe('ja');
    expect(pickAutoTrack([T('en'), T('ja', 'auto')], 'auto')).toBe('ja');
  });
  it('指定了源语言：完全一致优先，其次同语种；没有这种语言返回 null', () => {
    expect(pickAutoTrack([T('en-US', 'auto'), T('en', 'auto')], 'en')).toBe('en');
    expect(pickAutoTrack([T('en-US', 'auto')], 'en')).toBe('en-US');
    expect(pickAutoTrack([T('ja', 'auto')], 'en')).toBeNull();
  });
  it('没有自动字幕：null', () => {
    expect(pickAutoTrack([T('en')], 'auto')).toBeNull();
    expect(pickAutoTrack([], 'auto')).toBeNull();
  });
});

describe('sanitizeCaptions 带回字幕种类（ISS-085）', () => {
  const cue = [{ start_ms: 0, end_ms: 1000, text: 'hi' }];
  it('只认 auto；其余（没写、manual、乱写）都按作者字幕，不带 kind', () => {
    expect(sanitizeCaptions({ ok: true, lang: 'en', label: 'en (auto-generated)', kind: 'auto', cues: cue })).toEqual({ ok: true, lang: 'en', label: 'en (auto-generated)', kind: 'auto', cues: cue });
    for (const kind of [undefined, 'manual', 'AUTO', 1]) expect(sanitizeCaptions({ ok: true, lang: 'en', label: 'English', kind, cues: cue })).toEqual({ ok: true, lang: 'en', label: 'English', cues: cue });
  });
});
