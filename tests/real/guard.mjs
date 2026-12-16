// 真实网站测试的访问规则（2026-10-10 用户确认的测试策略，见 docs/standards/engineering.md 第 5 节、ISS-032）：
// - 访问上限：每次运行最多打开 YouTube 3 个、X 2 个页面；同一网站两次打开至少间隔 60 秒；同一视频每天最多打开 1 次。
//   超出时不打开，抛出 GuardStop——脚本停下，由执行者先问用户。
// - 平台限制识别：机器人验证、登录墙、请求过多等。识别到后立即停止本轮真实网站测试：不重试、不换方法绕过、不改产品代码。
// - 结果只有四种状态：通过 / 失败 / 受平台限制·未测 / 需人工验证。“受平台限制”不算失败，不触发自动修复。
// - AutomationControlled（隐藏“自动化浏览器”标记）：用户 2026-10-10 选 C——只在交付前的 YouTube 冒烟中使用（已知例外），其余一律不用。
// 访问记录存本机私有目录 ~/.vco-test-samples/access-log.json（不进仓库）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const STATUS = { PASS: '通过', FAIL: '失败', LIMITED: '受平台限制·未测', MANUAL: '需人工验证' };
export const LIMITS = { perRun: { youtube: 3, x: 2 }, minGapMs: 60_000, perVideoPerDay: 1 };
const LOG = process.env.VCO_ACCESS_LOG ?? path.join(os.homedir(), '.vco-test-samples', 'access-log.json');

export class GuardStop extends Error {
  constructor(message) {
    super(message);
    this.name = 'GuardStop';
  }
}

export class PlatformLimited extends Error {
  constructor(site, signal) {
    super(`受平台限制：${site} · ${signal}`);
    this.name = 'PlatformLimited';
    this.site = site;
    this.signal = signal;
  }
}

/** 网址 → { site, video }；不是 YouTube / X 返回 null（本机网站、插件页面不计数） */
export function classify(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const h = u.hostname.replace(/^www\.|^m\./, '');
  if (h === 'youtube.com' || h === 'youtu.be') {
    const v = u.searchParams.get('v') ?? u.pathname.match(/^\/(?:shorts|live)\/([\w-]{11})/)?.[1] ?? (h === 'youtu.be' ? u.pathname.slice(1, 12) : null);
    return { site: 'youtube', video: v ? `youtube:${v}` : `youtube:${u.pathname}${u.search}` };
  }
  if (h === 'x.com' || h === 'twitter.com') {
    const s = u.pathname.match(/\/status\/(\d+)/)?.[1];
    return { site: 'x', video: s ? `x:${s}` : `x:${u.pathname}` };
  }
  return null;
}

// 按本机日期计“每天”
const today = (t = Date.now()) => new Date(t).toLocaleDateString('sv');

function readLog() {
  try {
    return JSON.parse(fs.readFileSync(LOG, 'utf8'));
  } catch {
    return { opens: [] };
  }
}

function writeLog(log) {
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  const keepFrom = Date.now() - 7 * 86_400_000;
  log.opens = log.opens.filter((o) => o.at >= keepFrom);
  fs.writeFileSync(LOG, JSON.stringify(log, null, 2));
}

/**
 * 每个脚本运行创建一个 AccessGuard；打开 YouTube / X 页面一律经 guard.open()。
 * clock / sleep 可替换，便于单元测试。
 */
export class AccessGuard {
  // secondOpen：今天允许打开第 2 次的视频（如 'youtube:xxxx'），只用于用户明确同意的一次性例外（PLAN-004-v4-M2.9 Q3：再次打开直接加载）
  constructor({ script, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = { read: readLog, write: writeLog }, secondOpen = [], allowToday = {} } = {}) {
    this.script = script ?? path.basename(process.argv[1] ?? 'unknown');
    this.secondOpen = new Set(secondOpen);
    this.allowToday = allowToday; // 视频 → 今天最多打开次数（用户逐次同意的排查例外，如 M2.9 X NASA 今天最多再开 2 次 → 3）
    this.now = now;
    this.sleep = sleep;
    this.log = log;
    this.counts = { youtube: 0, x: 0 };
    this.stopped = null; // 识别到平台限制后：本轮不再打开任何真实网站页面
  }

