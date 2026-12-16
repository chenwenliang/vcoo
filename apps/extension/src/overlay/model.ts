/** 说明书：docs/reference/modules.md 3.7（改这里时同步更新）。对时规则：开始 ≤ 当前时间 + 偏移 < 结束（需求 3.3、R08）；显示例外：空着时上一句再留 1.5 秒（heldView，PLAN-039 Q2）。 */
import { isJobEnded, mergeCue, type CueEvent, type JobStatus } from '@vco/contracts';

export interface SourceCue {
  start_ms: number;
  end_ms: number;
  text: string;
}

export function sortCues<T extends { start_ms: number; end_ms: number }>(cues: Iterable<T>): T[] {
  return [...cues].sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms);
}

export function activeAt<T extends { start_ms: number; end_ms: number }>(sorted: T[], t: number): T | null {
  let lo = 0;
  let hi = sorted.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid].start_ms <= t) {
      idx = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  // 往前找仍覆盖 t 的句子（前一句可能更长）
  for (let i = idx; i >= 0 && i >= idx - 8; i--) if (sorted[i].end_ms > t) return sorted[i];
  return null;
}

export interface Seg {
  text: string;
  cur: boolean;
}

export type CueView =
  | { kind: 'none' }
  | { kind: 'translated'; source: Seg[]; target: Seg[] }
  /** 译文未到时先显示原文（F08.1 Q1 选 1） */
  | { kind: 'pending' | 'failed' | 'stopped'; source: Seg[] }
  /** F11.2，PLAN-005-v2 Q6 */
  | { kind: 'gap' };

/** 结尾 null：视频总长不知道，已处理部分之后都算 */
export type Missing = [number, number | null][];

export function inMissing(missing: Missing | undefined, t: number): boolean {
  return !!missing?.some(([a, b]) => t >= a && (b === null || t < b));
}

const FAILED_END: JobStatus[] = ['partial', 'failed'];
export const ACTIVE_STATUSES: JobStatus[] = ['running', 'awaiting_capture', 'created', 'probing'];

export function isEnded(status: JobStatus): boolean {
  return isJobEnded(status);
}

export interface SentenceIndex<T> {
  sorted: T[];
  sentenceOf(c: T): T[];
}

export function cueView(translated: SentenceIndex<CueEvent>, source: SentenceIndex<SourceCue>, status: JobStatus, videoMs: number, offsetMs: number): CueView {
  const t = videoMs + offsetMs;
  // 已有译文（规则拆行时整句可能都在第一行、其余行译文为空，也算已翻译）
  const hit = activeAt(translated.sorted, t);
  if (hit) {
    const lines = translated.sentenceOf(hit);
    return { kind: 'translated', source: lines.map((c) => ({ text: c.source_text, cur: c === hit })), target: lines.map((c) => ({ text: c.target_text, cur: c === hit })) };
  }
  const src = activeAt(source.sorted, t);
  if (!src) return { kind: 'none' };
  const seg = source.sentenceOf(src).map((c) => ({ text: c.text, cur: c === src }));
  if (status === 'cancelled') return { kind: 'stopped', source: seg };
  if (FAILED_END.includes(status) || status === 'completed') return { kind: 'failed', source: seg };
  return { kind: 'pending', source: seg };
}

// ---------------- 边看边出的延迟字幕（F07.3，需求 4.4） ----------------

export const LATE_SHOW_MS = 6_000;
export const LATE_MAX_BEHIND_MS = 15_000;
/** ISS-047：原来只显示最新一句，前一句从未出现 */
export const LATE_MIN_SHOW_MS = 2_500;

/** epoch 为 -1：用提前拿到的声音时字幕本来就按视频时间对准，不按段过滤 */
export class LateQueue {
  private q: CueEvent[] = [];
  private shownAt = 0;

  clear(): void {
    this.q = [];
    this.shownAt = 0;
  }

