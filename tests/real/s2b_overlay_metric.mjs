// S2b-1 “开始说话时已是译文”按浮窗实际显示统计（Plan 口径：这一句第一次出现在浮窗上时，是译文而不是灰色原文或空白）。
// 取样：同一次读取里的播放时间 t、倍速 rate、浮窗译文 target、原文 source、状态 status、时刻 now。
// 只看正常播放（倍速 ≤ 2、不在字幕缓冲预读的快放中）时的取样——预读期间视频 8 倍速快放，那几秒浮窗没有字幕是正确的，
// 2026-10-12 本机复现发现原统计把这些取样算成“播到这句时没有译文”，使比例明显偏低。
// 一句的“第一次出现”= 正常播放中播放时间进入 [句首, 句首 + 1.5 秒] 后的第一个取样；允许浮窗换句的绘制延迟：取这一刻起 300 毫秒内的取样，
// 其中任一个显示了这句的译文即算“已是译文”；这 300 毫秒内显示的是灰色原文、空白或上一句，算“未就绪”。
const norm = (x) => (x ?? '').replace(/\s+/g, '');
export function firstAppearance(cues, samples) {
  // 广告播放时视频报告的是广告自己的时间，不是正片时间：这些取样不算（2026-10-12 第 5 轮发现）
  const normal = samples.filter((x) => (x.rate ?? 1) <= 2 && x.status !== '正在准备字幕…' && !x.ad);
  const out = [];
  for (const c of cues) {
    const i = normal.findIndex((x) => x.t >= c.start && x.t <= c.start + 1500);
    if (i < 0) continue;
    const t0 = normal[i].now;
    const win = normal.slice(i).filter((x) => x.now - t0 <= 300);
    const key = norm(c.target).slice(0, 6);
    const ready = win.some((x) => key && norm(x.target).includes(key));
    const f = normal[i];
    out.push({ start: c.start, ready, first: { t: f.t, status: f.status, target: (f.target ?? '').slice(0, 40), source: f.source?.slice(0, 40) ?? null }, cueTarget: c.target.slice(0, 40) });
  }
  return out;
}
