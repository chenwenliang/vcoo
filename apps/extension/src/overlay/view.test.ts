// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { DEFAULT_STYLE } from './model';
import { OverlayView, type ViewState } from './view';

const noop = () => undefined;
const state = (simulated: boolean): ViewState => ({ lang: 'zh', status: '', cue: { kind: 'none' }, bilingual: true, style: DEFAULT_STYLE, paused: false, timeMs: 0, language: '', footerNote: null, focus: false, simulated });

describe('浮窗模拟标识（ISS-031 ⑤）', () => {
  it('模拟模型生成的字幕：标题旁显示“模拟”；真实字幕不显示', () => {
    const view = new OverlayView(document, { onBilingual: noop, onFocus: noop, onClose: noop, onSaveStyle: noop, onResetStyle: noop, onMoved: noop } as never);
    const sim = (view as unknown as { simEl: HTMLElement }).simEl;
    view.render(state(true));
    expect(sim.hidden).toBe(false);
    expect(sim.textContent).toBe('模拟');
    expect(sim.title).toBe('模拟模式 · 结果不是真实模型');
    view.render(state(false));
    expect(sim.hidden).toBe(true);
  });
});

describe('字幕没变就不重建；读屏只读底栏左边的说明（C4，R-P2-22）', () => {
  const make = () => {
    const view = new OverlayView(document, { onBilingual: noop, onFocus: noop, onClose: noop, onSaveStyle: noop, onResetStyle: noop, onMoved: noop } as never);
    const el = view as unknown as { sourceEl: HTMLElement; targetEl: HTMLElement; footLeft: HTMLElement; footRight: HTMLElement; statusEl: HTMLElement };
    return { view, el };
  };
  const cue = (cur: number, target = ['你好', '世界']): ViewState['cue'] => ({ kind: 'translated', source: [{ text: 'Hello', cur: cur === 0 }, { text: 'world', cur: cur === 1 }], target: target.map((text, i) => ({ text, cur: cur === i })) });
  const at = (c: ViewState['cue'], extra: Partial<ViewState> = {}): ViewState => ({ ...state(false), cue: c, ...extra });

  it('同一句连续显示（每一帧）：原文、译文的节点不变，只有时间更新', () => {
    const { view, el } = make();
    view.render(at(cue(0), { timeMs: 1000, status: '翻译中' }));
    const src = [...el.sourceEl.childNodes];
    const tgt = [...el.targetEl.childNodes];
    const status = el.statusEl.firstChild;
    view.render(at(cue(0), { timeMs: 2000, status: '翻译中' }));
    expect([...el.sourceEl.childNodes]).toEqual(src);
    expect([...el.sourceEl.childNodes].every((n, i) => n === src[i])).toBe(true); // 改前：每次都换成新节点
    expect([...el.targetEl.childNodes].every((n, i) => n === tgt[i])).toBe(true);
    expect(status).not.toBeNull();
    expect(el.statusEl.firstChild).toBe(status); // 状态文字没变：不重写（同样的文字重写会换掉文字节点）
    expect(el.footRight.textContent).toBe('00:02 · ');
  });

  it('换当前行、译文到达、切双语：照常更新，显示内容与以前相同', () => {
    const { view, el } = make();
    view.render(at(cue(0)));
    const first = el.targetEl.firstChild;
    view.render(at(cue(1)));
    expect(el.targetEl.firstChild).not.toBe(first);
    expect(el.targetEl.querySelector('.cur')?.textContent).toBe('世界');
    view.render(at(cue(1, ['你好', '世界！'])));
    expect(el.targetEl.textContent).toBe('你好世界！');
    expect(el.sourceEl.hidden).toBe(false);
    view.render(at(cue(1, ['你好', '世界！']), { bilingual: false }));
    expect(el.sourceEl.hidden).toBe(true);
    expect(el.sourceEl.textContent).toBe('Hello world');
    view.render(at({ kind: 'none' }));
    expect(el.targetEl.childNodes).toHaveLength(0);
  });

  it('切换界面语言、“这一段还没有字幕”、译文未到先显示原文：照常更新（审查低-3）', () => {
    const { view, el } = make();
    view.render(at({ kind: 'gap' }));
    expect(el.targetEl.textContent).toBe('这一段还没有字幕');
    view.render(at({ kind: 'gap' }, { lang: 'en' }));
    expect(el.targetEl.textContent).not.toBe('这一段还没有字幕'); // 字幕种类没变、只换了界面语言，也要换文字
    view.render(at({ kind: 'pending', source: [{ text: 'Hello', cur: true }, { text: 'world', cur: false }] }));
    expect(el.targetEl.classList.contains('original')).toBe(true);
    expect(el.targetEl.textContent).toBe('Hello world');
    view.render(at(cue(0)));
    expect(el.targetEl.classList.contains('original')).toBe(false);
    expect(el.targetEl.querySelector('mark')?.textContent).toBe('你好');
  });

  it('时间与语言那一栏不朗读；底栏左边（跟随播放 / 已暂停 / 连接中断）仍朗读', () => {
    const { view, el } = make();
    view.render(at(cue(0)));
    expect(el.footRight.closest('[aria-live]')).toBeNull(); // 改前：整个底栏都朗读，每秒读一次时间
    expect(el.footLeft.getAttribute('aria-live')).toBe('polite');
    view.render(at(cue(0), { paused: true }));
    expect(el.footLeft.textContent).toBe('已暂停 · 当前字幕已冻结');
  });
});

