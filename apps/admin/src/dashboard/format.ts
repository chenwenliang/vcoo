/** 数据看板的显示规则（F18.8）：后端给数和“哪一种情况”的代码，这里只翻译成文字与格式。纯函数，单元测试覆盖。
 *  5 种显示（第三之二节）：none 还没记录 → “无数据”；na 算不出 / wait 还没到时间 → “—”；small 样本少（数照写，灰字）；zero → 0。 */
import type { Schemas } from '@vco/contracts';
import { fmtMoney } from '../rules';

export type Cell = Schemas['DashCell'];
export type Note = Record<string, unknown>;
type T = (key: string, vars?: Record<string, string | number>) => string;

const NA_KEY: Record<string, string> = {
  no_matured7: 'd.noMatured7', no_matured14: 'd.noMatured14', no_dl: 'd.noDl', no_inst_mature: 'd.noInstMature', no_active: 'd.noActive',
  no_gen: 'd.noGen', no_subs: 'd.noSubs', no_calls: 'd.noCalls', no_act: 'd.noAct', no_videos: 'd.noVideos', no_record_period: 'd.noRecordPeriod',
};

/** 一条说明代码 → 文字（后端 vco/domain/metrics.py 的 note_*）。 */
export function noteText(t: T, n: Note): string {
  switch (n.k) {
    case 'rec': return t('d.recNote', { d: String(n.d) });
    case 'wait_date': return t('d.waitDate', { n: Number(n.n), d: String(n.d) });
    case 'wait_range': return t('d.waitRange', { n: Number(n.n) });
    case 'small': return t(n.u === 'people' ? 'd.small' : 'd.smallTimes', { n: Number(n.n) });
    case 'na': return NA_KEY[String(n.r)] ? t(NA_KEY[String(n.r)]) : '';
    case 'need_prev': return t('d.compNeedPrev');
    default: return '';
  }
}

export const isBlank = (c: Cell) => c.st === 'none' || c.st === 'na' || c.st === 'wait';

/** 格子里的大字：没记录“无数据”，算不出 / 未满“—”，其余按格式写。 */
export function cellText(t: T, c: Cell, fmt: (v: number) => string): string {
  if (c.st === 'none') return t('d.noData');
  if (c.st === 'na' || c.st === 'wait' || c.v == null) return '—';
  return fmt(c.v);
}

export interface Fmt {
  n: (v: number) => string;
  pct: (v: number) => string;
  usd: (v: number) => string;
  cny: (v: number) => string;
  hours: (v: number) => string;
  sec: (v: number) => string;
  dur: (sec: number) => string;
}

export function makeFmt(t: T, lang: string, usdToCny: number): Fmt {
  const loc = lang === 'zh' ? 'zh-CN' : 'en-US';
  return {
    n: (v) => Number(v).toLocaleString(loc),
    pct: (v) => `${v.toFixed(1)}%`,
    usd: (v) => fmtMoney(v, 'USD'),
    cny: (v) => fmtMoney(v * usdToCny, 'CNY'),
    hours: (v) => t('d.hours', { n: v.toFixed(1) }),
    sec: (v) => t('d.sec', { n: v.toFixed(1) }),
    // 时长：不到 1 小时按分钟写，免得写成“0.0 小时”
    dur: (s) => (s < 3600 ? t('d.minutes', { n: Math.round(s / 60) }) : t('d.hours', { n: (s / 3600).toFixed(s < 36000 ? 1 : 0) })),
  };
}

const RATES = new Set(['M4', 'M5', 'M6', 'M7', 'M12', 'M13', 'M14', 'M22', 'M23', 'M24', 'M26', 'M29']);

/** 每个指标的数怎么写（与原型 fmtFor 相同）。 */
export function metricFmt(id: string, f: Fmt): (v: number) => string {
  if (RATES.has(id)) return f.pct;
  switch (id) {
    case 'M9': return f.hours;
    case 'M10': return (v) => f.n(Number(v.toFixed(1)));
    case 'M19': return f.dur;
    case 'M25': return f.sec;
    case 'M27': return f.usd;
    case 'M28': return (v) => `$${v.toFixed(3)}`;
    case 'M32': return (v) => v.toFixed(2);
    default: return f.n;
  }
}

