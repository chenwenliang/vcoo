import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type StreamEventName } from '@vco/contracts';
import { forgetSaved, installOverlayWorker, rememberSaved, rememberSource, reopenAll, setHidden, type WorkerDeps } from './worker';
import type { ToContent } from './protocol';

/** 模拟插件后台环境：存储、图标、一个标签页的浮窗长连接 */
function fakeChrome() {
  const area = () => {
    const data: Record<string, unknown> = {};
    return {
      get: async (k: string | string[]) => Object.fromEntries((Array.isArray(k) ? k : [k]).filter((x) => x in data).map((x) => [x, data[x]])),
      set: async (o: Record<string, unknown>) => void Object.assign(data, o),
      remove: async (k: string | string[]) => void (Array.isArray(k) ? k : [k]).forEach((x) => delete data[x]),
    };
  };
  let onConnect: ((p: unknown) => void) | null = null;
  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: { id: 'ext', onConnect: { addListener: (fn: (p: unknown) => void) => (onConnect = fn) } },
    storage: { session: area(), local: area() },
    action: { setBadgeText: async () => undefined, setBadgeBackgroundColor: async () => undefined },
  };
  const received: ToContent[] = [];
  let onMessage: ((m: unknown) => void) | null = null;
  const port = {
    name: 'vco-overlay',
    sender: { id: 'ext', tab: { id: 7 } },
    postMessage: (m: ToContent) => received.push(m),
    disconnect: () => undefined,
    onMessage: { addListener: (fn: (m: unknown) => void) => (onMessage = fn) },
    onDisconnect: { addListener: () => undefined },
  };
  return { received, connect: () => onConnect?.(port), post: (m: unknown) => onMessage?.(m) };
}

const flush = () => vi.advanceTimersByTimeAsync(10);

describe('登录失效只针对当前凭据（ISS-034 ①）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup(snapshot: () => Promise<unknown>) {
    const ch = fakeChrome();
    const state = { gen: 'old' as string | null };
    const onAuthLost = vi.fn(async () => undefined);
    const deps: WorkerDeps = {
      authedClient: async () => ({ get: async () => snapshot() }) as never,
      serverOf: async () => 'http://x',
      accessToken: async () => 't',
      loggedIn: async () => true,
      loginGen: async () => state.gen,
      onAuthLost,
      uiLang: async () => 'zh' as const,
      jobIndex: async () => ({ 'youtube:abcdefghijk': 'job_1' }),
    };
    installOverlayWorker(deps);
    ch.connect();
    return { ch, state, onAuthLost, deps };
  }

  it('请求失败期间凭据已更新（重新登录）：不报告登录失效、不清除新登录，用新凭据继续', async () => {
    let calls = 0;
    let t!: ReturnType<typeof setup>;
    t = setup(async () => {
      calls++;
      if (calls === 1) {
        t.state.gen = 'new'; // 请求进行中完成了重新登录
        throw new ApiError('auth.session_expired', 401);
      }
      throw new ApiError('not_found', 404); // 第二次（新凭据）正常到达后台，结束本测试
    });
    t.ch.post({ type: 'open', key: 'youtube:abcdefghijk' });
    await flush();
    expect(calls).toBe(2);
    expect(t.ch.received.some((m) => m.type === 'auth')).toBe(false);
    expect(t.onAuthLost).not.toHaveBeenCalled();
  });

  it('凭据未变：照常报告登录失效并清除本地登录', async () => {
    const t = setup(async () => {
      throw new ApiError('auth.session_expired', 401);
    });
    t.ch.post({ type: 'open', key: 'youtube:abcdefghijk' });
    await flush();
    expect(t.ch.received.filter((m) => m.type === 'auth')).toHaveLength(1);
    expect(t.onAuthLost).toHaveBeenCalledWith('old');
  });

  it('已被新连接取代的旧连接：不报告登录失效', async () => {
    let release!: () => void;
    let first = true;
    const t = setup(async () => {
      if (first) {
        first = false;
        await new Promise<void>((r) => (release = r));
        throw new ApiError('auth.session_expired', 401);
      }
      throw new ApiError('not_found', 404);
    });
    t.ch.post({ type: 'open', key: 'youtube:abcdefghijk' });
    await flush();
    reopenAll(t.deps); // 重新登录后：新连接取代旧连接
    await flush();
    release(); // 旧连接此时才失败
    await flush();
    expect(t.ch.received.some((m) => m.type === 'auth')).toBe(false);
    expect(t.onAuthLost).not.toHaveBeenCalled();
  });
});

