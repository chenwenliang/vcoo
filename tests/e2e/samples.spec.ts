/**
 * 本机样本测试（ISS-032，2026-10-10 用户确认的测试策略）：用 tests/real/capture.mjs 从真实 YouTube 页面保存下来的数据
 * （播放器信息 + 播放器请求的那份字幕）代替真实网站，在本机测试页上走“认视频 → 取字幕 → 翻译 → 浮窗”，不打开 YouTube。
 * 样本在本机私有目录 ~/.vco-test-samples/pages/（不进仓库）；没有样本时跳过并写明。翻译用模拟模型（结果属“模拟”）。
 * 采集时 YouTube 对自动化浏览器返回空字幕（M0 已知）：此时字幕改用同名的已保存原文（~/.vco-test-samples/captions/，
 * 当时插件实际上传的原文）按 json3 格式重建，并在结果中注明“字幕为重建”。
 */
import { chromium, expect, test, type BrowserContext, type Page, type Worker } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { passwordLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
// 独立的测试服务（scripts/e2e-stack.sh）：网站 8810、数据库 vco_e2e、测试用插件 dist-e2e
const EXT_DIR = path.join(ROOT, 'apps/extension/dist-e2e');
const BASE = 'http://127.0.0.1:8810';
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const SAMPLES = process.env.VCO_SAMPLES_DIR ?? path.join(os.homedir(), '.vco-test-samples', 'pages');
const CAPTIONS = path.join(os.homedir(), '.vco-test-samples', 'captions');
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-c', q], { encoding: 'utf8' }).trim();

interface YtSample {
  name: string;
  dir: string;
  videoId: string;
  player: { videoDetails: { videoId: string; title: string }; captions?: unknown };
  timedtext: string;
  lines: number;
  rebuilt: boolean;
}

/** 已保存的原文（cues.json）按 json3 格式重建字幕 */
function rebuild(name: string): string | null {
  if (!fs.existsSync(CAPTIONS)) return null;
  const d = fs.readdirSync(CAPTIONS).sort().filter((x) => x.endsWith(`-${name}`)).pop();
  if (!d) return null;
  const cues = JSON.parse(fs.readFileSync(path.join(CAPTIONS, d, 'cues.json'), 'utf8')) as { start_ms: number; end_ms: number; text: string }[];
  return JSON.stringify({ events: cues.map((c) => ({ tStartMs: c.start_ms, dDurationMs: c.end_ms - c.start_ms, segs: [{ utf8: c.text }] })) });
}

/** 每个视频取最新一次采集；只用采集成功（有字幕内容）的 */
function ytSamples(): YtSample[] {
  if (!fs.existsSync(SAMPLES)) return [];
  const byName = new Map<string, string>();
  for (const d of fs.readdirSync(SAMPLES).sort()) byName.set(d.replace(/^\d{4}-\d{2}-\d{2}-/, ''), path.join(SAMPLES, d));
  const out: YtSample[] = [];
  for (const [name, dir] of byName) {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
    if (meta.site !== 'youtube' || !fs.existsSync(path.join(dir, 'player.json'))) continue;
    const player = JSON.parse(fs.readFileSync(path.join(dir, 'player.json'), 'utf8'));
    const raw = fs.existsSync(path.join(dir, 'timedtext.json')) ? fs.readFileSync(path.join(dir, 'timedtext.json'), 'utf8') : '';
    const rebuilt = !raw.trim();
    const timedtext = rebuilt ? rebuild(name) : raw;
    if (!timedtext) continue;
    const lines = (JSON.parse(timedtext).events ?? []).filter((e: { segs?: { utf8: string }[] }) => e.segs?.some((s) => s.utf8.trim())).length;
    if (lines) out.push({ name, dir, videoId: player.videoDetails.videoId, player, timedtext, lines, rebuilt });
  }
  return out;
}

const samples = ytSamples();

function page(s: YtSample): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${s.player.videoDetails.title.replace(/</g, '')} - YouTube</title>
<style>body{margin:0}#movie_player{width:800px;height:450px;margin:60px 0 0 40px;background:#000}#movie_player video{width:100%;height:100%}</style></head>
<body><div id="movie_player"><video class="html5-main-video" muted playsinline></video></div>
<script>
const pr = ${JSON.stringify(s.player)};
document.getElementById('movie_player').getPlayerResponse = () => pr;
// 与真实播放器一样：插件让播放器打开某种语言的字幕时，播放器自己请求一次（插件只在取字幕期间旁听，S2b）
{ const p = document.getElementById('movie_player'); let cc = null;
  p.getOption = (m, k) => (k === 'track' ? cc : k === 'tracklist' ? [{ languageCode: 'en', kind: '' }] : null);
  p.setOption = (m, k, v) => { if (k !== 'track') return; cc = v && v.languageCode ? v : null; if (cc) fetch('/api/timedtext?v=' + p.getPlayerResponse().videoDetails.videoId + '&lang=' + cc.languageCode + '&pot=test&fmt=json3'); };
  p.loadModule = () => {}; p.unloadModule = () => { cc = null; }; }
// 与真实播放器一样请求一次字幕（插件旁听这次请求）；字幕内容为采集时保存的那份
fetch('/api/timedtext?v=${s.videoId}&lang=en&pot=sample&fmt=json3');
</script></body></html>`;
}

async function withExtension(): Promise<BrowserContext> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-samples-'));
  return chromium.launchPersistentContext(dir, { channel: 'chromium', locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`] });
}