  /** 打开前检查；违反上限抛 GuardStop；需要等间隔时等待。返回分类结果（非 YouTube / X 返回 null） */
  async before(url) {
    const c = classify(url);
    if (!c) return null;
    if (this.stopped) throw new GuardStop(`本轮已识别到平台限制（${this.stopped}），不再打开真实网站页面`);
    if (this.counts[c.site] >= LIMITS.perRun[c.site]) throw new GuardStop(`超过本次运行的访问上限（${c.site} 最多 ${LIMITS.perRun[c.site]} 个），需先问用户`);
    const log = this.log.read();
    const t = this.now();
    const openedToday = log.opens.filter((o) => o.video === c.video && today(o.at) === today(t)).length;
    if (openedToday >= (this.allowToday[c.video] ?? (this.secondOpen.has(c.video) ? 2 : LIMITS.perVideoPerDay))) throw new GuardStop(`同一视频今天已打开过 ${openedToday} 次（${c.video}），需先问用户`);
    const last = Math.max(0, ...log.opens.filter((o) => o.site === c.site).map((o) => o.at));
    const wait = last + LIMITS.minGapMs - t;
    if (wait > 0) await this.sleep(wait);
    log.opens.push({ at: this.now(), site: c.site, video: c.video, url, script: this.script });
    this.log.write(log);
    this.counts[c.site] += 1;
    return c;
  }

  /** 经访问规则打开页面，打开后检查平台限制；被限制时抛 PlatformLimited（并停止本轮） */
  async open(page, url, opts = { waitUntil: 'domcontentloaded', timeout: 45_000 }) {
    const c = await this.before(url);
    await page.goto(url, opts);
    if (c) await this.check(page, c.site);
    return c;
  }

  /** 检查当前页面是否被平台限制；是则停止本轮并抛 PlatformLimited */
  async check(page, site) {
    const signal = await detectLimit(page, site);
    if (signal) {
      this.stopped = `${site} · ${signal}`;
      throw new PlatformLimited(site, signal);
    }
  }
}

// 平台限制的识别信号（只读页面，不交互）
const YT_TEXT = [/confirm you(?:’|')re not a bot/i, /sign in to confirm/i, /unusual traffic/i, /确认您不是机器人|确认你不是机器人|ロボットでないことを確認/];
const X_TEXT = [/rate limit exceeded/i, /something went wrong\. try reloading/i, /unusual activity/i, /异常活动|出错了。请尝试重新加载|問題が発生しました/];

export async function detectLimit(page, site) {
  const url = page.url();
  if (/google\.com\/sorry|consent\.youtube\.com|accounts\.google\.com/.test(url)) return `跳转到验证或登录页（${new URL(url).hostname}）`;
  if (site === 'x' && /\/i\/flow\/login|\/login(\?|$)/.test(new URL(url).pathname + new URL(url).search)) return '跳转到 X 登录页（登录墙）';
  const text = await page.evaluate(() => document.body?.innerText?.slice(0, 20_000) ?? '').catch(() => '');
  for (const re of site === 'youtube' ? YT_TEXT : X_TEXT) if (re.test(text)) return `页面提示：${text.match(re)[0]}`;
  if (site === 'youtube') {
    const ps = await page.evaluate(() => document.getElementById('movie_player')?.getPlayerResponse?.()?.playabilityStatus?.status ?? null).catch(() => null);
    if (ps === 'LOGIN_REQUIRED') return '播放器要求登录（LOGIN_REQUIRED）';
  }
  return null;
}

/**
 * 启动参数。AutomationControlled 只在交付前 YouTube 冒烟中使用（smoke: 'youtube'，用户 2026-10-10 选 C，已知例外）。
 */
export function launchArgs(extDir, { smoke = null, extra = [] } = {}) {
  const args = [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, ...extra];
  if (smoke === 'youtube') args.push('--disable-blink-features=AutomationControlled');
  return args;
}

/** 把异常换成四种结果之一（脚本里每个样本 catch 后调用） */
export function statusOf(err) {
  if (!err) return STATUS.PASS;
  if (err instanceof PlatformLimited) return STATUS.LIMITED;
  if (err instanceof GuardStop) return STATUS.MANUAL;
  return STATUS.FAIL;
}
