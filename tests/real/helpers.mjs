// 真实网站测试脚本的共用部分（代码检查 A7；PLAN-006-v2-M4.3）。m2_9_smoke.mjs、m3_9_smoke.mjs、m4_3_preflight.mjs 共用。
// 两种环境（CLAUDE.md 第 14 条：真实与模拟分清）：
//   默认 = 真实：开发服务（API 8700、网站 8710、数据库 vco）+ apps/extension/dist + 真实 YouTube / X + 真实模型。
//   VCO_DRYRUN=1 = 模拟·脚本试跑：独立测试服务（scripts/e2e-stack.sh：API 8800、网站 8810、数据库 vco_e2e、模拟模型）+ dist-e2e，
//     YouTube 地址由 dryrun.mjs 指向本机测试页（不连真实网站）。只用来确认脚本本身能跑通，结果不是产品证据。
// 面板与浮窗上的文字一律从语言包 packages/i18n/src/zh.json 读（按键名），不在脚本里另写一份（2026-10-17：F11.3 改按钮名后旧脚本找不到按钮）。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
export const DRY = process.env.VCO_DRYRUN === '1';
export const ENV = DRY
  ? { name: '模拟·脚本试跑', db: 'vco_e2e', api: 'http://127.0.0.1:8800/api/v1', site: 'http://127.0.0.1:8810', ext: path.join(ROOT, 'apps/extension/dist-e2e') }
  : { name: '真实', db: 'vco', api: 'http://127.0.0.1:8700/api/v1', site: 'http://127.0.0.1:8710', ext: path.join(ROOT, 'apps/extension/dist') };
export const DB = `postgresql://vco:vco-dev-only@127.0.0.1:5432/${ENV.db}`;
const PY = path.join(ROOT, 'services/backend/.venv/bin/python');
// 试跑时与测试服务一样用模拟模型（scripts/e2e-stack.sh 的 VCO_FAKE_MODEL_PROVIDER=1），否则复制模型配置时会去解析假的模型地址
const PY_ENV = { ...process.env, VCO_DATABASE_URL: `postgresql+psycopg://vco:vco-dev-only@127.0.0.1:5432/${ENV.db}`, ...(DRY ? { VCO_FAKE_MODEL_PROVIDER: '1' } : {}) };

// ---------- 文字（语言包） ----------
const ZH = JSON.parse(fs.readFileSync(path.join(ROOT, 'packages/i18n/src/zh.json'), 'utf8'));
/** 中文界面上某个键的文字；{名字} 换成参数。键不存在时报错（界面改了键名要立即知道，不静默找不到按钮） */
export function T(key, params = {}) {
  const s = ZH[key];
  if (typeof s !== 'string') throw new Error(`语言包里没有 ${key}`);
  return s.replace(/\{(\w+)\}/g, (m, k) => (k in params ? String(params[k]) : m));
}
/** 带 {参数} 的文字的固定开头（用来在页面上找这段话） */
export const Tprefix = (key) => T(key).split('{')[0];