  arrive(c: CueEvent, t: number, epoch: number): void {
    if ((epoch >= 0 && c.epoch !== epoch) || !c.target_text || c.end_ms > t || t - c.end_ms >= LATE_MAX_BEHIND_MS) return;
    const key = c.sentence_id ?? c.cue_id;
    const i = this.q.findIndex((x) => (x.sentence_id ?? x.cue_id) === key);
    if (i >= 0) {
      if (c.end_ms > this.q[i].end_ms) this.q[i] = c; // 同一句的后一行：记最后一行
      return;
    }
    this.q.push(c);
    const head = this.shownAt ? this.q.slice(0, 1) : [];
    const rest = this.q.slice(head.length).sort((x, y) => x.start_ms - y.start_ms);
    this.q = [...head, ...rest];
  }

  /** PLAN-025-v4-S3 修订 5：预读快进中到达的字幕曾在回到原处后被当成迟到补播 */
  playhead(t: number): void {
    const head = this.q[0];
    this.q = this.q.filter((c) => c.end_ms <= t);
    if (this.q[0] !== head) this.shownAt = 0;
  }

  current(t: number, epoch: number, now: number): CueEvent | null {
    for (;;) {
      const head = this.q[0];
      this.q = this.q.filter((c) => (epoch < 0 || c.epoch === epoch) && t - c.end_ms < LATE_MAX_BEHIND_MS);
      if (this.q[0] !== head) this.shownAt = 0;
      const c = this.q[0];
      if (!c) return null;
      if (!this.shownAt) this.shownAt = now;
      if (now - this.shownAt >= (this.q.length > 1 ? LATE_MIN_SHOW_MS : LATE_SHOW_MS)) {
        this.q.shift();
        this.shownAt = 0;
        continue;
      }
      return c;
    }
  }
}

export class CueStore implements SentenceIndex<CueEvent> {
  private map = new Map<string, CueEvent>();
  private bySentence = new Map<string, CueEvent[]>();
  sorted: CueEvent[] = [];

  reset(cues: CueEvent[]): void {
    this.map.clear();
    for (const c of cues) mergeCue(this.map, c);
    this.rebuild();
  }

  merge(c: CueEvent): boolean {
    if (!mergeCue(this.map, c)) return false;
    this.rebuild();
    return true;
  }

  sentenceOf(c: CueEvent): CueEvent[] {
    return (c.sentence_id && this.bySentence.get(c.sentence_id)) || [c];
  }

  private rebuild(): void {
    this.sorted = sortCues(this.map.values());
    this.bySentence.clear();
    for (const c of this.sorted) {
      if (!c.sentence_id) continue;
      const list = this.bySentence.get(c.sentence_id);
      if (list) list.push(c);
      else this.bySentence.set(c.sentence_id, [c]);
    }
  }
}

// ---------------- 原文合句：与后端 vco/domain/translation.py group_sentences 的规则相同（改一处要同时改另一处） ----------------