async function login(ctx: BrowserContext): Promise<{ site: Page; email: string; sw: Worker }> {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const site = await ctx.newPage();
  const email = `samples-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
  await site.goto(`${BASE}/login?next=/install`);
  await passwordLogin(site, email);
  await expect(site.locator('.install-status li').nth(2)).toContainText('已登录');
  const call = (m: string, p: string, b?: unknown) =>
    site.evaluate(
      async ([mm, pp, bb]) => {
        const csrf = decodeURIComponent(document.cookie.split('; ').find((c) => c.startsWith('vco_csrf='))?.slice(9) ?? '');
        const res = await fetch(`/api/v1${pp}`, { method: mm as string, headers: { 'content-type': 'application/json', 'x-vco-csrf': csrf }, body: bb === undefined ? undefined : JSON.stringify(bb) });
        return { status: res.status, body: await res.json().catch(() => null) };
      },
      [m, p, b] as const,
    );
  const saved = await call('POST', '/model-profiles', { purpose: 'translation', protocol: 'openai_compatible', endpoint: 'https://api.example.com/v1', model: 'model', api_key: 'sk-samples-0001' });
  expect((await call('POST', `/model-profiles/${saved.body.id}/test`)).status).toBe(200);
  return { site, email, sw };
}

test.describe('本机样本：YouTube（采集自真实页面，不打开 YouTube）', () => {
  test.skip(samples.length === 0, `没有可用的 YouTube 样本（${SAMPLES}）：先运行 node tests/real/capture.mjs 采集`);

  for (const s of samples) {
    test(`${s.name}：认出视频与人工字幕 → 取字幕 → 开始翻译 → 再次打开加载已保存字幕`, async () => {
      test.setTimeout(300_000);
      const ctx = await withExtension();
      await ctx.route('https://www.youtube.com/**', (route) => {
        const u = new URL(route.request().url());
        if (u.pathname === '/watch') return route.fulfill({ status: 200, contentType: 'text/html', body: page(s) });
        if (u.pathname === '/api/timedtext') return route.fulfill({ status: 200, contentType: 'application/json', body: s.timedtext });
        return route.fulfill({ status: 404, body: '' });
      });
      const { email, sw } = await login(ctx);
      const video = await ctx.newPage();
      await video.goto(`https://www.youtube.com/watch?v=${s.videoId}`);
      await video.waitForTimeout(1500);
      await video.bringToFront();
      const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
      await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 760, focused: false }));
      const popup = await popupP;
      // 认视频：标题与采集时一致；有人工字幕，可以开始
      await expect(popup.locator('.ext-body')).toContainText(s.player.videoDetails.title.slice(0, 20), { timeout: 20000 });
      const start = popup.getByRole('button', { name: '开始翻译' });
      await expect(start).toBeEnabled({ timeout: 20000 });
      await start.click();
      // 取字幕：后台收到的原文行数与保存的字幕一致（空行与合并规则见 captions.ts，允许少量合并）
      const owner = `(select id from users where email='${email}')`;
      await expect.poll(() => Number(sql(`select count(*) from source_cues c join subtitle_versions v on v.source_track_id=c.track_id join jobs j on j.version_id=v.id where j.owner_id=${owner}`) || 0), { timeout: 60000 }).toBeGreaterThan(0);
      const cues = Number(sql(`select count(*) from source_cues c join subtitle_versions v on v.source_track_id=c.track_id join jobs j on j.version_id=v.id where j.owner_id=${owner}`));
      expect(cues).toBeGreaterThanOrEqual(Math.floor(s.lines * 0.9));
      expect(cues).toBeLessThanOrEqual(s.lines);
      // 翻译：模拟模型开始写入译文
      await expect.poll(() => Number(sql(`select count(*) from translated_cues t join jobs j on j.version_id=t.version_id where j.owner_id=${owner}`) || 0), { timeout: 90000 }).toBeGreaterThan(0);
      // F09.1：翻译完成后再次打开（关闭浏览器后）→ 加载已保存字幕，不建任务
      await expect.poll(() => sql(`select status from jobs where owner_id=${owner}`), { timeout: 150000, intervals: [2000] }).toMatch(/^(completed|partial)$/);
      await popup.close();
      await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved']));
      await video.reload();
      await video.waitForTimeout(1500);
      await video.bringToFront();
      const againP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
      await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 760, focused: false }));
      const again = await againP;
      await again.getByRole('button', { name: '加载已保存字幕' }).click({ timeout: 20000 });
      await expect(again.getByText('字幕已加载')).toBeVisible({ timeout: 20000 });
      expect(sql(`select count(*) from jobs where owner_id=${owner}`)).toBe('1');
      test.info().annotations.push({ type: '样本', description: `${s.name}：播放器信息为真实采集；字幕${s.rebuilt ? '为已保存原文重建' : '为真实采集'}，${s.lines} 行，后台收到 ${cues} 行；完成后加载已保存字幕，任务数仍为 1（环境：模拟模型）` });
      await ctx.close();
    });
  }
});
