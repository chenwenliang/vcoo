/**
 * 网站公共页面的内容清单（PLAN-008-v1，按已确认原型 PROTO-001-v21）：导航、截图、轮播页签、功能卡片、模型服务、
 * 常见问题、功能介绍段落、费用与隐私条目只在这里定义；文字一律是语言包的键，页面只引用这里。
 */
import type { MessageKey } from '@vco/i18n';

type K = MessageKey;

/** 顶部导航与页脚链接（顺序即显示顺序）。 */
export const NAV: { to: string; label: K }[] = [
  { to: '/features', label: 'nav.features' },
  { to: '/pricing', label: 'nav.pricing' },
  { to: '/install', label: 'nav.install' },
  { to: '/help', label: 'nav.help' },
  { to: '/faq', label: 'install.faq.title' },
];

/** 真实截图（2026-10-19 拍摄，见 prototypes/PROTO-001-v21/shot-list.md；yt-show 2026-10-24 拍摄，见 prototypes/PROTO-001-v24/README.md）：/site/shots/<界面语言>/<编号>.webp。网站公开前要换视频（ISS-108），只替换图片文件。 */
export type ShotId = 'yt-overlay' | 'yt-show' | 'x-overlay' | 'panel' | 'library' | 'detail' | 'export';
export const SHOT_DIR = '/site/shots';
export const SHOT_EXT = 'webp';
export const SHOTS: Record<ShotId, { name: K; bar: string }> = {
  'yt-overlay': { name: 'site.shotName.yt-overlay', bar: 'youtube.com/watch?v=…' },
  'yt-show': { name: 'site.shotName.yt-overlay', bar: 'youtube.com/watch?v=…' },
  'x-overlay': { name: 'site.shotName.x-overlay', bar: 'x.com/…/status/…' },
  panel: { name: 'site.shotName.panel', bar: 'youtube.com/watch?v=…' },
  library: { name: 'site.shotName.library', bar: 'vco · /library' },
  detail: { name: 'site.shotName.detail', bar: 'vco · /library/…' },
  export: { name: 'site.shotName.export', bar: 'vco · /library/…' },
};

/** 首页截图轮播：5 个页签，每个一张截图；不自动播放（PLAN-011-v1：YouTube / X 分成两个页签，“YouTube 字幕”用 yt-show，首屏大图仍用 yt-overlay）。 */
export const SHOWCASE: { id: string; label: K; cap: K; shot: ShotId }[] = [
  { id: 'yt', label: 'site.show.yt', cap: 'site.show.yt.cap', shot: 'yt-show' },
  { id: 'x', label: 'site.show.x', cap: 'site.show.x.cap', shot: 'x-overlay' },
  { id: 'panel', label: 'site.show.panel', cap: 'site.show.panel.cap', shot: 'panel' },
  { id: 'library', label: 'site.show.library', cap: 'site.show.library.cap', shot: 'library' },
  { id: 'detail', label: 'site.show.detail', cap: 'site.show.detail.cap', shot: 'detail' },
];

/** 首页功能黑卡片：图标、文字、“了解更多”跳到功能介绍页的哪一段。 */
export const FEATURE_CARDS: { icon: SiteIconName; title: K; body: K; anchor: string }[] = [
  { icon: 'sub', title: 'site.feat.f1.t', body: 'site.feat.f1.b', anchor: 's2' },
  { icon: 'ear', title: 'site.feat.f2.t', body: 'site.feat.f2.b', anchor: 's2' },
  { icon: 'move', title: 'site.feat.f3.t', body: 'site.feat.f3.b', anchor: 's3' },
  { icon: 'edit', title: 'site.feat.f4.t', body: 'site.feat.f4.b', anchor: 's5' },
  { icon: 'dl', title: 'site.feat.f5.t', body: 'site.feat.f5.b', anchor: 's6' },
  { icon: 'share', title: 'site.feat.f6.t', body: 'site.feat.f6.b', anchor: 's7' },
];

/** 模型服务卡片：代码实际支持的四种接入方式（contracts 的 protocol），各自用于翻译 / 识别。 */
export const MODEL_CARDS: { title: K; body: K; uses: ('tr' | 'asr')[] }[] = [
  { title: 'settings.protocol.openai_compatible', body: 'site.models.oai.b', uses: ['tr', 'asr'] },
  { title: 'site.models.gem.t', body: 'site.models.gem.b', uses: ['tr'] },
  { title: 'site.models.ant.t', body: 'site.models.ant.b', uses: ['tr'] },
  { title: 'site.models.wx.t', body: 'site.models.wx.b', uses: ['asr'] },
];
export const MODEL_USE_LABEL: Record<'tr' | 'asr', K> = { tr: 'use.tr', asr: 'site.models.asr' };