describe('任务已不存在（ISS-037 ②：在网站上删除了）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('读取任务时后台说不存在：从插件的任务记录里删掉，浮窗收到新的任务列表，不再请求', async () => {
    const ch = fakeChrome();
    const key = 'youtube:abcdefghijk';
    await chrome.storage.session.set({ jobs: { [key]: 'job_1', 'youtube:otherotherxx': 'job_2' } });
    let calls = 0;
    const deps: WorkerDeps = {
      authedClient: async () =>
        ({
          get: async () => {
            calls++;
            throw new ApiError('not_found', 404);
          },
        }) as never,
      serverOf: async () => 'http://x',
      accessToken: async () => 't',
      loggedIn: async () => true,
      loginGen: async () => 'g',
      onAuthLost: async () => undefined,
      uiLang: async () => 'zh' as const,
      jobIndex: async () => ((await chrome.storage.session.get('jobs')).jobs as Record<string, string>) ?? {},
    };
    installOverlayWorker(deps);
    ch.connect();
    ch.post({ type: 'open', key });
    await flush();
    expect(calls).toBe(1);
    expect((await chrome.storage.session.get('jobs')).jobs).toEqual({ 'youtube:otherotherxx': 'job_2' }); // 只删这一条
    const last = ch.received.filter((m) => m.type === 'jobs').at(-1) as Extract<ToContent, { type: 'jobs' }>;
    expect(last.entries.map((e) => e.key)).toEqual(['youtube:otherotherxx']);
    // 浮窗再请求这个视频：插件已没有它的任务记录，不再向后台请求
    ch.post({ type: 'open', key });
    await flush();
    expect(calls).toBe(1);
  });
});

it('推送消息名按事件表比较：写错名字时类型检查报错（ISS-165）', () => {
  const known: StreamEventName[] = ['cue.finalized', 'progress.updated', 'job.state', 'job.completed', 'stream.closed'];
  // @ts-expect-error 事件表里没有 cue.upsert（ISS-164 已删）。消息名类型若退回普通文字，这里不再报错，类型检查就会因此失败
  const removed: StreamEventName = 'cue.upsert';
  expect([...known, removed]).toHaveLength(6);
});

