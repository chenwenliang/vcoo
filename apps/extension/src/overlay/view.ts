/** 说明书：docs/reference/modules.md 3.7（改这里时同步更新）。结构和样式与原型 PROTO-001-v5、v6 相同；字幕一律按纯文字显示。 */
import { translate, type UiLang } from '@vco/i18n';
import { DEFAULT_STYLE, fitFont, LIMITS, needsSpace, parseOffset, TEXT, timeText, type CueView, type OverlayStyle, type Rect, type Seg } from './model';

const ICONS: Record<string, string> = {
  settings: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8 M9 3h6l1 3 3 1 2 5-2 5-3 1-1 3H9l-1-3-3-1-2-5 2-5 3-1z',
  close: 'm6 6 12 12M18 6 6 18',
};

// 四色：白 #fff、墨 #141414、灰 #707070、黄 #FFD400；无阴影、无渐变。例外：浮窗整句中非当前部分用浅灰 #A0A0A0（2026-10-10 用户选 B）
const CSS = `
:host{all:initial}
*{box-sizing:border-box}
.layer{position:fixed;inset:0;pointer-events:none;z-index:2147483647;font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans","Noto Sans CJK SC",sans-serif;font-size:14px;line-height:1.6;-webkit-font-smoothing:antialiased}
.overlay{position:absolute;pointer-events:auto;color:#fff;padding:12px 18px 14px;max-width:100%;border-radius:14px;display:flex;flex-direction:column}
.overlay[hidden],.modal-wrap[hidden]{display:none}
.overlay-head{display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:11px;margin-bottom:10px;flex:none}
.drag-handle{all:unset;cursor:move;color:#fff;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;touch-action:none}
.drag-handle:focus-visible,button:focus-visible,input:focus-visible{outline:2px solid #FFD400;outline-offset:2px}
.row{display:flex;align-items:center;gap:3px;flex-shrink:0}
.btn{all:unset;display:inline-flex;align-items:center;justify-content:center;min-height:32px;padding:4px 14px;font-size:12px;border:1px solid transparent;border-radius:999px;cursor:pointer;white-space:nowrap;text-decoration:underline;text-underline-offset:3px;color:#fff}
.btn:hover{background:#FFD400;color:#141414;border-color:#FFD400}
.icon-btn{all:unset;display:inline-grid;place-items:center;width:34px;height:34px;border-radius:50%;cursor:pointer;color:#fff}
.icon-btn:hover{background:#FFD400;color:#141414}
.icon-btn svg{width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}
.body{display:flex;flex-direction:column;flex:1 1 auto;min-height:0;overflow:hidden}
.source{margin:0 0 ${TEXT.sourceGapPx}px;font-size:${TEXT.sourcePx}px;line-height:${TEXT.sourceLineHeight};overflow-wrap:anywhere;flex:none}
.target{margin:0;line-height:${TEXT.targetLineHeight};overflow-wrap:anywhere;flex:none}
.target mark{background:#FFD400;color:#141414;padding:1px 6px;border-radius:4px;-webkit-box-decoration-break:clone;box-decoration-break:clone}
.seg{color:#A0A0A0}
.source .seg.cur{color:#fff}
.target.original .seg,.target.original .seg.cur{color:#A0A0A0}
.btn.focus-btn[aria-pressed=true]{background:#FFD400;color:#141414;border-color:#FFD400;text-decoration:none}
.sim{margin-left:7px;background:#FFD400;color:#141414;border-radius:999px;padding:1px 7px;font-weight:600}
.sim[hidden]{display:none}
.mask{position:fixed;pointer-events:auto;cursor:default}
.cover{position:fixed;pointer-events:auto;overflow:hidden;background:#000;cursor:default}
.cover.dark{background:rgba(20,20,20,.7)}
.cover canvas{position:absolute;inset:0;width:100%;height:100%;object-fit:contain}
.cover-label{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);display:flex;align-items:center;gap:9px;color:#fff;background:rgba(0,0,0,.55);padding:8px 16px;border-radius:10px;font-size:15px;white-space:nowrap}
.cover-spin{width:14px;height:14px;border:2px solid rgba(255,255,255,.35);border-top-color:#fff;border-radius:50%;animation:vco-spin .8s linear infinite}
@keyframes vco-spin{to{transform:rotate(360deg)}}
.mask-look{position:fixed;pointer-events:none;box-shadow:0 0 0 200vmax rgba(20,20,20,.82)}
.mask[hidden],.mask-look[hidden]{display:none}
.overlay-footer{display:flex;justify-content:space-between;gap:10px;margin-top:10px;font-size:${TEXT.footerPx}px;line-height:${TEXT.footerLineHeight};flex:none}
.resize{all:unset;position:absolute;left:50%;bottom:-10px;width:56px;height:24px;margin-left:-28px;display:grid;place-items:center;cursor:ns-resize;touch-action:none;border-radius:6px}
.resize.top{bottom:auto;top:-10px}
.resize::before{content:"";width:36px;height:4px;border-radius:2px;background:#707070}
.resize:hover::before,.resize.dragging::before,.resize:focus-visible::before{background:#FFD400}
.overlay-footer .strong{background:#FFD400;color:#141414;padding:0 4px}
.modal-wrap{position:fixed;inset:0;display:grid;place-items:center;pointer-events:auto;background:rgba(20,20,20,.55)}
.modal{width:min(420px,calc(100vw - 32px));background:#fff;color:#141414;border:1px solid #707070;border-radius:14px;padding:20px 22px}
.modal h2{margin:0 0 10px;font-size:18px;font-weight:600}
.modal p{margin:0 0 12px;font-size:13px}
.field{display:flex;flex-direction:column;gap:6px;margin:0 0 14px;font-size:13px;font-weight:500}
.field small{color:#707070;font-weight:400}
.field input[type=range]{accent-color:#141414;width:100%}
.field input[type=number]{border:1px solid #707070;border-radius:8px;padding:8px 10px;font:inherit;color:#141414;background:#fff}
.error{color:#141414;background:#FFD400;border-radius:8px;padding:6px 10px;font-size:12px;margin:0 0 12px}
.error:empty{display:none}
.modal-foot{display:flex;justify-content:flex-end;gap:8px}
.modal .btn{color:#141414;border-color:#141414;text-decoration:none;min-height:36px;padding:6px 16px;font-size:13px}
.modal .btn.primary{background:#FFD400;border-color:#FFD400;font-weight:600}
.modal .btn:hover{background:#FFD400}
`;