describe('拉手（PLAN-039，ISS-241）', () => {
  const make = () => {
    const calls: unknown[][] = [];
    const view = new OverlayView(document, { onBilingual: noop, onFocus: noop, onClose: noop, onSaveStyle: noop, onResetStyle: noop, onMoved: noop, clamp: (p) => p, onResize: (...a) => calls.push(['resize', ...a]), onResizeKey: (d) => calls.push(['key', d]) });
    const el = view as unknown as { resizeBtn: HTMLButtonElement; box: HTMLElement; root: ShadowRoot };
    return { view, el, calls };
  };

  it('在浮窗里、是按钮，读屏说明和鼠标停留文字按界面语言（中英日）', () => {
    const { view, el } = make();
    expect(el.resizeBtn.tagName).toBe('BUTTON');
    expect(el.resizeBtn.parentElement).toBe(el.box);
    for (const [lang, text] of [
      ['zh', '调整字幕浮窗高度，上下方向键也可以'],
      ['en', 'Resize the subtitle window; up and down arrow keys also work'],
      ['ja', '字幕ウィンドウの高さを調整（上下の矢印キーでも可）'],
    ] as const) {
      view.render({ ...state(false), lang });
      expect(el.resizeBtn.getAttribute('aria-label')).toBe(text);
      expect(el.resizeBtn.title).toBe(text);
    }
  });

  it('上 / 下方向键调高度，不传给网站（播放器快进、音量）；别的键不管', () => {
    const { el, calls } = make();
    let reached = 0;
    el.box.addEventListener('keydown', () => reached++);
    for (const key of ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'Enter']) el.resizeBtn.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    expect(calls).toEqual([
      ['key', -1],
      ['key', 1],
    ]);
    expect(reached).toBe(2); // 只有左方向键、回车继续往外传
  });

  it('按下、拖动、松开 / 被打断各报一次；没按下时移动不报', () => {
    const { el, calls } = make();
    el.resizeBtn.setPointerCapture = noop;
    const ev = (type: string, clientY: number) => {
      const e = new MouseEvent(type, { clientY, button: 0, cancelable: true }) as MouseEvent & { pointerId: number };
      e.pointerId = 1;
      el.resizeBtn.dispatchEvent(e);
    };
    ev('pointermove', 100);
    ev('pointerdown', 100);
    ev('pointermove', 130);
    ev('pointercancel', 130);
    ev('pointermove', 160);
    expect(calls).toEqual([
      ['resize', 'start', 100],
      ['resize', 'move', 130],
      ['resize', 'end', 0],
    ]);
  });

  it('拖动中指针被收走（例如拖着时进了全屏、浮窗被挪了地方）：当作松开，只报一次结束；之后移动不报（审查低-1）', () => {
    const { el, calls } = make();
    el.resizeBtn.setPointerCapture = noop;
    const ev = (type: string, clientY: number) => {
      const e = new MouseEvent(type, { clientY, button: 0, cancelable: true }) as MouseEvent & { pointerId: number };
      e.pointerId = 1;
      el.resizeBtn.dispatchEvent(e);
    };
    ev('pointerdown', 100);
    ev('pointermove', 130);
    ev('lostpointercapture', 130);
    ev('pointermove', 160); // 收走后松开不一定落在拉手上；鼠标没按下经过拉手不能再改高度
    ev('pointerup', 160);
    expect(calls).toEqual([
      ['resize', 'start', 100],
      ['resize', 'move', 130],
      ['resize', 'end', 0],
    ]);
    expect(el.resizeBtn.classList.contains('dragging')).toBe(false);
  });

  it('浮窗控制结束拖动（隐藏、换视频）：只清“拖动中”，不再报；之后移动不报（审查低-1）', () => {
    const { view, el, calls } = make();
    el.resizeBtn.setPointerCapture = noop;
    const ev = (type: string, clientY: number) => {
      const e = new MouseEvent(type, { clientY, button: 0, cancelable: true }) as MouseEvent & { pointerId: number };
      e.pointerId = 1;
      el.resizeBtn.dispatchEvent(e);
    };
    ev('pointerdown', 100);
    view.cancelResize();
    ev('pointermove', 160);
    ev('pointerup', 160);
    expect(calls).toEqual([['resize', 'start', 100]]);
    expect(el.resizeBtn.classList.contains('dragging')).toBe(false);
  });

  it('底边固定时拉手在上边缘；设的高度写在浮窗上', () => {
    const { view, el } = make();
    view.setBox({ x: 10, y: 20 }, 222.9, true, false);
    expect(el.resizeBtn.classList.contains('top')).toBe(true);
    expect(el.box.style.height).toBe('222.9px');
    view.setBox({ x: 10, y: 20 }, 222.9, false, false);
    expect(el.resizeBtn.classList.contains('top')).toBe(false);
  });

  it('每帧不重量：头尾只在标题行、底栏、宽度、界面语言变了时量；放不放得下只在字幕、宽度、高度、字号变了时量（性能对比后改）', () => {
    const { view, el } = make();
    const head = (el as unknown as { headEl: HTMLElement }).headEl;
    const target = (el as unknown as { targetEl: HTMLElement }).targetEl;
    let headReads = 0;
    let targetReads = 0;
    const headRect = head.getBoundingClientRect.bind(head);
    const targetRect = target.getBoundingClientRect.bind(target);
    head.getBoundingClientRect = () => (headReads++, headRect());
    target.getBoundingClientRect = () => (targetReads++, targetRect());
    const line = (t: string): ViewState['cue'] => ({ kind: 'translated', source: [{ text: 'Hello', cur: true }], target: [{ text: t, cur: true }] });
    const at = (extra: Partial<ViewState>): ViewState => ({ ...state(false), status: '已完成', cue: line('你好'), timeMs: 1000, ...extra });
    view.setVisible(true);
    view.setWidth(600);
    view.render(at({}));
    const frame = () => {
      view.fit(222.9, 19);
      view.fit(222.9, 19); // 每帧定位两次
    };
    frame();
    expect([headReads, targetReads]).toEqual([1, 1]);
    for (let i = 0; i < 5; i++) {
      view.render(at({}));
      frame();
    }
    expect([headReads, targetReads]).toEqual([1, 1]); // 什么都没变：不再量
    view.render(at({ status: '正在准备字幕…' }));
    frame();
    expect(headReads).toBe(2); // 标题行文字变了（窄的时候可能换行）
    view.render(at({ status: '正在准备字幕…', timeMs: 2000 }));
    frame();
    expect(headReads).toBe(3); // 底栏时间变了
    expect(targetReads).toBe(1); // 头尾高度没变、字幕没变：不重新判断
    view.render(at({ status: '正在准备字幕…', timeMs: 2000, cue: line('世界') }));
    frame();
    expect(targetReads).toBe(2); // 换了一句
    view.fit(260, 19);
    expect(targetReads).toBe(3); // 设的高度变了
    view.setWidth(500);
    frame();
    expect([headReads, targetReads]).toEqual([4, 4]); // 宽度变了：两样都重量
  });
});