export type FaqId = 'free' | 'sites' | 'browser' | 'nosub' | 'who' | 'login' | 'pause' | 'close' | 'export' | 'edit' | 'delete' | 'update' | 'company' | 'keys';
export const FAQ: Record<FaqId, { q: K; a: K }> = {
  free: { q: 'site.q.free.q', a: 'site.q.free.a' },
  sites: { q: 'site.q.sites.q', a: 'home.facts.sitesBody' },
  browser: { q: 'install.faq.browser.q', a: 'install.faq.browser.a' },
  nosub: { q: 'site.q.nosub.q', a: 'site.q.nosub.a' },
  who: { q: 'site.q.who.q', a: 'site.q.who.a' },
  login: { q: 'site.q.login.q', a: 'site.q.login.a' },
  pause: { q: 'site.q.pause.q', a: 'site.q.pause.a' },
  close: { q: 'site.q.close.q', a: 'site.q.close.a' },
  export: { q: 'site.q.export.q', a: 'site.q.export.a' },
  edit: { q: 'site.q.edit.q', a: 'site.q.edit.a' },
  delete: { q: 'site.q.delete.q', a: 'del.body' },
  update: { q: 'install.faq.update.q', a: 'install.faq.update.a' },
  company: { q: 'install.faq.company.q', a: 'install.faq.company.a' },
  keys: { q: 'site.q.keys.q', a: 'site.q.keys.a' },
};
export const HOME_FAQ: FaqId[] = ['free', 'sites', 'nosub', 'who', 'close'];
export const FAQ_GROUPS: { id: string; label: K; items: FaqId[] }[] = [
  { id: 'install', label: 'site.faqp.g.install', items: ['browser', 'update', 'company'] },
  { id: 'use', label: 'site.faqp.g.use', items: ['sites', 'nosub', 'pause', 'close', 'export', 'edit'] },
  { id: 'cost', label: 'home.facts.cost', items: ['free'] },
  { id: 'privacy', label: 'home.facts.privacy', items: ['who', 'delete', 'keys'] },
  { id: 'account', label: 'settings.tab.account', items: ['login'] },
];

export const FEATURE_SECTIONS: { id: string; title: K; body: K; ticks: K[]; shot?: ShotId }[] = [
  { id: 's1', title: 'home.how2.title', body: 'site.fp.s1.b', ticks: ['site.fp.s1.l1', 'site.fp.s1.l2', 'site.fp.s1.l3'], shot: 'yt-overlay' },
  { id: 's2', title: 'site.fp.s2.t', body: 'site.fp.s2.b', ticks: ['site.fp.s2.l1', 'site.fp.s2.l2', 'site.fp.s2.l3', 'site.fp.s2.l4'], shot: 'x-overlay' },
  { id: 's3', title: 'site.feat.f3.t', body: 'site.fp.s3.b', ticks: ['site.fp.s3.l1', 'site.fp.s3.l2', 'site.fp.s3.l3', 'site.fp.s3.l4'] },
  { id: 's4', title: 'help.prerun.title', body: 'help.prerun.body', ticks: [] },
  { id: 's5', title: 'site.fp.s5.t', body: 'site.fp.s5.b', ticks: ['site.fp.s5.l1', 'site.fp.s5.l2', 'site.fp.s5.l3', 'site.fp.s5.l4'], shot: 'detail' },
  { id: 's6', title: 'act.export', body: 'site.fp.s6.b', ticks: ['exp.srt', 'exp.txt', 'site.fp.s6.l3'], shot: 'export' },
  { id: 's7', title: 'site.fp.s7.t', body: 'site.fp.s7.b', ticks: ['site.fp.s7.l1', 'site.fp.s7.l2', 'site.fp.s7.l3'] },
  { id: 's8', title: 'site.fp.s8.t', body: 'site.fp.s8.b', ticks: [] },
];

export const PRICE_ITEMS: { title: K; body?: K; ticks?: K[] }[] = [
  { title: 'site.pp.model.t', body: 'site.pp.model.b' },
  { title: 'site.pp.free2.t', ticks: ['site.pp.free2.l1', 'site.pp.free2.l2', 'site.pp.free2.l3'] },
  { title: 'site.pp.usage.t', body: 'site.pp.usage.b' },
];
export const PRIVACY_ITEMS: { title: K; body: K }[] = [
  { title: 'site.pp.p1.t', body: 'site.pp.p1.b' },
  { title: 'site.pp.p2.t', body: 'share.what' },
  { title: 'site.pp.p3.t', body: 'share.revokeMeaning' },
  { title: 'site.pp.p4.t', body: 'del.body' },
  { title: 'site.facts.keys', body: 'site.q.keys.a' },
];

export type SiteIconName = 'activity' | 'sub' | 'lib' | 'ear' | 'move' | 'edit' | 'dl' | 'share' | 'prev' | 'next' | 'plus' | 'menu' | 'x' | 'arrow';

/** 注册协议、隐私说明（F04.8，原型 PROTO-001-v22 P6）：每节有几段只在这里定义；文字键为 legal.<种类>.s<节>.h / .p<段>。 */
export type LegalKind = 'terms' | 'privacy';
const LEGAL_PARAGRAPHS: Record<LegalKind, number[]> = {
  terms: [1, 1, 2, 2, 2, 1, 2, 1, 1],
  privacy: [9, 1, 3, 2, 2, 1, 2, 1, 1], // 1.1（F18.3）：第 1 节加 4 段、新增“管理员访问”、删除信息一节加 1 段
};
export function legalSections(kind: LegalKind): { id: string; title: K; paragraphs: K[] }[] {
  return LEGAL_PARAGRAPHS[kind].map((n, i) => ({
    id: `s${i + 1}`,
    title: `legal.${kind}.s${i + 1}.h` as K,
    paragraphs: Array.from({ length: n }, (_, j) => `legal.${kind}.s${i + 1}.p${j + 1}` as K),
  }));
}