// ---------- 基本工具 ----------
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** 反复取值直到满足条件或超时；返回 { ok, value } */
export async function waitFor(fn, pred, ms, step = 400) {
  const t0 = Date.now();
  let v = await fn();
  while (!pred(v) && Date.now() - t0 < ms) {
    await sleep(step);
    v = await fn();
  }
  return { ok: pred(v), value: v };
}
export const sql = (q) => execFileSync('psql', [DB, '-At', '-F', '\t', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
export const uid = (email) => `(select id from users where email='${email}')`;
/** 用后台自己的函数做事（与用户在面板上点同一个函数）；py 文件参数为相对 ROOT 的路径 */
export const pyRun = (args) => execFileSync(PY, args, { cwd: path.join(ROOT, 'services/backend'), encoding: 'utf8', env: PY_ENV });
/** 停止任务：与用户在面板点“停止任务”同一个后台函数 */
export const cancelJob = (email, jobId) => pyRun(['-c', `from vco.db import session_scope\nfrom vco.app.jobs import cancel_job\nfrom sqlalchemy import text\nwith session_scope() as db:\n    cancel_job(db, db.execute(text("select id from users where email='${email}'")).scalar(), '${jobId}')`]);
export const health = () => JSON.parse(execFileSync('curl', ['-sf', `${ENV.api}/health`], { encoding: 'utf8' }));
/** 开始前核对环境：真实运行要求开发服务为真实模型；试跑要求测试服务为模拟模型。不符时返回原因 */
export function envProblem() {
  let h;
  try {
    h = health();
  } catch {
    return `服务没有在运行（${ENV.api}）`;
  }
  if (DRY && h.simulated !== true) return '试跑要求测试服务为模拟模型';
  if (!DRY && h.simulated !== false) return '本机服务不是真实模型连接';
  return null;
}

// ---------- 时间段（纯函数，有单元测试） ----------
/** 合并时间段：相邻段之间不超过 joinMs 的空隙并成一段 */
export function mergeRanges(ranges, joinMs = 0) {
  const out = [];
  for (const [a, b] of [...ranges].filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])) {
    if (out.length && a <= out[out.length - 1][1] + joinMs) out[out.length - 1][1] = Math.max(out[out.length - 1][1], b);
    else out.push([a, b]);
  }
  return out;
}
/** segs 与 blocks 重叠的总毫秒数（blocks 先合并，不重复计算） */
export function overlapMs(segs, blocks) {
  const m = mergeRanges(blocks);
  let sum = 0;
  for (const [a, b] of segs) for (const [x, y] of m) sum += Math.max(0, Math.min(b, y) - Math.max(a, x));
  return sum;
}
/**
 * 整段视频算不算处理完（测试自己按用户决定再算一遍，与后台结果对照）：
 * 开头、结尾各 edgeMs 以内，中间 gapMs 以内的空隙没处理都算处理完（2026-10-17 用户决定：首尾 3 秒、中间 3 秒）。
 * 返回 { whole, holes }：holes 为超过容差的缺口
 */
export function wholeCheck(ranges, durationMs, edgeMs, gapMs) {
  const m = mergeRanges(ranges);
  const holes = [];
  if (!durationMs) return { whole: false, holes: [['视频长度未知']] };
  if (!m.length) return { whole: false, holes: [[0, durationMs]] };
  if (m[0][0] > edgeMs) holes.push([0, m[0][0]]);
  for (let i = 1; i < m.length; i++) if (m[i][0] - m[i - 1][1] > gapMs) holes.push([m[i - 1][1], m[i][0]]);
  if (m[m.length - 1][1] < durationMs - edgeMs) holes.push([m[m.length - 1][1], durationMs]);
  return { whole: holes.length === 0, holes };
}

// ---------- 浮窗 ----------
/**
 * 浮窗显示的是不是目标语言的译文。按实际界面（overlay/view.ts）：没处理过的地方显示“这一段还没有字幕”（.seg.gap），
 * 还没翻译好时显示灰色原文（.target.original）——这两种都不是译文（2026-10-17 核查 S2）。模拟模式的浮窗带“模拟”标记，只在试跑时接受。
 */