/** 文字变了才写（同样的文字重写也会换掉文字节点，读屏软件可能再读一遍） */
const setText = (el: HTMLElement, text: string): void => {
  if (el.textContent !== text) el.textContent = text;
};

const h = <K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, attrs: Record<string, string> = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] => {
  const el = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const k of kids) el.append(k);
  return el;
};

function icon(doc: Document, name: string): SVGSVGElement {
  const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const p = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', ICONS[name]);
  svg.append(p);
  return svg;
}

export interface ViewHandlers {
  onBilingual(): void;
  onFocus(): void;
  onClose(): void;
  onSaveStyle(style: OverlayStyle): void;
  onResetStyle(): void;
  /** 拖动或方向键移动结束（视口坐标） */
  onMoved(pos: { x: number; y: number }): void;
  /** 拖动中（视口坐标），由控制器限制在可见区域后返回实际位置 */
  clamp(pos: { x: number; y: number }): { x: number; y: number };
  /** 拉手：按下 / 拖动中 / 松开或被打断（视口纵坐标） */
  onResize(phase: 'start' | 'move' | 'end', clientY: number): void;
  /** 拉手上的方向键：-1 上、1 下 */
  onResizeKey(dir: -1 | 1): void;
}

/** 头尾高度：actual 按底栏现在的行数，base 按底栏一行（默认高度用 base，底栏换行时总高度不变、字幕区变小） */
export interface Frame {
  actual: number;
  base: number;
}