/** 纵轴写上单位（比例 %、时长、金额）。 */
export function axisFmt(id: string, f: Fmt, t: T): ((v: number) => string) | undefined {
  if (RATES.has(id)) return (v) => `${Math.round(v * 10) / 10}%`;
  if (id === 'M19') return f.dur;
  if (id === 'M9') return (v) => t('d.hours', { n: Math.round(v * 10) / 10 });
  if (id === 'M25') return (v) => t('d.sec', { n: Math.round(v * 10) / 10 });
  if (id === 'M27') return (v) => `$${v.toFixed(v < 10 ? 2 : 0)}`;
  if (id === 'M28') return (v) => `$${v.toFixed(2)}`;
  return undefined;
}

/** 升降：▲ / ▼ 百分比，持平；变化方向不好（如失败率上升）时加下划线；不比较时为 null（显示“—”）。 */
export function deltaParts(d: Cell['delta'], upGood = true): { text: string; bad: boolean } | null {
  if (!d) return null;
  if (d.dir === 'flat') return { text: 'flat', bad: false };
  const up = d.dir === 'up';
  return { text: `${up ? '▲' : '▼'} ${Number(d.pct).toFixed(0)}%`, bad: up !== upGood };
}

/** 维度取值的名称（地区用浏览器自带的国家名）。 */
export function regionName(code: string, lang: string, t: T): string {
  if (!code || code === 'ZZ' || code === '—') return t('d.unknown');
  try {
    return new Intl.DisplayNames([lang === 'zh' ? 'zh-Hans' : 'en'], { type: 'region' }).of(code) ?? code;
  } catch {
    return code;
  }
}

export function langName(code: string, t: T): string {
  const k = `d.lang.${code}`;
  const s = t(k);
  return s === k ? code : s;
}

export function pairName(p: string, t: T): string {
  return p.split('>').map((x) => langName(x, t)).join(' → ');
}

export function valName(dim: string, v: string, lang: string, t: T, rec?: string): string {
  if (v === '__other') return t('d.other');
  if (v === '—' || v === 'ZZ' || v == null) return t('d.unknown');
  switch (dim) {
    case 'country': return regionName(v, lang, t);
    case 'ui': return langName(v, t);
    case 'channel': return v === 'direct' ? t('d.channel.direct') : v;
    case 'entry': return t(`d.entry.${v}`);
    case 'pair': case 'upair': return pairName(v, t);
    case 'platform': return t(`d.plat.${v}`);
    case 'source': return t(`d.src.${v}`);
    case 'newold': return t(`d.newold.${v}`);
    case 'reason': return v === 'unrecorded' ? t('d.reason.unrecorded', { d: rec ?? '' }) : t(`d.reason.${v}`);
    case 'kind': return t(`d.load.${v}`);
    case 'stage': return t(`d.stage.${v}`);
    case 'comp': return t(`d.comp.${v}`);
    case 'done': return t(`d.done.${v}`);
    case 'versions': return v === '4' ? t('d.versions4') : t('d.versions', { n: v });
    default: return v;
  }
}

export const DIM_LABEL: Record<string, string> = {
  country: 'd.country', ui: 'd.uiLang', channel: 'd.channel', entry: 'd.entry', browser: 'd.browserLang', version: 'd.version', pair: 'd.pair', upair: 'd.upair',
  platform: 'd.platform', source: 'd.colSource', model: 'd.colModel', provider: 'd.provider', newold: 'd.newold', reason: 'd.reason', kind: 'd.loadKind',
  stage: 'd.stage', comp: 'd.compKind', done: 'd.doneKind', versions: 'd.versionsKind',
};

/** 详情页地址里的条件（第十节 10.1）。 */
export const DETAIL_KEYS = ['from', 'to', 'gran', 'country', 'pair', 'platform', 'source', 'model', 'channel', 'entry', 'dim', 'val', 'tab', 'hl'] as const;
export function detailHref(id: string, p: Record<string, string | undefined | null>): string {
  const q = new URLSearchParams();
  for (const k of DETAIL_KEYS) if (p[k]) q.set(k, String(p[k]));
  const s = q.toString();
  return `/dashboard/${id}${s ? `?${s}` : ''}`;
}

/** 悬停与表格里一格的名称：日 = 日期；周 = 2026-10-05 – 10-11；月 = 2026-10；不满整周 / 整月加“不完整”。 */
export function bucketLabel(t: T, b: { label: string; first?: string; last?: string; incomplete?: boolean }, gran: string): string {
  const base = gran === 'week' && b.first && b.last ? t('d.weekOf', { a: b.first, b: b.last.slice(5) }) : gran === 'month' ? b.label.slice(0, 7) : b.label;
  return base + (b.incomplete ? ` · ${t('d.incomplete')}` : '');
}
