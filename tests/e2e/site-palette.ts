import type { Page } from '@playwright/test';

/**
 * 网站公共页面（PLAN-008-v1，原型 PROTO-001-v21 已确认）的颜色检查：只允许现有四色（白、墨黑、灰、字幕黄）及其透明度；
 * 阴影与遮罩渐变也只能由这几种颜色（含黑色半透明阴影）组成。星空照片在黑卡片的 ::before 上，不是元素本身的背景，不在检查范围。
 * 返回违规描述（最多 20 条）。
 */
export async function sitePaletteViolations(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const BASE = ['255,255,255', '20,20,20', '112,112,112', '255,212,0'];
    const out: string[] = [];
    const bad = (v: string): string[] =>
      [...v.matchAll(/rgba?\(([^)]+)\)/g)]
        .map((m) => m[1].split(',').map((x) => x.trim()))
        .filter(([r, g, b, a]) => {
          const rgb = `${r},${g},${b}`;
          if (BASE.includes(rgb)) return false;
          return !(rgb === '0,0,0' && a !== undefined && Number(a) < 1); // 透明 / 黑色半透明阴影
        })
        .map((x) => x.join(','));
    for (const el of Array.from(document.querySelectorAll('body *'))) {
      if (el.closest('video,img,svg image,[data-content-color]')) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      for (const prop of ['color', 'background-color', 'border-top-color', 'box-shadow', 'background-image']) {
        if (prop === 'border-top-color' && cs.borderTopStyle === 'none') continue;
        const b = bad(cs.getPropertyValue(prop));
        if (b.length) out.push(`${el.tagName}.${(el as HTMLElement).className} ${prop}=${b.join(' ')}`);
      }
    }
    return out.slice(0, 20);
  });
}
