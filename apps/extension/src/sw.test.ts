// 插件后台（sw.ts）的单元测试（C5）：在 Node 里搭一个最小的插件环境（存储、消息、标签页）和假服务器，不开浏览器、不访问网站。
// T4 同时读改写不丢、T5 停止并切换也停旧录音、T6 同一次开始用同一个防重复编号。
import { afterEach, describe, expect, it, vi } from 'vitest';

type Listener = (...a: any[]) => unknown;
type Route = (method: string, path: string, body: any, headers: Record<string, string>) => unknown;

const VID = 'abcdefghijk';
const KEY = `youtube:${VID}`;
const TAB = 1;

/** 存储：读要等一轮（与真实浏览器一样是异步的），两个读改写同时进行时能看出谁冲掉了谁 */
function area() {
  const data: Record<string, unknown> = {};
  const tick = () => new Promise((r) => setTimeout(r, 0));
  return {
    data,
    get: async (k: string | string[] | null) => {
      await tick();
      const keys = k === null ? Object.keys(data) : Array.isArray(k) ? k : [k];
      return structuredClone(Object.fromEntries(keys.filter((x) => x in data).map((x) => [x, data[x]])));
    },
    set: async (o: Record<string, unknown>) => {
      await tick();
      Object.assign(data, structuredClone(o));
    },
    remove: async (k: string | string[]) => {
      await tick();
      for (const x of Array.isArray(k) ? k : [k]) delete data[x];
    },
    setAccessLevel: async () => undefined,
  };
}

interface Env {
  local: ReturnType<typeof area>;
  session: ReturnType<typeof area>;
  /** 发给各标签页内容脚本的消息 */
  tabMsgs: { tabId: number; msg: any }[];
  /** 发到服务器的请求 */
  calls: { method: string; path: string; body: any; headers: Record<string, string> }[];
  route: Route;
  tab: (msg: any) => unknown;
  popup: (msg: any) => Promise<any>;
  fromTab: (tabId: number, msg: any) => Promise<any>;
  /** 插件隐藏页面发来的消息（ISS-181 S3） */
  offscreen: (msg: any) => Promise<any>;
  /** 触发插件后台登记的浏览器事件（如 tabs.onRemoved） */
  fire: (name: string, ...a: unknown[]) => void;
  /** 开始前检查（ISS-181 S3）：隐藏页面回答这台电脑的浏览器能不能做语音检测与 Opus 压缩；默认能 */
  segOk: boolean;
  /** 插件后台发给隐藏页面的消息 */
  segMsgs: any[];
}

let env: Env;