describe('晚到的旧视频字幕不盖掉新视频（C4，R-P2-19）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const A = 'youtube:aaaaaaaaaaa';
  const B = 'youtube:bbbbbbbbbbb';
  const snap = (id: string) => ({ job: { id, status: 'completed', version_id: `v_${id}`, target_language: 'zh' }, cues: [], last_event_seq: 0 });
  const cuesOf = (key: string) => {
    const id = key.slice('youtube:'.length);
    return { video: { platform: 'youtube', platform_video_id: id }, version: { id: `ver_${id}`, video_id: `vid_${id}`, library_item_id: null, stopped: false, status: 'complete', target_language: 'zh', simulated: false, origin: 'own', missing: [] }, cues: [], source: [] };
  };

  /** 第一次读样式（/me/preferences）卡住，直到 release；其余立即返回 */
  function setup(jobs: Record<string, string>, opts: { gateJobIndexAt?: number } = {}) {
    const ch = fakeChrome();
    let release!: () => void;
    const prefsGate = new Promise<void>((r) => (release = r));
    let prefCalls = 0;
    let indexCalls = 0;
    let indexRelease!: () => void;
    const indexGate = new Promise<void>((r) => (indexRelease = r));
    const deps: WorkerDeps = {
      authedClient: async () =>
        ({
          get: async (path: string) => {
            if (path === '/me/preferences') {
              if (++prefCalls === 1 && opts.gateJobIndexAt === undefined) await prefsGate;
              return {};
            }
            const job = /^\/jobs\/([^/]+)\/snapshot$/.exec(path);
            if (job) return snap(job[1]);
            const ver = /^\/subtitle-versions\/ver_([^/]+)\/cues$/.exec(path);
            if (ver) return cuesOf(`youtube:${ver[1]}`);
            throw new ApiError('not_found', 404);
          },
        }) as never,
      serverOf: async () => 'http://x',
      accessToken: async () => 't',
      loggedIn: async () => true,
      loginGen: async () => 'g',
      onAuthLost: async () => undefined,
      uiLang: async () => 'zh' as const,
      jobIndex: async () => {
        if (++indexCalls === opts.gateJobIndexAt) await indexGate;
        return jobs;
      },
    };
    installOverlayWorker(deps);
    ch.connect();
    const sessions = () => ch.received.filter((m): m is Extract<ToContent, { type: 'session' }> => m.type === 'session').map((m) => m.key);
    return { ch, release, indexRelease, sessions };
  }

  it('任务字幕：A 读样式时卡住，期间换到 B；A 之后才读完，不再发给浮窗', async () => {
    const t = setup({ [A]: 'job_a', [B]: 'job_b' });
    t.ch.post({ type: 'open', key: A });
    await flush();
    t.ch.post({ type: 'open', key: B });
    await flush();
    expect(t.sessions()).toEqual([B]);
    t.release();
    await flush();
    expect(t.sessions()).toEqual([B]); // 改前：[B, A]，浮窗最后收到的是 A
  });

  it('已保存字幕：同样不发出已被换掉的那一份', async () => {
    const t = setup({});
    await chrome.storage.session.set({ saved: { [A]: { id: 'ver_aaaaaaaaaaa' }, [B]: { id: 'ver_bbbbbbbbbbb' } } });
    t.ch.post({ type: 'open', key: A });
    await flush();
    t.ch.post({ type: 'open', key: B });
    await flush();
    expect(t.sessions()).toEqual([B]);
    t.release();
    await flush();
    expect(t.sessions()).toEqual([B]);
  });

  it('几乎同时两次“打开”：先发的 A 后完成，也不把后发的 B 停掉', async () => {
    // 第 1 次读任务记录是 A 的 openSession：卡住它（审查中-1 后“打开”不再先在外面核对一次）
    const t = setup({ [A]: 'job_a', [B]: 'job_b' }, { gateJobIndexAt: 1 });
    t.ch.post({ type: 'open', key: A });
    await flush();
    t.ch.post({ type: 'open', key: B });
    await flush();
    expect(t.sessions()).toEqual([B]);
    t.indexRelease();
    await flush();
    expect(t.sessions()).toEqual([B]); // 改前：A 停掉 B 后发出 [B, A]
  });

  it('几乎同时两次“打开”：A 的第 1 次读取就慢了，也不排到 B 后面（审查中-1）', async () => {
    const t = setup({ [A]: 'job_a', [B]: 'job_b' }, { gateJobIndexAt: 1 });
    t.ch.post({ type: 'open', key: A });
    t.ch.post({ type: 'open', key: B });
    await flush();
    expect(t.sessions()).toEqual([B]);
    t.indexRelease();
    await flush();
    expect(t.sessions()).toEqual([B]); // 改前：[B, A]
  });

  it('不加任何拖慢：A 是已保存字幕（核对要多读一次）、B 是任务字幕，同一刻先 A 后 B，留下 B（审查中-1）', async () => {
    const t = setup({ [B]: 'job_b' }, { gateJobIndexAt: -1 });
    await chrome.storage.session.set({ saved: { [A]: { id: 'ver_aaaaaaaaaaa' } } });
    t.ch.post({ type: 'open', key: A });
    t.ch.post({ type: 'open', key: B });
    await flush();
    expect(t.sessions()).toEqual([B]); // 改前：[B, A]
  });
});