export interface ViewState {
  lang: UiLang;
  status: string;
  cue: CueView;
  bilingual: boolean;
  style: OverlayStyle;
  paused: boolean;
  timeMs: number;
  language: string;
  footerNote: string | null;
  focus: boolean;
  /** ISS-031 ⑤ */
  simulated: boolean;
  footerStrong?: boolean;
}

export class OverlayView {
  readonly host: HTMLElement;
  private root: ShadowRoot;
  private box: HTMLElement;
  private handle: HTMLButtonElement;
  private statusEl: HTMLElement;
  private simEl: HTMLElement;
  private bilingualBtn: HTMLButtonElement;
  private focusBtn: HTMLButtonElement;
  private masks: HTMLElement[];
  private maskLook: HTMLElement;
  dragEnabled = true;
  private styleBtn: HTMLButtonElement;
  private closeBtn: HTMLButtonElement;
  private sourceEl: HTMLElement;
  private targetEl: HTMLElement;
  private headEl: HTMLElement;
  private bodyEl: HTMLElement;
  private footEl: HTMLElement;
  private resizeBtn: HTMLButtonElement;
  private resizing = false;
  /** 量一次就记住：播放时每一帧都会定位两次，每帧只比编号和几个数（第三节第 4 条；性能对比后改，不再每帧拼文字） */
  private frameMemo: { rev: number; width: string; v: Frame } | null = null;
  private fitMemo: { rev: number; width: string; height: number; want: number; frame: number; size: number; extra: number } | null = null;
  /** 字幕内容变了加 1 */
  private contentRev = 0;
  /** 标题行、底栏文字或界面语言变了加 1（头尾高度可能变） */
  private frameRev = 0;
  private targetEmpty = true;
  private boxHeight = -1;
  private handleTop = false;
  private fontPx = 0;
  private revealed = false;
  private footLeft: HTMLElement;
  private footRight: HTMLElement;
  private modal: HTMLElement;
  private cover: HTMLElement;
  private coverCanvas: HTMLCanvasElement;
  private coverText: HTMLElement;
  private last: ViewState | null = null;
  /** 没变就不重建：播放中每一帧都会调用 render（C4 R-P2-22） */
  private shownCue = '';
  private drag: { dx: number; dy: number } | null = null;
  private pos = { x: 0, y: 0 };

