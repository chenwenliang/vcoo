/**
 * 获取渠道（F18.1b，PLAN-010-v1-F18.1b 第二节 5；METRICS Q4；隐私说明第 6 段）：第一次打开网站任何一页时，
 * 在本机记下从哪个网站点进来（只记域名，从本站或直接打开不记）和链接里的推广参数；之后不再改（只认第一次）。
 * 只存在这个浏览器里，不发 Cookie；注册、点下载时带上。服务器还会再检查一遍，不合格的部分不记。
 */

// 推广参数名单与长度上限：服务器 services/backend/vco/app/stats.py 也有一份（以服务器为准），改一处须同时改另一处
export const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'] as const;
const UTM_MAX = 100;
const KEY = 'vco.acquisition';

export type Acquisition = Partial<Record<'ref' | (typeof UTM_KEYS)[number], string>>;

const bare = (host: string) => host.toLowerCase().replace(/^www\./, '');

export function firstTouch(href: string, referrer: string): Acquisition {
  const out: Acquisition = {};
  let here: URL;
  try {
    here = new URL(href);
  } catch {
    return out;
  }
  try {
    const from = referrer ? new URL(referrer) : null;
    if (from && /^https?:$/.test(from.protocol) && bare(from.hostname) !== bare(here.hostname)) out.ref = bare(from.hostname);
  } catch {
    /* 来源网页地址不合格：不记 */
  }
  for (const k of UTM_KEYS) {
    const v = here.searchParams.get(k)?.trim();
    if (v && v.length <= UTM_MAX) out[k] = v;
  }
  return out;
}

/** 本机还没记过就记下这一次（直接打开、什么都没有也记一个空的，之后从别的链接进来不覆盖） */
export function rememberFirstTouch(href = location.href, referrer = document.referrer): void {
  try {
    if (localStorage.getItem(KEY) === null) localStorage.setItem(KEY, JSON.stringify(firstTouch(href, referrer)));
  } catch {
    /* 浏览器不让存：不记 */
  }
}

/** 记下的渠道；没有或读不出时为空 */
export function acquisition(): Acquisition | null {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? 'null') as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length ? (v as Acquisition) : null;
  } catch {
    return null;
  }
}

/** 安装页下载地址：先经过服务器记一次下载，再转到安装包（带上渠道） */
export function downloadHref(): string {
  const q = new URLSearchParams(Object.entries(acquisition() ?? {}).filter(([, v]) => typeof v === 'string') as [string, string][]);
  const s = q.toString();
  return `/api/v1/extension/download${s ? `?${s}` : ''}`;
}