describe('几份记录同时读改写不丢（C5 T4）', () => {
  /** 读出的是副本（与真实浏览器一样），两个读改写同时进行时后写的会冲掉先写的 */
  function cloningStorage() {
    const area = () => {
      const data: Record<string, unknown> = {};
      return {
        data,
        get: async (k: string | string[]) => structuredClone(Object.fromEntries((Array.isArray(k) ? k : [k]).filter((x) => x in data).map((x) => [x, data[x]]))),
        set: async (o: Record<string, unknown>) => void Object.assign(data, structuredClone(o)),
        remove: async (k: string | string[]) => void (Array.isArray(k) ? k : [k]).forEach((x) => delete data[x]),
      };
    };
    const s = { session: area(), local: area() };
    (globalThis as unknown as { chrome: { storage: unknown } }).chrome.storage = s;
    return s;
  }

  it('两个视频同时隐藏字幕：两条都记下', async () => {
    fakeChrome();
    const s = cloningStorage();
    await Promise.all([setHidden('youtube:aaaaaaaaaaa', true), setHidden('youtube:bbbbbbbbbbb', true)]);
    expect(s.session.data.overlayHidden).toEqual({ 'youtube:aaaaaaaaaaa': true, 'youtube:bbbbbbbbbbb': true });
  });

  it('两个视频同时加载已保存字幕、同时记下原文：每一项都在', async () => {
    fakeChrome();
    const s = cloningStorage();
    const v = (id: string) => ({ id }) as never;
    await Promise.all([rememberSaved('youtube:aaaaaaaaaaa', v('ver_a')), rememberSaved('youtube:bbbbbbbbbbb', v('ver_b')), rememberSource('job_1', []), rememberSource('job_2', [])]);
    expect(Object.keys(s.session.data.saved as object).sort()).toEqual(['youtube:aaaaaaaaaaa', 'youtube:bbbbbbbbbbb']);
    expect([...(s.session.data.srcJobs as string[])].sort()).toEqual(['job_1', 'job_2']);
  });

  it('加载一份已保存字幕的同时忘掉另一份：忘掉的不被写回来，任务记录也对', async () => {
    fakeChrome();
    const s = cloningStorage();
    s.session.data.jobs = { 'youtube:aaaaaaaaaaa': 'job_a', 'youtube:bbbbbbbbbbb': 'job_b' };
    s.session.data.saved = { 'youtube:ccccccccccc': { id: 'ver_c' } };
    await Promise.all([rememberSaved('youtube:aaaaaaaaaaa', { id: 'ver_a' } as never), forgetSaved('youtube:ccccccccccc')]);
    expect(s.session.data.jobs).toEqual({ 'youtube:bbbbbbbbbbb': 'job_b' });
    expect(Object.keys(s.session.data.saved as object)).toEqual(['youtube:aaaaaaaaaaa']);
  });

  it('YouTube 与 X 的浮窗位置同时保存：两个平台都记下', async () => {
    const ch = fakeChrome();
    const s = cloningStorage();
    installOverlayWorker({ authedClient: async () => ({}) as never, serverOf: async () => 'http://x', accessToken: async () => 't', loggedIn: async () => false, loginGen: async () => null, onAuthLost: async () => undefined, uiLang: async () => 'zh', jobIndex: async () => ({}) });
    ch.connect();
    ch.post({ type: 'position', platform: 'youtube', pos: { rx: 0.1, ry: 0.2 } });
    ch.post({ type: 'position', platform: 'x', pos: { rx: 0.3, ry: 0.4 } });
    await new Promise((r) => setTimeout(r, 20));
    expect(s.local.data.overlayPos).toEqual({ youtube: { rx: 0.1, ry: 0.2 }, x: { rx: 0.3, ry: 0.4 } });
  });
});

