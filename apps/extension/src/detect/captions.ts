/** 说明书：docs/reference/modules.md 3.3（改这里时同步更新）。字幕内容一律当作不可信文本（后端还会再检查一次）。 */
import { isLangTag, normalizeTag, str, type CaptionTrack } from './types';

export const MAX_CUES = 10_000;
const MAX_TEXT = 1_000;

export interface RawCue {
  start_ms: number;
  end_ms: number;
  text: string;
}

export interface CaptionResult {
  ok: true;
  lang: string;
  label: string;
  kind?: 'manual' | 'auto';
  cues: RawCue[];
}
export interface CaptionError {
  ok: false;
  reason: string;
}

const base = (t: string) => t.split('-')[0].toLowerCase();

/** PLAN-004-v1-F07.2 第三节，Q2 选 1 */
export function pickTrack(tracks: CaptionTrack[], source: string, target: string, defaultLang?: string | null): string | null {
  const manual = tracks.filter((t) => t.kind === 'manual').map((t) => t.lang);
  if (!manual.length) return null;
  const match = (lang: string) => manual.find((l) => l.toLowerCase() === lang.toLowerCase()) ?? manual.find((l) => base(l) === base(lang)) ?? null;
  if (source !== 'auto') return match(source);
  const spoken = tracks.find((t) => t.kind === 'auto')?.lang;
  return (spoken && match(spoken)) || (defaultLang && manual.find((l) => l === defaultLang)) || manual.find((l) => base(l) !== base(target)) || manual[0];
}

/** ISS-085，2026-10-17 用户决定；YouTube 的自动字幕仍不用 */
export function pickAutoTrack(tracks: CaptionTrack[], source: string): string | null {
  const auto = tracks.filter((t) => t.kind === 'auto').map((t) => t.lang);
  if (!auto.length) return null;
  if (source === 'auto') return auto[0];
  return auto.find((l) => l.toLowerCase() === source.toLowerCase()) ?? auto.find((l) => base(l) === base(source)) ?? null;
}

export function humanFor(source: string, langs: string[]): boolean {
  if (source === 'auto') return langs.length > 0;
  const b = base(source);
  return langs.some((l) => l.toLowerCase() === source.toLowerCase() || base(l) === b);
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

function plain(s: string): string {
  return s
    .replace(/<[^>]*>/g, '')
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
      if (ENTITIES[e.toLowerCase()] !== undefined) return ENTITIES[e.toLowerCase()];
      const code = e.startsWith('#x') || e.startsWith('#X') ? parseInt(e.slice(2), 16) : e.startsWith('#') ? parseInt(e.slice(1), 10) : NaN;
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseJson3(text: string): RawCue[] | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  const events = (data as { events?: unknown })?.events;
  if (!Array.isArray(events)) return null;
  const out: RawCue[] = [];
  for (const e of events) {
    const ev = e as { tStartMs?: unknown; dDurationMs?: unknown; segs?: unknown; aAppend?: unknown };
    if (!Array.isArray(ev.segs) || ev.aAppend) continue;
    const start = Number(ev.tStartMs);
    const dur = Number(ev.dDurationMs);
    if (!Number.isFinite(start) || !Number.isFinite(dur) || start < 0 || dur <= 0) continue;
    const t = plain(ev.segs.map((s) => String((s as { utf8?: unknown })?.utf8 ?? '')).join(''));
    if (!t) continue;
    out.push({ start_ms: Math.round(start), end_ms: Math.round(start + dur), text: t.slice(0, MAX_TEXT) });
    if (out.length >= MAX_CUES) break;
  }
  return out;
}

export function parseSrv3(text: string): RawCue[] | null {
  if (!text.includes('<timedtext') && !text.includes('<transcript')) return null;
  const out: RawCue[] = [];
  for (const m of text.matchAll(/<p\b([^>]*)>([\s\S]*?)<\/p>/g)) {
    const start = Number(m[1].match(/\bt="(\d+)"/)?.[1]);
    const dur = Number(m[1].match(/\bd="(\d+)"/)?.[1]);
    const t = plain(m[2]);
    if (Number.isFinite(start) && Number.isFinite(dur) && dur > 0 && t) out.push({ start_ms: start, end_ms: start + dur, text: t.slice(0, MAX_TEXT) });
    if (out.length >= MAX_CUES) break;
  }
  return out;
}

function vttTime(s: string): number | null {
  const m = s.trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{3})$/);
  if (!m) return null;
  return ((Number(m[1] ?? 0) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + Number(m[4]);
}

export function parseVtt(text: string): RawCue[] {
  const out: RawCue[] = [];
  const blocks = text.replace(/\r\n?/g, '\n').split(/\n{2,}/);
  for (const b of blocks) {
    const lines = b.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const [a, rest] = lines[i].split('-->');
    const start = vttTime(a);
    const end = vttTime((rest ?? '').trim().split(/\s+/)[0] ?? '');
    if (start === null || end === null || end <= start) continue;
    const t = plain(lines.slice(i + 1).join(' '));
    if (t) out.push({ start_ms: start, end_ms: end, text: t.slice(0, MAX_TEXT) });
  }
  return out;
}

// X 自动生成字幕的标记（ISS-082，2026-10-17 真实 X 核实：NAME="ja (auto-generated)"，CHARACTERISTICS 含 twitter.auto-generated）
const X_AUTO_NAME = '(auto-generated)';
const X_AUTO_CHARACTERISTIC = 'twitter.auto-generated';

export function xTrackKind(line: string): CaptionTrack['kind'] {
  const name = line.match(/NAME="([^"]*)"/)?.[1] ?? '';
  const characteristics = (line.match(/CHARACTERISTICS="([^"]*)"/)?.[1] ?? '').split(',');
  return name.includes(X_AUTO_NAME) || characteristics.includes(X_AUTO_CHARACTERISTIC) ? 'auto' : 'manual';
}