  constructor(
    private doc: Document,
    private on: ViewHandlers,
  ) {
    this.host = h(doc, 'div'); // 外壳不带任何固定可识别的属性（S2b，N4）
    this.root = this.host.attachShadow({ mode: 'closed' });
    const style = h(doc, 'style');
    style.textContent = CSS;
    this.statusEl = h(doc, 'span', { class: 'status', style: 'margin-left:7px' });
    this.simEl = h(doc, 'span', { class: 'sim', hidden: '' });
    this.handle = h(doc, 'button', { class: 'drag-handle', type: 'button' }, '⠿  VCO', this.simEl, this.statusEl);
    this.bilingualBtn = h(doc, 'button', { class: 'btn', type: 'button' });
    this.focusBtn = h(doc, 'button', { class: 'btn focus-btn', type: 'button' });
    // 专注模式蒙版：四块透明区域拦下点击（点暗处无反应、点不到下面的页面；滚轮仍可滚动页面），变暗效果由与视频同样圆角的露出框外扩实现
    this.masks = [0, 1, 2, 3].map(() => h(doc, 'div', { class: 'mask', hidden: '', 'aria-hidden': 'true' }));
    this.maskLook = h(doc, 'div', { class: 'mask-look', hidden: '', 'aria-hidden': 'true' });
    this.styleBtn = h(doc, 'button', { class: 'icon-btn', type: 'button' }, icon(doc, 'settings'));
    this.closeBtn = h(doc, 'button', { class: 'icon-btn', type: 'button' }, icon(doc, 'close'));
    this.sourceEl = h(doc, 'p', { class: 'source', dir: 'auto', translate: 'no' });
    this.targetEl = h(doc, 'p', { class: 'target', dir: 'auto', translate: 'no' });
    // 只朗读左边的说明（跟随播放、已暂停、连接中断等）；右边的时间每秒变，不朗读（C4，R-P2-22）
    this.footLeft = h(doc, 'span', { 'aria-live': 'polite' });
    this.footRight = h(doc, 'span');
    this.headEl = h(doc, 'div', { class: 'overlay-head' }, this.handle, h(doc, 'div', { class: 'row' }, this.focusBtn, this.bilingualBtn, this.styleBtn, this.closeBtn));
    this.bodyEl = h(doc, 'div', { class: 'body' }, this.sourceEl, this.targetEl);
    this.footEl = h(doc, 'div', { class: 'overlay-footer' }, this.footLeft, this.footRight);
    this.resizeBtn = h(doc, 'button', { class: 'resize', type: 'button' });
    this.box = h(doc, 'section', { class: 'overlay', role: 'region', hidden: '' }, this.headEl, this.bodyEl, this.footEl, this.resizeBtn);
    this.modal = h(doc, 'div', { class: 'modal-wrap', hidden: '' });
    this.coverCanvas = h(doc, 'canvas') as HTMLCanvasElement;
    this.coverText = h(doc, 'span');
    this.cover = h(doc, 'div', { class: 'cover', hidden: '', 'aria-live': 'polite' }, this.coverCanvas, h(doc, 'div', { class: 'cover-label' }, h(doc, 'span', { class: 'cover-spin', 'aria-hidden': 'true' }), this.coverText));
    this.root.append(style, h(doc, 'div', { class: 'layer' }, ...this.masks, this.maskLook, this.cover, this.box, this.modal));
    this.bilingualBtn.addEventListener('click', () => this.on.onBilingual());
    this.focusBtn.addEventListener('click', () => this.on.onFocus());
    this.closeBtn.addEventListener('click', () => this.on.onClose());
    this.styleBtn.addEventListener('click', () => this.openStyle());
    this.bindDrag();
    this.bindResize();
  }

  private t(key: string, vars?: Record<string, string | number>): string {
    return translate(this.last?.lang ?? 'en', key, vars);
  }

  get visible(): boolean {
    return !this.box.hidden;
  }

  get size(): { width: number; height: number } {
    const r = this.box.getBoundingClientRect();
    return { width: r.width, height: r.height };
  }

  setVisible(on: boolean): void {
    this.box.hidden = !on;
    if (!on) {
      this.modal.hidden = true;
      this.setMask(null);
    }
  }

  setMask(player: Rect | null, radius = '0px', viewport = { width: 0, height: 0 }): void {
    const show = !!player;
    this.maskLook.hidden = !show;
    for (const m of this.masks) m.hidden = !show;
    if (!player) return;
    const { width: vw, height: vh } = viewport;
    const right = player.left + player.width;
    const bottom = player.top + player.height;
    const parts = [
      [0, 0, vw, Math.max(0, player.top)],
      [0, bottom, vw, Math.max(0, vh - bottom)],
      [0, player.top, Math.max(0, player.left), player.height],
      [right, player.top, Math.max(0, vw - right), player.height],
    ];
    this.masks.forEach((m, i) => {
      const [l, t, w, hh] = parts[i];
      Object.assign(m.style, { left: `${l}px`, top: `${t}px`, width: `${w}px`, height: `${hh}px` });
    });
    Object.assign(this.maskLook.style, { left: `${player.left}px`, top: `${player.top}px`, width: `${player.width}px`, height: `${player.height}px`, borderRadius: radius });
  }