describe('推送半断后自己重连（C5 T3，Q3 选 B：30 秒）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('收到第 5 条后再没有任何动静：30 秒后断开，带着第 5 条的位置重新接上', async () => {
    const ch = fakeChrome();
    const asks: (string | undefined)[] = [];
    const enc = new TextEncoder();
    vi.stubGlobal('fetch', async (_u: string, init: RequestInit) => {
      asks.push((init.headers as Record<string, string>)['last-event-id']);
      const first = asks.length === 1;
      return new Response(
        new ReadableStream<Uint8Array>({
          start: (c) => {
            if (first) c.enqueue(enc.encode('id: 5\nevent: cue.finalized\ndata: {"cue_id":"c5","start_ms":0,"end_ms":1000,"revision":1}\n\n'));
          },
        }),
      );
    });
    const deps: WorkerDeps = {
      authedClient: async () => ({ get: async (p: string) => (p.endsWith('/snapshot') ? { job: { id: 'job_1', status: 'running', version_id: 'v1', target_language: 'zh' }, cues: [], last_event_seq: 0 } : {}) }) as never,
      serverOf: async () => 'http://x',
      accessToken: async () => 't',
      loggedIn: async () => true,
      loginGen: async () => 'g',
      onAuthLost: async () => undefined,
      uiLang: async () => 'zh',
      jobIndex: async () => ({ 'youtube:abcdefghijk': 'job_1' }),
    };
    installOverlayWorker(deps);
    ch.connect();
    ch.post({ type: 'open', key: 'youtube:abcdefghijk' });
    await vi.advanceTimersByTimeAsync(100);
    expect(asks).toEqual(['0']);
    expect(ch.received.some((m) => m.type === 'cue')).toBe(true);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(asks).toHaveLength(1); // 30 秒还没到：不重连
    await vi.advanceTimersByTimeAsync(7_000); // 30 秒无动静 + 重连等 1 秒
    expect(asks).toEqual(['0', '5']); // 改前：一直等着，不重连
  });
});