const TERMINAL = /[.!?。！？…‼⁇]["'”’」』)\]）】]*$/;
const CLAUSE = /[,;:，；：、]["'”’」』)\]）】]*$/;
export const MAX_SENTENCE_CUES = 4;
export const MAX_SENTENCE_MS = 15_000; // 软上限：超过后在逗号处断开（ISS-033）
export const HARD_SENTENCE_MS = 25_000; // 硬上限（行数仍最多 4 行；PLAN-004-v1-ISS-033）
export const MIN_PAUSE_MS = 300;
export const MAX_GAP_MS = 1_500;

function hardCut(cur: SourceCue[]): number {
  for (let i = cur.length - 1; i > 0; i--) if (CLAUSE.test(cur[i - 1].text)) return i;
  let gap = 0;
  let at = cur.length;
  for (let i = 1; i < cur.length; i++) {
    const g = cur[i].start_ms - cur[i - 1].end_ms;
    if (g > gap || (g === gap && i > at)) [gap, at] = [g, i];
  }
  return gap >= MIN_PAUSE_MS ? at : cur.length;
}

export function groupSentences<T extends SourceCue>(sorted: T[]): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  for (const c of sorted) {
    const last = cur[cur.length - 1];
    if (last) {
      const soft = cur.length >= MAX_SENTENCE_CUES || c.end_ms - cur[0].start_ms > MAX_SENTENCE_MS;
      const hard = cur.length >= MAX_SENTENCE_CUES || c.end_ms - cur[0].start_ms > HARD_SENTENCE_MS;
      if (TERMINAL.test(last.text) || c.start_ms - last.end_ms > MAX_GAP_MS || (soft && CLAUSE.test(last.text))) {
        out.push(cur);
        cur = [];
      } else if (hard) {
        const k = hardCut(cur);
        out.push(cur.slice(0, k));
        cur = cur.slice(k);
      }
    }
    cur.push(c);
  }
  if (cur.length) out.push(cur);
  return out;
}

export class SourceIndex implements SentenceIndex<SourceCue> {
  sorted: SourceCue[];
  private group = new Map<SourceCue, SourceCue[]>();
  constructor(cues: SourceCue[]) {
    this.sorted = sortCues(cues);
    for (const g of groupSentences(this.sorted)) for (const c of g) this.group.set(c, g);
  }
  sentenceOf(c: SourceCue): SourceCue[] {
    return this.group.get(c) ?? [c];
  }
}

// 中日文字及全角标点：整句拼接时，相邻两行在这些字符处直接相连，不加空格（韩文按空格分词，不在内，PLAN-015-v1-C3）
const CJK = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]/;

// 中文、英文都用的标点（弯引号、破折号、省略号）：本身不算中日韩文字，按两侧最近的文字判断（ISS-036 ②）
const SHARED_PUNCT = /[\u2018\u2019\u201c\u201d\u2014\u2026]/;

function nearestChar(s: string, fromEnd: boolean): string {
  const chars = Array.from(s);
  if (fromEnd) chars.reverse();
  return chars.find((c) => !SHARED_PUNCT.test(c) && !/\s/.test(c)) ?? '';
}

export function needsSpace(prev: string, next: string): boolean {
  const a = prev.trimEnd().slice(-1);
  const b = next.trimStart().slice(0, 1);
  if (!a || !b) return false;
  if (CJK.test(a) && CJK.test(b)) return false;
  if (SHARED_PUNCT.test(a) || SHARED_PUNCT.test(b)) {
    const x = nearestChar(prev, true);
    const y = nearestChar(next, false);
    if (x && y && CJK.test(x) && CJK.test(y)) return false;
  }
  return true;
}

// ---------------- 样式（原型：字号 14–30，宽度 50–100%，背景不透明度 65–100%，偏移 ±10 秒） ----------------

export interface OverlayStyle {
  size: number;
  width: number;
  opacity: number;
  offsetMs: number;
}

export const DEFAULT_STYLE: OverlayStyle = { size: 19, width: 100, opacity: 100, offsetMs: 0 };
export const LIMITS = { size: [14, 30], width: [50, 100], opacity: [65, 100], offsetMs: [-10_000, 10_000] } as const;

const clampNum = (v: unknown, [lo, hi]: readonly [number, number], dflt: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : dflt);

export function sanitizeStyle(s: Partial<OverlayStyle> | null | undefined): OverlayStyle {
  return {
    size: clampNum(s?.size, LIMITS.size, DEFAULT_STYLE.size),
    width: clampNum(s?.width, LIMITS.width, DEFAULT_STYLE.width),
    opacity: clampNum(s?.opacity, LIMITS.opacity, DEFAULT_STYLE.opacity),
    offsetMs: clampNum(s?.offsetMs, LIMITS.offsetMs, DEFAULT_STYLE.offsetMs),
  };
}

export interface AccountStyle {
  font_scale?: number;
  width_pct?: number;
  opacity_pct?: number;
  offset_ms?: number;
}

export function fromAccount(a: AccountStyle | null | undefined): OverlayStyle {
  if (!a) return { ...DEFAULT_STYLE };
  return sanitizeStyle({ size: a.font_scale !== undefined ? a.font_scale * DEFAULT_STYLE.size : undefined, width: a.width_pct, opacity: a.opacity_pct, offsetMs: a.offset_ms });
}

