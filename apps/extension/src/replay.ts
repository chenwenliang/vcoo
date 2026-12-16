/**
 * 说明书：docs/reference/modules.md 3.7（改这里时同步更新）；格式见 docs/product-and-architecture.md“回看链接”。
 * 时间用 vco_t 不用 t：避免与 YouTube 自己的 #t= 冲突（ISS-040，用户 2026-10-10 选 B）。网址可由网页任意构造，只接受格式正确的编号和时间。
 */

export const VERSION_ID = /^sub_[a-z0-9]{1,40}$/;
const MAX_T_S = 48 * 3600;

export interface Replay {
  versionId: string;
  ms: number | null;
}

export function parseReplay(hash: string): Replay | 'invalid' | null {
  if (!hash || hash.length > 512) return hash.includes('vco=') ? 'invalid' : null;
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const id = params.get('vco');
  if (id === null) return null;
  if (!VERSION_ID.test(id)) return 'invalid';
  const t = params.get('vco_t');
  const ms = t !== null && /^\d{1,6}$/.test(t) && Number(t) <= MAX_T_S ? Number(t) * 1000 : null;
  return { versionId: id, ms };
}

export function stripReplay(hash: string): string {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  if (!params.has('vco')) return hash;
  params.delete('vco');
  params.delete('vco_t');
  const rest = params.toString();
  return rest ? `#${rest}` : '';
}

export function replayUrl(canonicalUrl: string, versionId: string, ms: number | null): string {
  const base = canonicalUrl.split('#')[0];
  return `${base}#vco=${versionId}${ms !== null ? `&vco_t=${Math.floor(ms / 1000)}` : ''}`;
}

export function seekLanded(currentMs: number, targetMs: number): boolean {
  return Math.abs(currentMs - targetMs) <= 3000;
}