describe('没翻译成功的句子转给浮窗（ISS-179，PLAN-023-v3）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('会话消息带上快照的 failed_ranges；推送的 cue.failed 转成 failed 消息', async () => {
    const ch = fakeChrome();
    const enc = new TextEncoder();
    let n = 0;
    vi.stubGlobal('fetch', async () => {
      const first = n++ === 0;
      return new Response(
        new ReadableStream<Uint8Array>({
          start: (c) => {
            if (first) c.enqueue(enc.encode('id: 3\nevent: cue.failed\ndata: {"schema_version":1,"job_id":"job_1","version_id":"v1","ranges":[[4000,5900],[6000,7900]]}\n\n'));
          },
        }),
      );
    });
    const deps: WorkerDeps = {
      authedClient: async () => ({ get: async (p: string) => (p.endsWith('/snapshot') ? { job: { id: 'job_1', status: 'running', version_id: 'v1', target_language: 'zh' }, cues: [], last_event_seq: 2, failed_ranges: [[0, 1900]] } : {}) }) as never,
      serverOf: async () => 'http://x',
      accessToken: async () => 't',
      loggedIn: async () => true,
      loginGen: async () => 'g',
      onAuthLost: async () => undefined,
      uiLang: async () => 'zh',
      jobIndex: async () => ({ 'youtube:abcdefghijk': 'job_1' }),
    };
    installOverlayWorker(deps);
    ch.connect();
    ch.post({ type: 'open', key: 'youtube:abcdefghijk' });
    await vi.advanceTimersByTimeAsync(100);
    const session = ch.received.find((m) => m.type === 'session');
    expect(session && session.type === 'session' && session.failed).toEqual([[0, 1900]]);
    expect(ch.received.find((m) => m.type === 'failed')).toEqual({ type: 'failed', key: 'youtube:abcdefghijk', ranges: [[4000, 5900], [6000, 7900]] });
  });

  it('旧版后端快照没有 failed_ranges：会话 failed 为空；推送里格式不对的时间段丢掉（复核审查低-3）', async () => {
    const ch = fakeChrome();
    const enc = new TextEncoder();
    let n = 0;
    vi.stubGlobal('fetch', async () => {
      const first = n++ === 0;
      return new Response(
        new ReadableStream<Uint8Array>({
          start: (c) => {
            if (first) c.enqueue(enc.encode('id: 3\nevent: cue.failed\ndata: {"schema_version":1,"job_id":"job_1","version_id":"v1","ranges":[[1,"x"],[2],[3,4],null,[5,6,7]]}\n\n'));
          },
        }),
      );
    });
    const deps: WorkerDeps = {
      authedClient: async () => ({ get: async (p: string) => (p.endsWith('/snapshot') ? { job: { id: 'job_1', status: 'running', version_id: 'v1', target_language: 'zh' }, cues: [], last_event_seq: 2 } : {}) }) as never,
      serverOf: async () => 'http://x',
      accessToken: async () => 't',
      loggedIn: async () => true,
      loginGen: async () => 'g',
      onAuthLost: async () => undefined,
      uiLang: async () => 'zh',
      jobIndex: async () => ({ 'youtube:abcdefghijk': 'job_1' }),
    };
    installOverlayWorker(deps);
    ch.connect();
    ch.post({ type: 'open', key: 'youtube:abcdefghijk' });
    await vi.advanceTimersByTimeAsync(100);
    const session = ch.received.find((m) => m.type === 'session');
    expect(session && session.type === 'session' && session.failed).toEqual([]);
    expect(ch.received.find((m) => m.type === 'failed')).toEqual({ type: 'failed', key: 'youtube:abcdefghijk', ranges: [[3, 4]] });
  });
});