export function subtitleTracks(master: string, masterUrl: string): { lang: string; name: string; kind: CaptionTrack['kind']; uri: string }[] {
  const out: { lang: string; name: string; kind: CaptionTrack['kind']; uri: string }[] = [];
  for (const line of master.split('\n')) {
    if (!line.startsWith('#EXT-X-MEDIA:') || !line.includes('TYPE=SUBTITLES')) continue;
    const lang = line.match(/LANGUAGE="([^"]+)"/)?.[1];
    const uri = line.match(/URI="([^"]+)"/)?.[1];
    if (!lang || !uri) continue;
    try {
      out.push({ lang, name: line.match(/NAME="([^"]+)"/)?.[1] ?? lang, kind: xTrackKind(line), uri: new URL(uri, masterUrl).href });
    } catch {
      /* 地址无效 */
    }
  }
  return out;
}

export function segmentUris(playlist: string, playlistUrl: string, max = 2000): string[] {
  const out: string[] = [];
  for (const raw of playlist.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    try {
      out.push(new URL(line, playlistUrl).href);
    } catch {
      /* 跳过 */
    }
    if (out.length >= max) break;
  }
  return out;
}

export function isXMediaUrl(u: string): boolean {
  try {
    const url = new URL(u);
    return url.protocol === 'https:' && url.hostname === 'video.twimg.com';
  } catch {
    return false;
  }
}

export function mergeCues(cues: RawCue[]): RawCue[] {
  const seen = new Set<string>();
  const out: RawCue[] = [];
  for (const c of [...cues].sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms)) {
    const k = `${c.start_ms}|${c.end_ms}|${c.text}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(c);
    if (out.length >= MAX_CUES) break;
  }
  return out;
}

export function sanitizeCaptions(raw: unknown): CaptionResult | CaptionError {
  const r = raw as Record<string, unknown> | null;
  if (!r || typeof r !== 'object') return { ok: false, reason: 'no_response' };
  if (r.ok !== true) return { ok: false, reason: str(r.reason, 40) || 'failed' };
  const lang = typeof r.lang === 'string' && isLangTag(r.lang) ? normalizeTag(r.lang) : null;
  if (!lang) return { ok: false, reason: 'bad_language' };
  const cues: RawCue[] = [];
  if (Array.isArray(r.cues)) {
    for (const c of r.cues.slice(0, MAX_CUES)) {
      const o = c as Record<string, unknown>;
      const s = Number(o?.start_ms);
      const e = Number(o?.end_ms);
      const t = typeof o?.text === 'string' ? o.text.slice(0, MAX_TEXT) : '';
      if (Number.isInteger(s) && Number.isInteger(e) && s >= 0 && e > s && t.trim()) cues.push({ start_ms: s, end_ms: e, text: t });
    }
  }
  if (!cues.length) return { ok: false, reason: 'empty' };
  // ISS-085
  return { ok: true, lang, label: str(r.label, 200), ...(r.kind === 'auto' ? { kind: 'auto' as const } : {}), cues };
}