  showCover(video: HTMLVideoElement, rect: Rect, radius: string, text: string): void {
    this.coverText.textContent = text;
    this.placeCover(rect, radius);
    const c = this.coverCanvas;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    c.width = Math.max(1, Math.round(rect.width * dpr));
    c.height = Math.max(1, Math.round(rect.height * dpr));
    let drawn = false;
    try {
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      const ctx = c.getContext('2d');
      if (ctx && vw > 0 && vh > 0) {
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, c.width, c.height);
        const scale = Math.min(c.width / vw, c.height / vh);
        const w = vw * scale;
        const hh = vh * scale;
        ctx.drawImage(video, (c.width - w) / 2, (c.height - hh) / 2, w, hh);
        drawn = true;
      }
    } catch {
      drawn = false;
    }
    c.hidden = !drawn;
    this.cover.classList.toggle('dark', !drawn);
    this.cover.hidden = false;
  }

  placeCover(rect: Rect, radius: string): void {
    Object.assign(this.cover.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px`, borderRadius: radius });
  }

  hideCover(): void {
    this.cover.hidden = true;
  }

  get coverShown(): boolean {
    return !this.cover.hidden;
  }

  setWidth(px: number): void {
    this.box.style.width = `${Math.round(px)}px`;
  }

  setPosition(p: { x: number; y: number }): void {
    if (this.drag) return;
    this.pos = p;
    this.box.style.left = `${p.x}px`;
    this.box.style.top = `${p.y}px`;
  }

  render(s: ViewState): void {
    const prev = this.last;
    this.last = s;
    if (prev?.lang !== s.lang) {
      this.box.setAttribute('aria-label', this.t('overlay.label'));
      this.handle.setAttribute('aria-label', this.t('overlay.drag'));
      this.styleBtn.setAttribute('aria-label', this.t('overlay.styleButton'));
      this.styleBtn.title = this.t('overlay.styleButton');
      this.closeBtn.setAttribute('aria-label', this.t('overlay.close'));
      this.closeBtn.title = this.t('overlay.close');
      this.resizeBtn.setAttribute('aria-label', this.t('overlay.resize'));
      this.resizeBtn.title = this.t('overlay.resize');
    }
    this.box.style.background = `rgba(20,20,20,${s.style.opacity / 100})`;
    setText(this.statusEl, s.status);
    this.simEl.hidden = !s.simulated;
    setText(this.simEl, this.t('overlay.simulated'));
    this.simEl.title = this.t('common.simulated');
    setText(this.bilingualBtn, s.bilingual ? this.t('overlay.bilingual') : this.t('overlay.targetOnly'));
    this.bilingualBtn.setAttribute('aria-pressed', String(s.bilingual));
    setText(this.focusBtn, s.focus ? this.t('overlay.exitFocus') : this.t('overlay.focus'));
    this.focusBtn.title = s.focus ? this.t('overlay.exitTip') : this.t('overlay.focusTip');
    this.focusBtn.setAttribute('aria-pressed', String(s.focus));
    const c = s.cue;
    const shown = JSON.stringify([c, s.bilingual, s.lang]);
    if (shown === this.shownCue) {
      /* 字幕没变：不重建 */
    } else if (c.kind === 'translated') {
      this.sourceEl.hidden = !s.bilingual;
      this.sourceEl.replaceChildren(...this.segments(c.source, false));
      this.targetEl.classList.remove('original');
      this.targetEl.replaceChildren(...this.segments(c.target, true));
    } else if (c.kind === 'none') {
      this.sourceEl.hidden = true;
      this.targetEl.classList.remove('original');
      this.targetEl.replaceChildren();
    } else if (c.kind === 'gap') {
      // 还没处理的地方（F11.2）：浅色一行说明，不是字幕
      this.sourceEl.hidden = true;
      this.targetEl.classList.add('original');
      this.targetEl.replaceChildren(h(this.doc, 'span', { class: 'seg gap' }, this.t('overlay.gap')));
    } else {
      // Q1 选 1：先显示原文（整句、浅灰，不带黄色底）
      this.sourceEl.hidden = true;
      this.targetEl.classList.add('original');
      this.targetEl.replaceChildren(...this.segments(c.source, false));
    }
    if (shown !== this.shownCue) {
      this.contentRev++;
      this.targetEmpty = !this.targetEl.textContent;
    }
    this.shownCue = shown;
    const footL = s.footerNote ?? (s.paused ? this.t('overlay.paused') : this.t('overlay.following'));
    const footR = `${timeText(s.timeMs)} · ${s.language}`;
    if (!prev || prev.lang !== s.lang || prev.status !== s.status || prev.simulated !== s.simulated || prev.bilingual !== s.bilingual || prev.focus !== s.focus || !!prev.footerStrong !== !!s.footerStrong || this.footLeft.textContent !== footL || this.footRight.textContent !== footR) this.frameRev++;
    setText(this.footLeft, footL);
    this.footLeft.classList.toggle('strong', !!s.footerStrong);
    setText(this.footRight, footR);
  }

  private segments(segs: Seg[], mark: boolean): Node[] {
    const out: Node[] = [];
    segs.forEach((g, i) => {
      if (i > 0 && needsSpace(segs[i - 1].text, g.text)) out.push(this.doc.createTextNode(' '));
      const span = h(this.doc, 'span', { class: g.cur ? 'seg cur' : 'seg' });
      if (mark && g.cur && g.text.trim()) span.append(h(this.doc, 'mark', {}, g.text));
      else span.textContent = g.text;
      out.push(span);
    });
    return out;
  }

  // ---------------- 拖动与方向键 ----------------

  private bindDrag(): void {
    this.handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || !this.dragEnabled) return;
      const r = this.box.getBoundingClientRect();
      this.drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      this.handle.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    this.handle.addEventListener('pointermove', (e) => {
      if (!this.drag) return;
      const p = this.on.clamp({ x: e.clientX - this.drag.dx, y: e.clientY - this.drag.dy });
      this.pos = p;
      this.box.style.left = `${p.x}px`;
      this.box.style.top = `${p.y}px`;
    });
    const end = () => {
      if (!this.drag) return;
      this.drag = null;
      this.on.onMoved(this.pos);
    };
    this.handle.addEventListener('pointerup', end);
    this.handle.addEventListener('pointercancel', end);
    this.handle.addEventListener('keydown', (e) => {
      const d = ({ ArrowLeft: [-10, 0], ArrowRight: [10, 0], ArrowUp: [0, -10], ArrowDown: [0, 10] } as Record<string, [number, number]>)[e.key];
      if (!d || !this.dragEnabled) return;
      e.preventDefault();
      e.stopPropagation(); // 不让方向键同时控制网站播放器（快进 / 音量）
      const p = this.on.clamp({ x: this.pos.x + d[0], y: this.pos.y + d[1] });
      this.pos = p;
      this.box.style.left = `${p.x}px`;
      this.box.style.top = `${p.y}px`;
      this.on.onMoved(p);
    });
  }

  // ---------------- 固定高度与拉手（PLAN-039） ----------------

  /** 显示时才量得出（隐藏时返回 null，不记） */
  frame(): Frame | null {
    if (this.box.hidden) return null;
    const width = this.box.style.width;
    if (this.frameMemo && this.frameMemo.rev === this.frameRev && this.frameMemo.width === width) return this.frameMemo.v;
    const px = (v: string) => parseFloat(v) || 0;
    const cs = getComputedStyle(this.box);
    const footH = this.footEl.getBoundingClientRect().height;
    const actual = px(cs.paddingTop) + px(cs.paddingBottom) + this.headEl.getBoundingClientRect().height + px(getComputedStyle(this.headEl).marginBottom) + px(getComputedStyle(this.footEl).marginTop) + footH;
    const v = { actual, base: actual - footH + TEXT.footerPx * TEXT.footerLineHeight };
    this.frameMemo = { rev: this.frameRev, width, v };
    return v;
  }

  /** 设的高度放不放得下这句：字幕、宽度、高度、字号、底栏变了才重新量（Q3 A） */
  fit(height: number, size: number): { size: number; extra: number } {
    const fr = this.frame();
    if (!fr || this.targetEmpty) {
      this.setFont(size);
      return { size, extra: 0 };
    }
    const width = this.box.style.width;
    const hk = Math.round(height * 10);
    const fk = Math.round(fr.actual * 10);
    let m = this.fitMemo;
    if (!m || m.rev !== this.contentRev || m.width !== width || m.height !== hk || m.want !== size || m.frame !== fk) {
      const source = this.sourceEl.hidden ? 0 : this.sourceEl.getBoundingClientRect().height + TEXT.sourceGapPx;
      const f = fitFont(
        height - fr.actual,
        (s) => {
          this.setFont(s);
          return source + this.targetEl.getBoundingClientRect().height;
        },
        size,
      );
      m = this.fitMemo = { rev: this.contentRev, width, height: hk, want: size, frame: fk, size: f.size, extra: Math.max(0, f.extra) };
    }
    this.setFont(m.size);
    return m;
  }

  private setFont(size: number): void {
    if (this.fontPx === size) return;
    this.fontPx = size;
    this.targetEl.style.fontSize = `${size}px`;
  }

  /** handleTop：底边固定时拉手在上边缘。reveal：到最高还放不下，让正在说的那一行露出来（修订 1） */
  setBox(p: { x: number; y: number }, height: number, handleTop: boolean, reveal: boolean): void {
    if (this.boxHeight !== height) {
      this.boxHeight = height;
      this.box.style.height = `${height}px`;
    }
    if (this.handleTop !== handleTop) {
      this.handleTop = handleTop;
      this.resizeBtn.classList.toggle('top', handleTop);
    }
    this.setPosition(p);
    if (reveal) {
      this.bodyEl.scrollTop = 0;
      const cur = this.targetEl.querySelector('.seg.cur');
      const over = cur ? cur.getBoundingClientRect().bottom - this.bodyEl.getBoundingClientRect().bottom : 0;
      if (over > 0) this.bodyEl.scrollTop = over;
      this.revealed = true;
    } else if (this.revealed) {
      this.bodyEl.scrollTop = 0;
      this.revealed = false;
    }
  }

  /** 正在拖动标题移动浮窗：拖到哪了 */
  get moving(): { x: number; y: number } | null {
    return this.drag ? this.pos : null;
  }

  /** 拉手上的上 / 下方向键是调高度（浮窗外面只看得到浮窗外壳）：不算你在滚页面（设计预审中-5）；翻页键等照旧算（审查低-4） */
  ownsResizeKey(e: KeyboardEvent): boolean {
    return (e.key === 'ArrowUp' || e.key === 'ArrowDown') && e.target === this.host && this.root.activeElement === this.resizeBtn;
  }

  /** 浮窗隐藏、换了视频时由浮窗控制结束拖动：只清“拖动中”，不再报（审查低-1） */
  cancelResize(): void {
    this.resizing = false;
    this.resizeBtn.classList.remove('dragging');
  }

  private bindResize(): void {
    const b = this.resizeBtn;
    b.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      this.resizing = true;
      b.setPointerCapture(e.pointerId);
      b.classList.add('dragging');
      e.preventDefault();
      this.on.onResize('start', e.clientY);
    });
    b.addEventListener('pointermove', (e) => {
      if (this.resizing) this.on.onResize('move', e.clientY);
    });
    const end = () => {
      if (!this.resizing) return;
      this.resizing = false;
      b.classList.remove('dragging');
      this.on.onResize('end', 0);
    };
    b.addEventListener('pointerup', end);
    b.addEventListener('pointercancel', end);
    b.addEventListener('lostpointercapture', end); // 拖着时浮窗被挪了地方（如进全屏），收不到松开（审查低-1）
    b.addEventListener('keydown', (e) => {
      const d = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0;
      if (!d) return;
      e.preventDefault();
      e.stopPropagation(); // 不让方向键同时控制网站播放器
      this.on.onResizeKey(d);
    });
  }

  // ---------------- 样式弹窗（原型 overlayStyle） ----------------

  openStyle(site?: string): void {
    const s = this.last?.style ?? DEFAULT_STYLE;
    const doc = this.doc;
    const range = (id: string, label: string, unit: string, [min, max]: readonly [number, number], value: number) => {
      const out = h(doc, 'span', {}, `${value}${unit}`);
      const input = h(doc, 'input', { type: 'range', id, min: String(min), max: String(max), value: String(value) });
      input.addEventListener('input', () => (out.textContent = `${input.value}${unit}`));
      return { el: h(doc, 'label', { class: 'field' }, h(doc, 'span', {}, `${label} `, out), input), input };
    };
    const size = range('font-size', this.t('overlay.style.size'), 'px', LIMITS.size, s.size);
    const width = range('overlay-width', this.t('overlay.style.width'), '%', LIMITS.width, s.width);
    const opacity = range('opacity', this.t('overlay.style.opacity'), '%', LIMITS.opacity, s.opacity);
    const offset = h(doc, 'input', { type: 'number', id: 'offset', min: '-10', max: '10', step: '0.5', value: String(s.offsetMs / 1000) });
    const err = h(doc, 'div', { class: 'error', role: 'alert' });
    const reset = h(doc, 'button', { class: 'btn', type: 'button' }, this.t('overlay.style.reset'));
    const save = h(doc, 'button', { class: 'btn primary', type: 'button' }, this.t('overlay.style.save'));
    const title = h(doc, 'h2', { id: 'vco-style-title' }, this.t('overlay.style.title'));
    const dialog = h(
      doc,
      'div',
      { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'vco-style-title' },
      title,
      h(doc, 'p', {}, this.t('overlay.style.scope', { site: site ?? this.site })),
      size.el,
      width.el,
      opacity.el,
      h(doc, 'label', { class: 'field' }, this.t('overlay.style.offset'), offset, h(doc, 'small', {}, this.t('overlay.style.offsetHint'))),
      err,
      h(doc, 'div', { class: 'modal-foot' }, reset, save),
    );
    const close = () => {
      this.modal.hidden = true;
      this.modal.replaceChildren();
      this.styleBtn.focus();
    };
    reset.addEventListener('click', () => {
      close();
      this.on.onResetStyle();
    });
    save.addEventListener('click', () => {
      const off = parseOffset(offset.value);
      if (off === null) {
        err.textContent = this.t('overlay.style.offsetError');
        return;
      }
      close();
      this.on.onSaveStyle({ size: Number(size.input.value), width: Number(width.input.value), opacity: Number(opacity.input.value), offsetMs: off });
    });
    this.modal.onclick = (e) => {
      if (e.target === this.modal) close();
    };
    dialog.addEventListener('keydown', (e) => {
      e.stopPropagation(); // 输入时不触发网站快捷键
      if (e.key === 'Escape') close();
    });
    this.modal.replaceChildren(dialog);
    this.modal.hidden = false;
    size.input.focus();
  }

  /** ISS-036 ①：弹窗开着时 Esc 只关弹窗，不退出专注模式 */
  get styleOpen(): boolean {
    return !this.modal.hidden;
  }

  site = '';

  destroy(): void {
    this.host.remove();
  }
}