describe('拉过的高度存本机（PLAN-039，ISS-241）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** 读出的是副本；记下写了几次 */
  function setup(jobs: Record<string, string> = {}) {
    const ch = fakeChrome();
    const data: Record<string, unknown> = {};
    let sets = 0;
    (globalThis as unknown as { chrome: { storage: { local: unknown } } }).chrome.storage.local = {
      get: async (k: string | string[]) => structuredClone(Object.fromEntries((Array.isArray(k) ? k : [k]).filter((x) => x in data).map((x) => [x, data[x]]))),
      set: async (o: Record<string, unknown>) => {
        sets++;
        Object.assign(data, structuredClone(o));
      },
      remove: async () => undefined,
    };
    const deps: WorkerDeps = {
      authedClient: async () =>
        ({
          get: async (path: string) => {
            if (path === '/me/preferences') return {};
            const job = /^\/jobs\/([^/]+)\/snapshot$/.exec(path);
            if (job) return { job: { id: job[1], status: 'completed', version_id: 'v_1', target_language: 'zh' }, cues: [], last_event_seq: 0 };
            throw new ApiError('not_found', 404);
          },
        }) as never,
      serverOf: async () => 'http://x',
      accessToken: async () => 't',
      loggedIn: async () => false,
      loginGen: async () => null,
      onAuthLost: async () => undefined,
      uiLang: async () => 'zh',
      jobIndex: async () => jobs,
    };
    installOverlayWorker(deps);
    ch.connect();
    return { ch, data, sets: () => sets };
  }

  it('按网站、按双语 / 只看译文各记一个（连同字号）；几个同时保存都记下（排队写）', async () => {
    const t = setup();
    t.ch.post({ type: 'height', platform: 'youtube', mode: 'bi', px: 262.9, size: 19 });
    t.ch.post({ type: 'height', platform: 'youtube', mode: 'tgt', px: 202.1, size: 19 });
    t.ch.post({ type: 'height', platform: 'x', mode: 'bi', px: 300, size: 24 });
    await flush();
    expect(t.data.overlayHeight).toEqual({ youtube: { bi: { px: 262.9, size: 19 }, tgt: { px: 202.1, size: 19 } }, x: { bi: { px: 300, size: 24 } } });
  });

  it('重复保存同一高度只写一次；清掉一种模式不动另一种、不动别的网站', async () => {
    const t = setup();
    t.ch.post({ type: 'height', platform: 'youtube', mode: 'bi', px: 250, size: 19 });
    t.ch.post({ type: 'height', platform: 'youtube', mode: 'tgt', px: 190, size: 19 });
    t.ch.post({ type: 'height', platform: 'x', mode: 'bi', px: 280, size: 19 });
    await flush();
    const n = t.sets();
    t.ch.post({ type: 'height', platform: 'youtube', mode: 'bi', px: 250, size: 19 });
    await flush();
    expect(t.sets()).toBe(n);
    t.ch.post({ type: 'height', platform: 'youtube', mode: 'bi', px: null });
    await flush();
    expect(t.data.overlayHeight).toEqual({ youtube: { tgt: { px: 190, size: 19 } }, x: { bi: { px: 280, size: 19 } } });
    t.ch.post({ type: 'height', platform: 'youtube', mode: 'tgt', px: null });
    t.ch.post({ type: 'height', platform: 'youtube', mode: 'tgt', px: null }); // 已经没有了：不再写
    await flush();
    expect(t.data.overlayHeight).toEqual({ youtube: {}, x: { bi: { px: 280, size: 19 } } });
    expect(t.sets()).toBe(n + 2);
  });

  it('不合法的值不写（坏数字、字号超出范围、不认识的网站 / 模式）', async () => {
    const t = setup();
    for (const m of [
      { type: 'height', platform: 'youtube', mode: 'bi', px: Number.NaN, size: 19 },
      { type: 'height', platform: 'youtube', mode: 'bi', px: -3, size: 19 },
      { type: 'height', platform: 'youtube', mode: 'bi', px: 250, size: 99 },
      { type: 'height', platform: 'youtube', mode: 'bi', px: 250 },
      { type: 'height', platform: 'vimeo', mode: 'bi', px: 250, size: 19 },
      { type: 'height', platform: 'youtube', mode: 'all', px: 250, size: 19 },
    ])
      t.ch.post(m);
    await flush();
    expect(t.sets()).toBe(0);
    expect(t.data.overlayHeight).toBeUndefined();
  });

  it.each([['一串文字', 'broken'], ['列表', [1, 2]]])('本机存的高度整个坏了（是%s、不是对象）：当作没有、重新记，不把坏的内容写回（审查低-7）', async (_name, bad) => {
    const t = setup();
    t.data.overlayHeight = bad;
    t.ch.post({ type: 'height', platform: 'youtube', mode: 'bi', px: 250, size: 19 });
    await flush();
    expect(t.data.overlayHeight).toEqual({ youtube: { bi: { px: 250, size: 19 } } });
  });

  it('打开浮窗时和位置一起带下来，只带这个网站的；存的值坏了的那一种不带（用默认高度）', async () => {
    const A = 'youtube:aaaaaaaaaaa';
    const t = setup({ [A]: 'job_a' });
    t.data.overlayHeight = { youtube: { bi: { px: 260, size: 20 }, tgt: { px: 'x', size: 19 } }, x: { bi: { px: 300, size: 19 } } };
    t.ch.post({ type: 'open', key: A });
    await flush();
    const s = t.ch.received.find((m): m is Extract<ToContent, { type: 'session' }> => m.type === 'session');
    expect(s?.height).toEqual({ bi: { px: 260, size: 20 } });
  });
});