function candidate(currentMs = 1000) {
  return { key: KEY, platform: 'youtube', videoId: VID, postId: null, title: 'T', author: 'A', thumb: null, durationMs: 60000, currentMs, isLive: false, playable: 'ok', captionsKnown: true, tracks: [{ lang: 'en', kind: 'manual' }] };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** keep：沿用上一个插件后台的存储（模拟插件后台被停掉后重新叫起来：内存全丢、存储还在） */
async function load(sourcePath: 'human_caption' | 'audio' = 'human_caption', keep?: Env): Promise<Env> {
  vi.resetModules();
  const listeners: Record<string, Listener[]> = {};
  const on = (name: string) => ({ addListener: (fn: Listener) => void (listeners[name] ??= []).push(fn) });
  const local = area();
  const session = area();
  local.data.refresh = 'r1';
  local.data.user = { id: 'u1', email: 'a@example.com' };
  session.data.access = { token: 't1', exp: Date.now() / 1000 + 3600 };
  if (keep) {
    Object.assign(local.data, structuredClone(keep.local.data));
    Object.assign(session.data, structuredClone(keep.session.data));
  }
  let currentMs = 1000;
  const e: Env = {
    local,
    session,
    tabMsgs: [],
    calls: [],
    route: () => undefined,
    tab: (msg) => {
      if (msg.type === 'vco.detect') return { status: 'ok', candidates: [candidate((currentMs += 3000))], selected: 0 };
      if (msg.type === 'vco.captions') return { ok: true, kind: 'manual', lang: 'en', label: 'English', cues: [{ start_ms: 0, end_ms: 1000, text: 'hi' }] };
      if (msg.type === 'vco.capture.prepare' || msg.type === 'vco.capture.begin') return { ok: true };
      return { ok: true };
    },
    popup: (msg) =>
      new Promise((resolve) => {
        for (const fn of listeners['runtime.onMessage'] ?? []) fn(msg, { id: 'ext', url: 'chrome-extension://ext/popup.html' }, resolve);
      }),
    offscreen: (msg) =>
      new Promise((resolve) => {
        for (const fn of listeners['runtime.onMessage'] ?? []) if (!fn(msg, { id: 'ext', url: 'chrome-extension://ext/offscreen.html' }, resolve)) resolve(undefined);
      }),
    fromTab: (tabId, msg) =>
      new Promise((resolve) => {
        for (const fn of listeners['runtime.onMessage'] ?? []) fn(msg, { id: 'ext', tab: { id: tabId } }, resolve);
      }),
    fire: (name, ...a) => {
      for (const fn of listeners[name] ?? []) fn(...a);
    },
    segOk: true,
    segMsgs: [],
  };
  const g = globalThis as Record<string, unknown>;
  g.__VCO_SERVER__ = 'http://srv';
  g.chrome = {
    runtime: {
      id: 'ext',
      getURL: (p: string) => `chrome-extension://ext/${p}`,
      getManifest: () => ({ version: '0.2.0', version_name: '0.2.0 (aaaaaaaa)' }),
      onMessage: on('runtime.onMessage'),
      onMessageExternal: on('runtime.onMessageExternal'),
      onConnect: on('runtime.onConnect'),
      onStartup: on('runtime.onStartup'),
      onInstalled: on('runtime.onInstalled'),
      // 隐藏页面（ISS-181 S3）回答开始前检查
      sendMessage: async (msg: any) => {
        e.segMsgs.push(msg);
        return msg?.type === 'vco.seg.check' ? { ok: e.segOk } : undefined;
      },
    },
    offscreen: { hasDocument: async () => true, createDocument: async () => undefined, Reason: { WORKERS: 'WORKERS' } },
    storage: { local, session },
    tabs: {
      query: async () => [{ id: TAB, url: `https://www.youtube.com/watch?v=${VID}`, windowId: 1 }],
      get: async (id: number) => ({ id, url: `https://www.youtube.com/watch?v=${VID}`, windowId: 1 }),
      sendMessage: async (tabId: number, msg: any) => {
        e.tabMsgs.push({ tabId, msg });
        return e.tab(msg);
      },
      onRemoved: on('tabs.onRemoved'),
      onUpdated: on('tabs.onUpdated'),
      create: async () => ({ id: 99 }),
    },
    action: { setBadgeText: async () => undefined, setBadgeBackgroundColor: async () => undefined },
    management: { getSelf: async () => ({ installType: 'development' }) },
    i18n: { getUILanguage: () => 'zh-CN' },
    scripting: { executeScript: async () => [] },
  };
  g.fetch = async (input: string, init: RequestInit = {}) => {
    const u = new URL(input);
    const path = u.pathname.replace(/^\/api\/v1/, '') + u.search;
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const headers = (init.headers ?? {}) as Record<string, string>;
    e.calls.push({ method, path, body, headers });
    const custom = e.route(method, path, body, headers);
    if (custom instanceof Response) return custom;
    if (custom instanceof Error) throw custom;
    if (path === '/videos/resolve') return json(200, { video: { id: 'vid_1' }, probe: { source_path: sourcePath, unavailable_reason: null } });
    if (path === '/me/preferences') return json(200, { subtitle_buffering: false });
    if (path === '/languages') return json(200, { items: [] });
    if (path === '/domains') return json(200, { items: [], custom: {} });
    if (path === '/model-profiles') return json(200, { items: [{ id: 'mp_1', purpose: 'translation' }, { id: 'mp_2', purpose: 'asr' }] });
    if (/^\/jobs\/job_\w+\/cancel$/.test(path)) return json(200, { id: path.split('/')[2], status: 'cancelled' });
    if (/^\/jobs\/job_\w+\/source-track$/.test(path)) return json(200, { accepted: true, job: { id: path.split('/')[2], status: 'running' } });
    if (path === '/jobs' && method === 'POST') return json(201, { job: { id: 'job_new', status: 'created' }, cache_hit: false });
    if (/^\/jobs\/job_\w+\/capture-end$/.test(path)) return json(200, {});
    if (/^\/jobs\/job_\w+$/.test(path) && method === 'GET') return json(200, { id: path.split('/')[2], status: 'completed' });
    return json(200, {});
  };
  await import('./sw');
  await new Promise((r) => setTimeout(r, 20)); // 启动时的补报等读完
  e.calls.length = 0;
  env = e;
  return e;
}

const startMsg = (over: Record<string, unknown> = {}) => ({ type: 'start', select: KEY, source: 'en', target: 'zh-Hans', domain: 'general', ...over });
const jobPosts = () => env.calls.filter((c) => c.method === 'POST' && c.path === '/jobs');
const idem = (c: { headers: Record<string, string> }) => c.headers['Idempotency-Key'];

afterEach(() => {
  vi.restoreAllMocks();
});

describe('停止并切换也停掉旧任务的录音（C5 T5）', () => {
  it('视频自带字幕的开始流程：停了另一个标签页里在录的旧任务后，旧标签页收到停止、录音记录清掉', async () => {
    await load('human_caption');
    env.session.data.captures = { '9': 'job_old' };
    const r = await env.popup(startMsg({ stopActive: 'job_old' }));
    expect(r.result).toBe('job');
    expect(env.tabMsgs).toContainEqual({ tabId: 9, msg: { type: 'vco.capture.stop', jobId: 'job_old', notify: false } });
    expect(env.session.data.captures).toEqual({});
  });

  it('录音视频的开始流程与改前相同：旧任务的录音停掉，新任务的录音登记在这个标签页', async () => {
    await load('audio');
    env.session.data.captures = { '9': 'job_old' };
    const r = await env.popup(startMsg({ stopActive: 'job_old' }));
    expect(r.result).toBe('job');
    expect(env.tabMsgs).toContainEqual({ tabId: 9, msg: { type: 'vco.capture.stop', jobId: 'job_old', notify: false } });
    expect(env.session.data.captures).toEqual({ [String(TAB)]: 'job_new' });
  });
});

describe('停录音时只删仍是这个任务的录音记录（C5 审查低-3）', () => {
  it('停止任务期间这个标签页已开始录新任务：新任务的录音记录不被删掉', async () => {
    await load();
    env.session.data.captures = { '9': 'job_old' };
    env.tab = (msg) => {
      // 停止消息送到时，这个标签页刚为新任务登记了录音
      if (msg.type === 'vco.capture.stop') env.session.data.captures = { '9': 'job_newer' };
      return { ok: true };
    };
    await env.popup({ type: 'cancel', jobId: 'job_old' });
    expect(env.session.data.captures).toEqual({ '9': 'job_newer' }); // 改前：被删掉
  });

  it('关标签页：照常清掉这个标签页的录音记录并通知服务器', async () => {
    await load();
    env.session.data.captures = { '1': 'job_a' };
    env.fire('tabs.onRemoved', 1);
    // ISS-181 S3：先等隐藏页面交来手上的尾巴（约 0.3 秒，有尾巴时等它上传完、最多 1.5 秒），再通知采集结束
    await new Promise((r) => setTimeout(r, 400));
    expect(env.session.data.captures).toEqual({});
    expect(env.calls.some((c) => c.path === '/jobs/job_a/capture-end')).toBe(true);
  });

  it('关标签页时隐藏页面交来的尾巴（ISS-181 S3）：先上传这一段，再通知采集结束', async () => {
    await load();
    env.session.data.captures = { '1': 'job_a' };
    env.fire('tabs.onRemoved', 1);
    const body = { epoch: 1, seq: 7, source: 'c', start_frame: 0, end_frame: 16000, audio_start_frame: 0, format: 'opus', audio: 'AA==', sha256: 'x', anchors: [] };
    await env.offscreen({ type: 'vco.seg.tail', jobId: 'job_a', body });
    await new Promise((r) => setTimeout(r, 400));
    const seg = env.calls.findIndex((c) => c.path === '/jobs/job_a/audio-segments');
    const end = env.calls.findIndex((c) => c.path === '/jobs/job_a/capture-end');
    expect(seg).toBeGreaterThanOrEqual(0);
    expect(env.calls[seg].body).toMatchObject({ seq: 7, gap_ms: 0 });
    expect(end).toBeGreaterThan(seg);
  });

  it('隐藏页面以外交来的“尾巴”不上传（只认插件自己的隐藏页面）', async () => {
    await load();
    // 没有监听回答时这两个辅助函数不会结束，不等它们
    void env.popup({ type: 'vco.seg.tail', jobId: 'job_a', body: { seq: 1 } });
    void env.fromTab(1, { type: 'vco.seg.tail', jobId: 'job_a', body: { seq: 1 } });
    await new Promise((r) => setTimeout(r, 50));
    expect(env.calls.some((c) => c.path.endsWith('/audio-segments'))).toBe(false);
  });
});

describe('开始前检查这台电脑的浏览器能不能做语音检测与压缩（ISS-181 S3，S3-Q4）', () => {
  it('不能：提示“不支持”，不试录、不建任务', async () => {
    await load('audio');
    env.segOk = false;
    const r = await env.popup(startMsg());
    expect(r).toMatchObject({ result: 'noaudio', reason: 'unsupported' });
    expect(env.segMsgs.some((m) => m.type === 'vco.seg.check')).toBe(true);
    expect(env.tabMsgs.some((m) => m.msg.type === 'vco.capture.prepare')).toBe(false);
    expect(jobPosts()).toHaveLength(0);
  });

  it('能：照常试录、建任务（建任务时声明按段上传）', async () => {
    await load('audio');
    const r = await env.popup(startMsg());
    expect(r.result).toBe('job');
    expect(jobPosts()[0].body).toMatchObject({ audio_upload: 'segments' });
  });
});

describe('同一次开始用同一个防重复编号（C5 T6）', () => {
  it('① 建任务的回答在路上丢了，再点开始：同一编号、原样重发，拿到刚才那个任务，不提示“已有任务在进行”', async () => {
    await load();
    const server: Record<string, { body: string; job: string }> = {};
    let lose = true;
    env.route = (method, path, body, headers) => {
      if (method !== 'POST' || path !== '/jobs') return;
      const k = headers['Idempotency-Key'];
      const prev = server[k];
      if (prev) return prev.body === JSON.stringify(body) ? json(200, { job: { id: prev.job, status: 'created' }, cache_hit: false }) : json(409, { code: 'job.idempotency_conflict' });
      if (Object.keys(server).length) return json(409, { code: 'job.active_exists', details: { active_job_id: 'job_1' } });
      server[k] = { body: JSON.stringify(body), job: 'job_1' };
      if (lose) {
        lose = false;
        return new TypeError('Failed to fetch'); // 服务器已建好，回答没回来
      }
    };
    expect((await env.popup(startMsg())).result).toBe('error');
    const r = await env.popup(startMsg()); // 视频还在播，这次的播放位置与第一次不同
    expect(r.result).toBe('job');
    expect(r.job.id).toBe('job_1');
    const posts = jobPosts();
    expect(posts).toHaveLength(2);
    expect(idem(posts[1])).toBe(idem(posts[0]));
    expect(posts[1].body).toEqual(posts[0].body);
  });

  it('② 建成后再开始另一次：新编号', async () => {
    await load();
    await env.popup(startMsg()); // 建成；之后这个任务结束（假服务器回答“已完成”），可以再开始
    await env.popup(startMsg({ force: true }));
    await env.popup(startMsg());
    const keys = jobPosts().map(idem);
    expect(new Set(keys).size).toBe(3);
  });

  it('④ 用回原编号拿到的任务已经结束：丢掉这个编号，用新编号再建一次', async () => {
    await load();
    let n = 0;
    env.route = (method, path) => {
      if (method !== 'POST' || path !== '/jobs') return;
      n++;
      if (n === 1) return new TypeError('Failed to fetch');
      if (n === 2) return json(200, { job: { id: 'job_1', status: 'failed' }, cache_hit: false });
      return json(201, { job: { id: 'job_2', status: 'created' }, cache_hit: false });
    };
    await env.popup(startMsg());
    const r = await env.popup(startMsg());
    expect(r.result).toBe('job');
    expect(r.job.id).toBe('job_2');
    const keys = jobPosts().map(idem);
    expect(keys).toHaveLength(3);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(env.session.data.jobs).toEqual({ [KEY]: 'job_2' });
  });

  it('③ 没拿到回答后换了语言再点：新编号', async () => {
    await load();
    env.route = (method, path) => (method === 'POST' && path === '/jobs' && jobPosts().length === 1 ? new TypeError('Failed to fetch') : undefined);
    await env.popup(startMsg());
    await env.popup(startMsg({ target: 'ja' }));
    const keys = jobPosts().map(idem);
    expect(keys[1]).not.toBe(keys[0]);
  });

  it('⑥ 被服务器明确拒绝（已有任务在进行）后再点：新编号', async () => {
    await load();
    env.route = (method, path) => (method === 'POST' && path === '/jobs' && jobPosts().length === 1 ? json(409, { code: 'job.active_exists', details: { active_job_id: 'job_x' } }) : undefined);
    expect((await env.popup(startMsg())).result).toBe('active');
    await env.popup(startMsg());
    const keys = jobPosts().map(idem);
    expect(keys[1]).not.toBe(keys[0]);
  });

  it('⑤ 没拿到回答、超过 10 分钟才再点：新编号', async () => {
    await load();
    const t0 = Date.now();
    env.route = (method, path) => (method === 'POST' && path === '/jobs' && jobPosts().length === 1 ? new TypeError('Failed to fetch') : undefined);
    await env.popup(startMsg());
    vi.spyOn(Date, 'now').mockReturnValue(t0 + 11 * 60_000); // 第一次点开始之后过了 10 分钟以上
    env.session.data.access = { token: 't1', exp: (t0 + 3 * 3600_000) / 1000 };
    await env.popup(startMsg());
    const keys = jobPosts().map(idem);
    expect(keys[1]).not.toBe(keys[0]);
  });

  it('没拿到回答后插件后台被停掉、重新叫起来再点：仍用同一编号（记在浏览器会话存储里）（审查低-7）', async () => {
    await load();
    env.route = (method, path) => (method === 'POST' && path === '/jobs' ? new TypeError('Failed to fetch') : undefined);
    await env.popup(startMsg());
    const first = idem(jobPosts()[0]);
    await load('human_caption', env); // 内存全丢，存储还在
    await env.popup(startMsg());
    expect(idem(jobPosts()[0])).toBe(first);
  });

  it('录音视频的开始流程同样：回答丢了再点，同一编号', async () => {
    await load('audio');
    env.route = (method, path) => (method === 'POST' && path === '/jobs' && jobPosts().length === 1 ? new TypeError('Failed to fetch') : undefined);
    expect((await env.popup(startMsg())).result).toBe('error');
    expect((await env.popup(startMsg())).result).toBe('job');
    const posts = jobPosts();
    expect(idem(posts[1])).toBe(idem(posts[0]));
    expect(posts[1].body).toEqual(posts[0].body);
  });
});

describe('同时读改写不丢（C5 T4）', () => {
  it('两个标签页的录音同时结束：两条录音记录都清掉（改前后写的会把先清的那条写回来）', async () => {
    await load();
    env.session.data.captures = { '1': 'job_a', '2': 'job_b' };
    await Promise.all([env.fromTab(1, { type: 'vco.audio.end', jobId: 'job_a', reason: 'user' }), env.fromTab(2, { type: 'vco.audio.end', jobId: 'job_b', reason: 'user' })]);
    expect(env.session.data.captures).toEqual({});
  });

  it('两个 X 标签页同时因离开帖子页停止录音：两条“已停止录音”说明都记下', async () => {
    await load();
    env.session.data.captures = { '1': 'job_a', '2': 'job_b' };
    await Promise.all([env.fromTab(1, { type: 'vco.audio.end', jobId: 'job_a', reason: 'navigate' }), env.fromTab(2, { type: 'vco.audio.end', jobId: 'job_b', reason: 'navigate' })]);
    expect(env.session.data.leftAudio).toEqual({ '1': 'job_a', '2': 'job_b' });
  });

  it('一个标签页登记新录音的同时另一个标签页的录音结束：新登记的在、结束的清掉（审查低-2）', async () => {
    await load('audio');
    env.session.data.captures = { '2': 'job_b' };
    let ended: Promise<unknown> | null = null;
    env.route = (method, path) => {
      // 建任务的回答回来时，另一个标签页的录音正好结束：两边同时改录音记录
      if (method === 'POST' && path === '/jobs') ended = env.fromTab(2, { type: 'vco.audio.end', jobId: 'job_b', reason: 'user' });
    };
    expect((await env.popup(startMsg())).result).toBe('job');
    await ended;
    expect(env.session.data.captures).toEqual({ [String(TAB)]: 'job_new' });
  });

  it('开始任务记任务记录的同时加载另一个视频的已保存字幕：两边都在（审查低-2）', async () => {
    await load();
    const OTHER = 'youtube:otherotherxx';
    let loaded: Promise<unknown> | null = null;
    env.route = (method, path) => {
      if (method === 'POST' && path === '/jobs') loaded = env.popup({ type: 'loadSaved', key: OTHER, versionId: 'sub_1' });
      if (path === '/subtitle-versions/sub_1/cues') return json(200, { video: { platform: 'youtube', platform_video_id: 'otherotherxx' }, version: { id: 'sub_1' }, cues: [], source: [] });
    };
    expect((await env.popup(startMsg())).result).toBe('job');
    expect(await loaded).toMatchObject({ result: 'ok' });
    expect(env.session.data.jobs).toEqual({ [KEY]: 'job_new' });
    expect(Object.keys(env.session.data.saved as object)).toEqual([OTHER]);
  });

  it('一个标签页关掉的同时另一个标签页的录音结束：两条都清掉（改前也通过）', async () => {
    await load();
    env.session.data.captures = { '1': 'job_a', '2': 'job_b' };
    env.fire('tabs.onRemoved', 1);
    await env.fromTab(2, { type: 'vco.audio.end', jobId: 'job_b', reason: 'user' });
    await new Promise((r) => setTimeout(r, 30));
    expect(env.session.data.captures).toEqual({});
  });
});

describe('声音上传被判过快：把错误码和秒数交回录音页面（ISS-200，PLAN-029-v1）', () => {
  const SEG = { epoch: 1, seq: 7, source: 'c', start_frame: 0, end_frame: 16000, audio_start_frame: 0, format: 'opus', audio: 'AA==', sha256: 'x', anchors: [] };
  const limited = (details: Record<string, unknown>) => json(429, { code: 'audio.rate_limited', message: 'audio.rate_limited', retryable: true, request_id: 'r1', details });

  it('后端给了 retry_after_s：原样交回', async () => {
    await load('audio');
    env.session.data.captures = { '1': 'job_a' };
    env.route = (_m, path) => (path === '/jobs/job_a/audio-segments' ? limited({ retry_after_s: 5 }) : undefined);
    expect(await env.fromTab(1, { type: 'vco.audio.segment', jobId: 'job_a', body: SEG })).toEqual({ ok: false, retry: true, code: 'audio.rate_limited', retryAfterS: 5 });
    expect(env.session.data.captures).toEqual({ '1': 'job_a' }); // 录音记录不动
  });

  it('后端没给秒数：只交回错误码（录音页面按 5 秒）', async () => {
    await load('audio');
    env.session.data.captures = { '1': 'job_a' };
    env.route = (_m, path) => (path === '/jobs/job_a/audio-segments' ? limited({}) : undefined);
    expect(await env.fromTab(1, { type: 'vco.audio.segment', jobId: 'job_a', body: SEG })).toEqual({ ok: false, retry: true, code: 'audio.rate_limited' });
  });

  it('服务暂时不可用、断网：和改前一样只说“稍后重试”（改前也通过）', async () => {
    await load('audio');
    env.session.data.captures = { '1': 'job_a' };
    env.route = (_m, path) => (path === '/jobs/job_a/audio-segments' ? json(503, { code: 'service.unavailable', message: 'x', retryable: true, request_id: 'r1', details: {} }) : undefined);
    expect(await env.fromTab(1, { type: 'vco.audio.segment', jobId: 'job_a', body: SEG })).toEqual({ ok: false, retry: true });
    env.route = (_m, path) => (path === '/jobs/job_a/audio-segments' ? new TypeError('offline') : undefined);
    expect(await env.fromTab(1, { type: 'vco.audio.segment', jobId: 'job_a', body: SEG })).toEqual({ ok: false, retry: true });
  });

  // 任务编号用 job_rl：前面的测试关标签页后不等收尾就结束，晚到的 job_a 采集结束请求会落进这里（2026-11-14 改前运行时发现）
  it('关标签页时的最后一段被判过快：不改，仍隔 0.3 秒、最多传 3 次（含第一次），然后通知采集结束（Q2 = A，改前也通过）', async () => {
    await load();
    env.session.data.captures = { '1': 'job_rl' };
    env.route = (_m, path) => (path === '/jobs/job_rl/audio-segments' ? limited({ retry_after_s: 5 }) : undefined);
    env.fire('tabs.onRemoved', 1);
    await env.offscreen({ type: 'vco.seg.tail', jobId: 'job_rl', body: SEG });
    await new Promise((r) => setTimeout(r, 1700));
    const segs = env.calls.filter((c) => c.path === '/jobs/job_rl/audio-segments');
    expect(segs).toHaveLength(3);
    const end = env.calls.findIndex((c) => c.path === '/jobs/job_rl/capture-end');
    expect(end).toBeGreaterThan(env.calls.lastIndexOf(segs[2]));
  });
});

// PLAN-051-v1 P1：先给现有的查找补测试，在改前代码上跑过（改前也通过）
describe('面板查找已保存字幕（lookup，F09.1 / F11.2）', () => {
  const look = (over: Record<string, unknown> = {}) => env.popup({ type: 'lookup', videoId: 'vid_1', source: '', target: 'zh-Hans', domain: 'computing', ...over });
  const matchCalls = () => env.calls.filter((c) => c.path === '/subtitle-matches');
  const MINE = { id: 'sub_mine', status: 'partial' };
  const SHARED = { id: 'sub_shared', status: 'complete' };
  const JOB = { id: 'job_run', status: 'running' };
  const answer = (body: unknown, status = 200) => (_m: string, path: string) => (path === '/subtitle-matches' ? json(status, body) : undefined);

  it('找到自己的：带回 match，shared 为空；请求按选择发出，源语言没选时是 auto', async () => {
    await load();
    env.route = answer({ match: MINE, shared: null, active_job: null, others: [], others_total: 0 });
    expect(await look()).toEqual({ result: 'found', match: MINE, shared: null, others: [], othersTotal: 0 });
    expect(matchCalls()).toHaveLength(1);
    expect(matchCalls()[0].body).toEqual({ video_id: 'vid_1', source_language: 'auto', target_language: 'zh-Hans', domain: { id: 'computing', custom_text: null } });
  });

  it('只找到别人共享的：带回 shared；回答里没有 shared 字段时当作没有', async () => {
    await load();
    env.route = answer({ match: null, shared: SHARED, active_job: null, others: [], others_total: 0 });
    expect(await look({ source: 'ja' })).toEqual({ result: 'found', match: null, shared: SHARED, others: [], othersTotal: 0 });
    expect(matchCalls()[0].body.source_language).toBe('ja');
    env.route = answer({ match: MINE, active_job: null });
    expect(await look()).toEqual({ result: 'found', match: MINE, shared: null, others: [], othersTotal: 0 }); // 旧后端：没有 shared、others
  });

  // ISS-258（PLAN-051-v1）：这个视频你自己其他设置的字幕
  const OTHER = { id: 'sub_other', target_language: 'zh-Hans', domain: { id: 'computing', custom_text: null }, source_language: 'und', detected_source_language: 'en', switch_source: 'auto', status: 'partial', created_at: '2026-12-20T00:00:00+00:00' };

  it('现在的设置没找到、但有其他设置的字幕：也是 found，带回列表与总数（照收到的顺序）', async () => {
    await load();
    const second = { ...OTHER, id: 'sub_second', target_language: 'ja' };
    env.route = answer({ match: null, shared: null, active_job: null, others: [OTHER, second], others_total: 23 });
    expect(await look({ domain: 'general' })).toEqual({ result: 'found', match: null, shared: null, others: [OTHER, second], othersTotal: 23 });
  });

  it('现在的设置找到了，同时有其他设置的：两样都带回', async () => {
    await load();
    env.route = answer({ match: MINE, shared: SHARED, active_job: null, others: [OTHER], others_total: 1 });
    expect(await look()).toEqual({ result: 'found', match: MINE, shared: SHARED, others: [OTHER], othersTotal: 1 });
  });

  it('同设置的任务正在进行：仍是 active，不看列表', async () => {
    await load();
    env.route = answer({ match: null, shared: null, active_job: JOB, others: [], others_total: 0 });
    expect(await look()).toEqual({ result: 'active', job: JOB });
  });

  it('列表是空的、也没找到：none；旧后端没有 others_total 时按列表行数', async () => {
    await load();
    env.route = answer({ match: null, shared: null, active_job: null, others: [], others_total: 0 });
    expect(await look()).toEqual({ result: 'none' });
    env.route = answer({ match: null, shared: null, active_job: null, others: [OTHER] });
    expect(await look()).toEqual({ result: 'found', match: null, shared: null, others: [OTHER], othersTotal: 1 });
  });

  it('都没有：none', async () => {
    await load();
    env.route = answer({ match: null, shared: null, active_job: null });
    expect(await look()).toEqual({ result: 'none' });
  });

  it('同设置的任务正在进行：active，带回任务', async () => {
    await load();
    env.route = answer({ match: null, shared: null, active_job: JOB });
    expect(await look()).toEqual({ result: 'active', job: JOB });
  });

  it('自定义领域：描述去掉首尾空格后发出；描述是空的不查找，直接 none', async () => {
    await load();
    env.route = answer({ match: null, shared: null, active_job: null });
    await look({ domain: 'custom', customText: '  数据库内核  ' });
    expect(matchCalls()[0].body.domain).toEqual({ id: 'custom', custom_text: '数据库内核' });
    expect(await look({ domain: 'custom', customText: '   ' })).toEqual({ result: 'none' });
    expect(matchCalls()).toHaveLength(1);
  });

  it('参数不对：不发请求，invalid；后端回 422 也是 invalid', async () => {
    await load();
    expect(await look({ videoId: 'bad id' })).toEqual({ result: 'invalid' });
    expect(await look({ target: '' })).toEqual({ result: 'invalid' });
    expect(await look({ domain: 'Not-A-Domain' })).toEqual({ result: 'invalid' });
    expect(matchCalls()).toHaveLength(0);
    env.route = answer({ code: 'request.invalid', message: 'x', retryable: false, request_id: 'r1', details: {} }, 422);
    expect(await look()).toEqual({ result: 'invalid' });
  });

  it('登录过期：auth，并清掉插件里的登录', async () => {
    await load();
    env.route = answer({ code: 'auth.session_expired', message: 'x', retryable: false, request_id: 'r1', details: {} }, 401);
    expect(await look()).toEqual({ result: 'auth' });
    expect(env.local.data.refresh).toBeUndefined();
    expect(env.session.data.access).toBeUndefined();
  });

  it('服务出错、断网：error', async () => {
    await load();
    env.route = answer({ code: 'service.unavailable', message: 'x', retryable: true, request_id: 'r1', details: {} }, 503);
    expect(await look()).toEqual({ result: 'error' });
    env.route = (_m, path) => (path === '/subtitle-matches' ? new TypeError('offline') : undefined);
    expect(await look()).toEqual({ result: 'error' });
  });
});