export function toAccount(s: OverlayStyle): Required<AccountStyle> {
  const v = sanitizeStyle(s);
  return { font_scale: Math.round((v.size / DEFAULT_STYLE.size) * 1000) / 1000, width_pct: v.width, opacity_pct: v.opacity, offset_ms: v.offsetMs };
}

export function parseOffset(text: string): number | null {
  const n = Number(text.trim());
  if (!text.trim() || !Number.isFinite(n) || Math.abs(n) > 10) return null;
  return Math.round(n * 1000);
}

// ---------------- 位置（Q2 选 1） ----------------

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export const MARGIN = 8;

export function overlayWidth(player: Rect, widthPct: number, viewportW: number): number {
  return Math.round(Math.max(Math.min(280, viewportW - 2 * MARGIN), Math.min(player.width * (widthPct / 100), viewportW - 2 * MARGIN)));
}

/** ISS-030 选 B */
export const X_CONTROLS_PX = 64;

export function defaultPosition(player: Rect, size: { width: number; height: number }, viewport: { width: number; height: number }, controlsPx = 0): { x: number; y: number } {
  const x = player.left + (player.width - size.width) / 2;
  let y = player.top + player.height + MARGIN;
  if (y + size.height > viewport.height - MARGIN) {
    const playerBottom = player.top + player.height;
    // 播放器底部在窗口内：控制条看得见，让出控制条；底部已在窗口外：控制条也看不见，不用让
    const visibleBottom = playerBottom <= viewport.height ? playerBottom - controlsPx : viewport.height;
    y = visibleBottom - size.height - MARGIN;
  }
  return clampPosition({ x, y }, size, viewport);
}

export function clampPosition(p: { x: number; y: number }, size: { width: number; height: number }, viewport: { width: number; height: number }): { x: number; y: number } {
  const maxX = Math.max(MARGIN, viewport.width - size.width - MARGIN);
  const maxY = Math.max(MARGIN, viewport.height - size.height - MARGIN);
  return { x: Math.round(Math.min(maxX, Math.max(MARGIN, p.x))), y: Math.round(Math.min(maxY, Math.max(MARGIN, p.y))) };
}

// ---------------- 专注模式（F08.1-v2 第八节） ----------------

export const FOCUS_MAX_WIDTH = 560;
/** 网站顶部常有固定栏 */
export const FOCUS_TOP_GAP = 64;

export function focusWidth(player: Rect, viewportW: number): number {
  return Math.round(Math.min(viewportW - 2 * MARGIN, Math.max(player.width, FOCUS_MAX_WIDTH)));
}

export function focusPosition(player: Rect, size: { width: number }, viewportW: number): { x: number; y: number } {
  const x = Math.min(Math.max(MARGIN, player.left + (player.width - size.width) / 2), Math.max(MARGIN, viewportW - size.width - MARGIN));
  return { x: Math.round(x), y: Math.round(player.top + player.height + MARGIN) };
}

/** ISS-036 ⑤，用户 2026-10-18 选“只在变高露不全时补滚一次” */
export const USER_SCROLL_QUIET_MS = 3000;

export function focusGrowDelta(prevHeight: number | null, top: number, height: number, viewportH: number, userIdleMs: number): number {
  if (prevHeight === null || height <= prevHeight || userIdleMs < USER_SCROLL_QUIET_MS) return 0;
  if (top < 0 || top >= viewportH) return 0;
  const over = top + height + MARGIN - viewportH;
  if (over <= 1) return 0;
  return Math.max(0, Math.min(over, top - FOCUS_TOP_GAP));
}

/** ISS-035 选 A */
export function playerOnScreen(player: Rect, viewport: { width: number; height: number }): boolean {
  return player.width > 0 && player.height > 0 && player.top + player.height > 0 && player.top < viewport.height && player.left + player.width > 0 && player.left < viewport.width;
}

