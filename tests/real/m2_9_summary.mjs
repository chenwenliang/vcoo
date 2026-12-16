// M2.9 报告用：把真实测试的原始记录整理成报告证据（每条四种结果之一），写到 <证据目录>/real/。
//   node tests/real/m2_9_summary.mjs <证据目录>
// 真实网站：docs/m2/M2.9/evidence/real/runs.json（m2_9_smoke.mjs 的全部运行记录）。测试浏览器没启动起来的 4 条（测试脚本问题，网页未打开）不算产品测试，
// 不写进结果，在报告正文说明。插件构建按运行时间对应（见 progress）。
// 真实样本：<证据目录>/real/samples/<a|b|a-seek|b-seek>/<样本>.json（s2b_ready.py）。
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const dir = path.resolve(process.argv[2] ?? 'docs/m2/M2.9/evidence-final');
const runs = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/m2/M2.9/evidence/real/runs.json'), 'utf8')).runs;

// 运行时间（UTC）→ 当时的插件构建
const build = (at) => (at < '2026-10-12T21:40' ? '98c3c178（修复前）' : at < '2026-10-13T00:00' ? '6f1a5210（含 ISS-056）' : at < '2026-10-13T01:00' ? '064c4ec1（含 ISS-056/058/059）' : 'ca95d049（含 ISS-056/058/059 + 后台 ISS-060）');
const CELL = { 'yt-human': 'YouTube 有人工字幕', 'yt-audio': 'YouTube 没有人工字幕', 'yt2-audio': 'YouTube 没有人工字幕（第 2 个）', 'x-human': 'X 有创作者字幕', 'x-audio': 'X 没有字幕', 'x-probe': 'X 探测有无创作者字幕' };
// 人工整理（独立助手审查一般 10：标明哪些不是原始结果）：只有下面两条改了原始结果，其余照 runs.json 原样
const why = {
  'yt-human@2026-10-12T21:29': '（人工整理：原始结果为失败）片头广告 150 秒内没有结束，没测到插件，改用备用视频 HTlf3KNNez0',
  'x-probe@2026-10-12T21:34': '（人工整理：原始结果为通过）当时插件未修 ISS-059，X 创作者字幕一律认不出，“没有创作者字幕”的结论无效',
};
const results = [];
for (const r of runs) {
  if (/launchPersistentContext/.test(r.error ?? '')) continue; // 测试脚本问题：测试浏览器没启动，网页未打开
  const key = `${r.cell}@${r.at.slice(0, 16)}`;
  let result = r.result;
  let note = r.platformLimited ?? r.error ?? r.note ?? '';
  if (why[key]) {
    result = '需人工验证';
    note = why[key];
  }
  const bad = Object.entries(r.checks ?? {}).filter(([, c]) => !c.ok).map(([k, c]) => `${k}：${c.note ?? ''}`);
  const good = ['readyAtSpeech', 'humanOnlyTranslate', 'noJobNoCalls', 'gapFilled', 'farSeekSubtitles', 'seekNewPosition', 'detectedSource'].filter((k) => r.checks?.[k]?.ok).map((k) => `${k}：${r.checks[k].note ?? '通过'}`);
  results.push({
    name: `${r.phase === 1 ? '第 1 次打开（开始翻译）' : '第 2 次打开（再次打开）'} · ${CELL[r.cell]} · ${r.url} · 插件 ${build(r.at)}`,
    result,
    note: (bad.length ? bad.join('；') : note || good.join('；')).slice(0, 300),
    checks: r.checks,
  });
}
results.push({ name: '第 2 次打开（再次打开）· X 有创作者字幕 · https://x.com/NASA/status/2107850292305818006', result: '需人工验证', note: 'NASA 今天已打开 3 次（用户同意的上限：1 次测试 + 2 次排查与验证），不再打开；列入用户人工体验清单' });
fs.mkdirSync(path.join(dir, 'real'), { recursive: true });
fs.writeFileSync(path.join(dir, 'real', 'smoke.json'), JSON.stringify({ source: 'docs/m2/M2.9/evidence/real/runs.json', results }, null, 2));

// 真实样本
const srows = [];
// samples：交付前重跑（与浏览器全部测试同时运行）；samples-solo：没有其他测试时单独重跑（独立助手审查重要 4）
for (const [sub, tag] of [['samples', ''], ['samples-solo', '（单独重跑，无其他测试同时运行）']]) {
  const sdir = path.join(dir, 'real', sub);
  if (!fs.existsSync(sdir)) continue;
  for (const mode of fs.readdirSync(sdir).sort()) {
    for (const f of fs.readdirSync(path.join(sdir, mode)).filter((x) => x.endsWith('.json')).sort()) {
      const d = JSON.parse(fs.readFileSync(path.join(sdir, mode, f), 'utf8'));
      const seek = mode.endsWith('-seek');
      const limit = mode.startsWith('a') ? 6 : 6 + 4.6; // S2b-3：A ≤ 6 秒；B ≤ 6 秒 + 预读时间（约 4.6 秒）
      const ok = seek ? d.seek_wait_s != null && d.seek_wait_s <= limit : d.cues_seen > 0 && d.ready_at_start / d.cues_seen >= 0.9;
      srows.push({
        name: `真实样本 · 来源 ${mode} · ${f.replace('.json', '')}（${d.environment?.match(/识别 [^，]+/)?.[0] ?? ''}）${tag}`,
        result: ok ? '通过' : '失败',
        note: seek ? `拖到没处理过的地方后等待 ${d.seek_wait_s} 秒（标准 ≤ ${limit} 秒）` : `开始说话时已是译文 ${d.ready_at_start}/${d.cues_seen}；开头等待 ${d.start_wait_s} 秒；预读 ${d.prefetches} 次共 ${d.prefetch_s} 秒；自动暂停 ${d.auto_pauses} 次`,
      });
    }
  }
}
fs.writeFileSync(path.join(dir, 'real', 'samples.json'), JSON.stringify({ results: srows }, null, 2));
console.log(results.length, '条网站结果；', srows.length, '条样本结果');