export function isTarget(o, target) {
  if (!o?.visible || o.original || o.gap) return false;
  if (o.sim && !DRY) return false;
  const t = o.target ?? '';
  if (target === 'zh-Hans') return /[一-鿿]/.test(t);
  if (target === 'ko') return /[가-힣]/.test(t);
  // 日语译文：这一句或整段有假名（原来落到下面的拉丁字母判断，日语译文永远不算，M4.3 格子 4 真实运行发现；
  // 只看汉字会把纯中文也算成日语，独立审查低 5）
  if (target === 'ja') return /[぀-ヿ]/.test(t) || (/[一-鿿]/.test(t) && /[぀-ヿ]/.test(o.full ?? ''));
  if (target === 'zh-Hant') return /[一-鿿]/.test(t);
  // 其他非拉丁文字的目标语言（独立审查低 5：原来永远不算）
  const SCRIPT = { ru: /[Ѐ-ӿ]/, uk: /[Ѐ-ӿ]/, ar: /[؀-ۿ]/, fa: /[؀-ۿ]/, he: /[֐-׿]/, hi: /[ऀ-ॿ]/, th: /[฀-๿]/ };
  if (SCRIPT[target]) return SCRIPT[target].test(t);
  return /[A-Za-z]{2,}/.test(t) && !/[一-鿿]/.test(t);
}

const hostCache = new WeakMap();
async function findHost(cdp) {
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const find = (n) => {
    if (n.shadowRoots?.[0] && JSON.stringify(n.shadowRoots[0]).includes('"drag-handle"')) return n;
    for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? [])]) {
      const f = find(c);
      if (f) return f;
    }
    return null;
  };
  const host = find(root);
  if (!host?.shadowRoots?.[0]) return null;
  return (await cdp.send('DOM.resolveNode', { backendNodeId: host.shadowRoots[0].backendNodeId })).object.objectId;
}
/** 浮窗（closed shadow root，经开发者协议读取，只用于测试）当前显示的内容，与同一刻的视频时间 */
export async function overlay(cdp) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let id = hostCache.get(cdp);
    if (!id) {
      id = await findHost(cdp);
      if (!id) return { present: false };
      hostCache.set(cdp, id);
    }
    try {
      const { result } = await cdp.send('Runtime.callFunctionOn', {
        objectId: id,
        returnByValue: true,
        functionDeclaration: `function () {
        if (!this.host || !this.host.isConnected) return null;
        const q = (s) => this.querySelector(s); const box = q('.overlay'); const tgt = q('.target');
        const cur = (el) => { const c = el.querySelector('.seg.cur'); return c ? c.textContent : el.textContent; };
        const v = document.querySelector('#movie_player video') ?? document.querySelector('[data-testid="videoPlayer"] video') ?? document.querySelector('video');
        const src = q('.source');
        return { present: true, visible: !box.hidden, status: q('.drag-handle .status').textContent, sim: q('.drag-handle .sim').hidden ? '' : q('.drag-handle .sim').textContent,
          target: cur(tgt), full: tgt.textContent, original: tgt.classList.contains('original'), gap: !!tgt.querySelector('.seg.gap'),
          source: src.hidden ? null : cur(src), footer: q('.overlay-footer').firstChild ? q('.overlay-footer').firstChild.textContent : '',
          t: v ? Math.round(v.currentTime * 1000) : -1, rate: v ? v.playbackRate : 1, now: Date.now(), ad: !!document.querySelector('#movie_player.ad-showing') };
      }`,
      });
      if (result.value) return result.value;
    } catch {
      /* 浮窗外壳已换：重新找 */
    }
    hostCache.delete(cdp);
  }
  return { present: false };
}

// ---------- 面板与登录 ----------
export async function openPanel(ctx, sw, page, height = 900) {
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  await page.bringToFront();
  await sw.evaluate((h) => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: h, focused: false }), height);
  const popup = await popupP;
  await popup.waitForLoadState();
  return popup;
}
export const panelText = async (popup) => (await popup.locator('.ext-body').innerText().catch(() => '')).replace(/\n+/g, ' | ');
/** 插件面板（单独打开，不经视频页）上是否显示这个账户 */
export async function panelShows(ctx, sw, email) {
  const p = await ctx.newPage();
  await p.goto(`chrome-extension://${new URL(sw.url()).host}/popup.html`);
  const ok = await p.getByText(email).waitFor({ timeout: 15000 }).then(() => true, () => false);
  await p.close();
  return ok;
}
export function copyProfile(profile, prefix = 'vco-real-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (fs.existsSync(profile)) fs.cpSync(profile, dir, { recursive: true, filter: (src) => !src.includes(`${path.sep}Service Worker`) && !/Singleton/.test(path.basename(src)) });
  return dir;
}
/**
 * 测试账户的密码（F04.9 起用邮箱 + 密码登录）：只从环境变量 VCO_REAL_TEST_PASSWORD 读，不写进仓库；
 * 试跑（测试库）时用浏览器测试同一个密码。真实开发库里早期用验证码注册的账户要先用开发命令设密码（tests/real/README.md）。
 */