export function focusScrollDelta(player: Rect, overlayHeight: number, viewportH: number, topGap = FOCUS_TOP_GAP): number {
  const bottomOverflow = player.top + player.height + MARGIN + overlayHeight + MARGIN - viewportH;
  const need = player.height + MARGIN + overlayHeight + MARGIN;
  if (need <= viewportH - topGap) return bottomOverflow > 0 ? bottomOverflow : Math.min(0, player.top - topGap);
  return bottomOverflow;
}

// ---------------- 固定高度、拉手、换句只换文字（PLAN-039，ISS-241，原型 PROTO-001-v28） ----------------

/** 浮窗文字的尺寸：view.ts 的样式由这几个数生成，算高度和显示用同一份 */
export const TEXT = { sourcePx: 14, sourceLineHeight: 1.6, sourceGapPx: 6, targetLineHeight: 1.75, footerPx: 11, footerLineHeight: 1.6 } as const;
/** Q2 A。和合句的 MAX_GAP_MS 数值相同、规则不同，各写各的 */
export const HOLD_GAP_MS = 1_500;
/** Q3 A：缩字最小，和字号设置的最小值一样 */
export const MIN_FONT = LIMITS.size[0];
export const MAX_HEIGHT_RATIO = 0.5;
/** Q1 A：原文 2 行 + 译文 2 行 */
export const DEFAULT_LINES = 2;
export const KEY_STEP_PX = 10;
/** 量出来的高度有小数，差半个像素以内算放得下 */
export const FIT_SLACK_PX = 0.5;

/** px：拉的高度；size：拉的时候的译文字号（Q5 按比例换算用，修订 1） */
export interface SavedHeight {
  px: number;
  size: number;
}
export type HeightMode = 'bi' | 'tgt';
export type SavedHeights = Partial<Record<HeightMode, SavedHeight>>;

export const heightMode = (bilingual: boolean): HeightMode => (bilingual ? 'bi' : 'tgt');

/** lines 行译文（双语时再加 lines 行原文）的文字区高度 */
export function textHeight(size: number, bilingual: boolean, lines: number): number {
  const source = bilingual ? lines * TEXT.sourcePx * TEXT.sourceLineHeight + TEXT.sourceGapPx : 0;
  return source + lines * size * TEXT.targetLineHeight;
}

/** frame：头尾（标题行、底栏一行、内边距）的高度，按实际量的 */
export const defaultHeight = (frame: number, size: number, bilingual: boolean): number => frame + textHeight(size, bilingual, DEFAULT_LINES);
export const minHeight = (frame: number, size: number, bilingual: boolean): number => frame + textHeight(size, bilingual, 1);
/** room：固定的那条边到窗口边缘还有多少地方 */
export const maxHeight = (viewportH: number, room: number): number => Math.min(viewportH * MAX_HEIGHT_RATIO, room);
/** 不超出窗口优先：窗口比“最矮”还矮时可以更矮（修订 1） */
export const clampHeight = (h: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, h));
/** Q5 A：头尾不变，文字区按新旧字号等比例 */
export const scaledHeight = (saved: SavedHeight, frame: number, size: number): number => frame + (saved.px - frame) * (size / saved.size);

/** Q3 A：need(字号) 是这个字号下字幕要的高度。先缩译文字号（每次 1，最小 MIN_FONT）；还放不下，extra 是这一句要临时变高多少 */
export function fitFont(avail: number, need: (size: number) => number, size: number): { size: number; extra: number } {
  for (let s = size; s >= MIN_FONT; s--) if (need(s) <= avail + FIT_SLACK_PX) return { size: s, extra: 0 };
  return { size: MIN_FONT, extra: need(MIN_FONT) - avail };
}

/** 本机存的值读出来不对（坏了、旧版本、别人改过）：那一种不用，用默认高度 */
export function sanitizeHeights(raw: unknown): SavedHeights {
  const out: SavedHeights = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const m of ['bi', 'tgt'] as const) {
    const v = (raw as Record<string, unknown>)[m] as Partial<SavedHeight> | null | undefined;
    const px = v?.px;
    const size = v?.size;
    if (typeof px === 'number' && Number.isFinite(px) && px > 0 && typeof size === 'number' && Number.isFinite(size) && size >= LIMITS.size[0] && size <= LIMITS.size[1]) out[m] = { px, size };
  }
  return out;
}

/** 结束不超过 HOLD_GAP_MS 的行里结束最晚的那一行（往前看的范围和 activeAt 一样） */
function endedAt<T extends { start_ms: number; end_ms: number }>(sorted: T[], t: number): T | null {
  let lo = 0;
  let hi = sorted.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid].start_ms <= t) {
      idx = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  let best: T | null = null;
  for (let i = idx; i >= 0 && i >= idx - 8; i--) {
    const c = sorted[i];
    if (c.end_ms <= t && t - c.end_ms < HOLD_GAP_MS && (!best || c.end_ms > best.end_ms)) best = c;
  }
  return best;
}

/**
 * Q2 A：再留的上一句。只看时间（拖到空隙里也按同一规则）；显示和 cueView 对那一行的显示相同。
 * 只在显示时、浮窗本来要空着时用，是“开始 ≤ 时间 < 结束”的显示例外；cueView、看字幕时长不变（设计预审高-1、中-1）。
 */
export function heldView(translated: SentenceIndex<CueEvent>, source: SentenceIndex<SourceCue>, status: JobStatus, videoMs: number, offsetMs: number): CueView {
  const t = videoMs + offsetMs;
  const hit = endedAt(translated.sorted, t);
  const src = endedAt(source.sorted, t);
  if (hit && (!src || hit.end_ms >= src.end_ms)) {
    const lines = translated.sentenceOf(hit);
    return { kind: 'translated', source: lines.map((c) => ({ text: c.source_text, cur: c === hit })), target: lines.map((c) => ({ text: c.target_text, cur: c === hit })) };
  }
  if (!src) return { kind: 'none' };
  const seg = source.sentenceOf(src).map((c) => ({ text: c.text, cur: c === src }));
  if (status === 'cancelled') return { kind: 'stopped', source: seg };
  if (FAILED_END.includes(status) || status === 'completed') return { kind: 'failed', source: seg };
  return { kind: 'pending', source: seg };
}

export function toRatio(p: { x: number; y: number }, viewport: { width: number; height: number }): { rx: number; ry: number } {
  return { rx: viewport.width > 0 ? p.x / viewport.width : 0, ry: viewport.height > 0 ? p.y / viewport.height : 0 };
}

export function fromRatio(r: { rx: number; ry: number }, viewport: { width: number; height: number }): { x: number; y: number } {
  return { x: r.rx * viewport.width, y: r.ry * viewport.height };
}

// ---------------- 状态行 ----------------

export function savedStatusKey(saved: { partial: boolean; shared?: boolean }): string {
  if (saved.shared) return saved.partial ? 'overlay.status.sharedPartial' : 'overlay.status.shared';
  return saved.partial ? 'overlay.status.savedPartial' : 'overlay.status.completed';
}

export function statusKey(status: JobStatus): string {
  switch (status) {
    case 'running':
      return 'overlay.status.running';
    case 'completed':
      return 'overlay.status.completed';
    case 'partial':
      return 'overlay.status.partial';
    case 'blocked_configuration':
      return 'overlay.status.blocked';
    case 'cancelled':
      return 'overlay.status.cancelled';
    case 'failed':
      return 'overlay.status.failed';
    default:
      return 'overlay.status.preparing';
  }
}

export function timeText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** C4 R-P2-20：YouTube 站内换视频时网址先变、视频元素还是同一个，约 1 秒后才重新认视频 */
export const offVideo = (pageKey: string | null, key: string | null): boolean => pageKey !== null && key !== null && pageKey !== key;

export class Throttle {
  private last = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  constructor(
    private intervalMs: number,
    private fn: () => void,
    private now: () => number = Date.now,
  ) {}
  call(): void {
    const wait = this.last + this.intervalMs - this.now();
    if (wait <= 0) {
      this.last = this.now();
      this.fn();
      return;
    }
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.last = this.now();
      this.fn();
    }, wait);
  }
  cancel(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