export const TEST_PASSWORD = DRY ? 'Test-pass1' : process.env.VCO_REAL_TEST_PASSWORD;

async function captchaAnswer(id) {
  return (await (await fetch(`${ENV.api}/dev/captcha-answer?captcha_id=${encodeURIComponent(id)}`)).json()).answer;
}

/** 账户不存在就注册（并同意协议）；已注册什么也不做。不经过浏览器，不影响测试浏览器的登录。 */
export async function ensureAccount(email, password = TEST_PASSWORD) {
  if (!password) throw new Error('没有设置 VCO_REAL_TEST_PASSWORD（测试账户密码）');
  const cap = await (await fetch(`${ENV.api}/auth/captcha`)).json();
  const version = (await (await fetch(`${ENV.api}/legal`)).json()).version;
  const r = await fetch(`${ENV.api}/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ENV.site },
    body: JSON.stringify({ email, password, terms_version: version, captcha_id: cap.captcha_id, captcha_answer: await captchaAnswer(cap.captcha_id), ui_language: 'zh' }),
  });
  const body = await r.json();
  if (!r.ok && body.code !== 'auth.email_taken') throw new Error(`注册测试账户失败：${r.status} ${JSON.stringify(body)}`);
}

/** 换人登录：清本机网站的登录信息 → 清插件本地登录 → 网站上用邮箱 + 密码 + 校验码登录 email（没有就先注册）→ 插件跟随 */
export async function loginAs(ctx, sw, email) {
  const host = new URL(ENV.site).hostname;
  await ctx.clearCookies({ domain: host });
  const site = await ctx.newPage();
  await sw.evaluate(async () => {
    await chrome.storage.session.remove(['access', 'captures', 'saved', 'jobs']);
    await chrome.storage.local.remove(['refresh', 'user', 'pending', 'loginNotice']);
  });
  if (DRY) sql('delete from rate_limits'); // 仅测试库：试跑登录次数多，清掉按来源的次数计数
  await ensureAccount(email);
  await site.goto(`${ENV.site}/login?next=/install`);
  await site.fill('#email', email);
  await site.fill('#password', TEST_PASSWORD);
  const img = site.locator('img[data-captcha-id]');
  await img.waitFor({ timeout: 15000 });
  await site.fill('#captcha', await captchaAnswer(await img.getAttribute('data-captcha-id')));
  await site.click('#login-form button[type=submit]');
  await site.waitForURL(/\/install/, { timeout: 15000 });
  let ok = { ok: false };
  for (let i = 0; i < 3 && !ok.ok; i++) {
    if (i > 0) await site.goto(`${ENV.site}/install`);
    ok = await waitFor(() => sw.evaluate(async () => !!(await chrome.storage.local.get('refresh')).refresh), (v) => v, 15000);
  }
  await site.close();
  if (!ok.ok || !(await panelShows(ctx, sw, email))) throw new Error(`插件没有换成 ${email} 登录`);
}
/** 本机网站接口：沿用测试浏览器里当前账户的网站登录 */
export async function siteSession(ctx) {
  const host = new URL(ENV.site).hostname;
  const jar = Object.fromEntries((await ctx.cookies()).filter((c) => c.domain === host).map((c) => [c.name, c.value]));
  if (!jar.vco_session || !jar.vco_csrf) throw new Error('测试浏览器里没有网站登录');
  const cookie = `vco_session=${jar.vco_session}; vco_csrf=${jar.vco_csrf}`;
  return {
    call: async (method, p, body) => {
      const r = await fetch(`${ENV.api}${p}`, { method, headers: { cookie, 'x-vco-csrf': decodeURIComponent(jar.vco_csrf), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const text = await r.text();
      return { status: r.status, body: text ? JSON.parse(text) : null };
    },
  };
}

// ---------- 视频 ----------
export const VIDEO = { youtube: '#movie_player video', x: '[data-testid="videoPlayer"] video' };
const onVideo = (page, site, body, arg) => page.evaluate(([sel, f, a]) => { const v = document.querySelector(sel) ?? document.querySelector('video'); return v ? new Function('v', 'a', f)(v, a) : null; }, [VIDEO[site], body, arg]);
export const videoTime = async (page, site) => (await onVideo(page, site, 'return Math.round(v.currentTime * 1000)')) ?? -1;
export const play = (page, site) => onVideo(page, site, 'return v.play().then(() => true, () => false)');
export const pause = (page, site) => onVideo(page, site, 'v.pause(); return true');
export const seek = (page, site, ms) => onVideo(page, site, 'v.currentTime = a / 1000; return true', ms);
export const duration = async (page, site) => (await onVideo(page, site, 'return Math.round((v.duration || 0) * 1000)')) ?? 0;

// ---------- 结果 ----------
/** 产品没有按预期表现（不是脚本自身的问题）：记为“失败” */
export class ProductError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProductError';
  }
}
/**
 * 一格的结果（四种之一）。脚本自身出错（找不到元素、超时、程序错误等，不是 ProductError / 平台限制 / 访问上限）
 * 记“需人工验证”并标“脚本出错”，不当作产品失败（2026-10-17 核查 S11）。
 */
export function resultOf(rec, STATUS) {
  if (rec.platformLimited) return STATUS.LIMITED;
  if (rec.guardStop) return STATUS.MANUAL;
  if (rec.error && !rec.productError) return STATUS.MANUAL;
  if (rec.error) return STATUS.FAIL;
  const checks = Object.values(rec.checks ?? {});
  return checks.length && checks.every((c) => c.ok) ? STATUS.PASS : STATUS.FAIL;
}
/** 把出错写进记录：区分产品失败与脚本出错 */
export function recordError(rec, err, { PlatformLimited, GuardStop }) {
  rec.error = String(err).slice(0, 300);
  if (err instanceof PlatformLimited) rec.platformLimited = err.signal;
  else if (err instanceof GuardStop) rec.guardStop = err.message;
  else if (err instanceof ProductError) rec.productError = true;
  else rec.scriptError = true;
}
export const noteOf = (rec) => (rec.scriptError ? `脚本出错（不是产品结论）：${rec.error}` : rec.platformLimited ?? rec.guardStop ?? rec.error ?? rec.note);

/** “开口说话时已是译文”是否通过（≥ 90%）。先按后台记录（s2b_smoke_ready.py）；后台没有可算的句子（0/0：播放中没有带播放位置的记录，
 *  例如短视频一次读完、播放前整段已准备好，ISS-181 S1 X 冒烟）时按浮窗实际显示取样判断；两边都没有可算的不判通过（用户 2026-11-06 同意） */
export function readyAtSpeechCheck(backend, browser) {
  const both = `${backend?.ready}/${backend?.checked}（按后台记录：定稿时刻不晚于播放到这句开头）；按浮窗实际显示 ${browser?.ready}/${browser?.checked}`;
  if (backend?.checked) return { ok: backend.ratio !== null && backend.ratio >= 0.9, note: both };
  const ok = !!browser?.checked && browser.ratio !== null && browser.ratio >= 0.9;
  return { ok, note: `${both}；后台没有可算的句子，按浮窗实际显示判断` };
}
