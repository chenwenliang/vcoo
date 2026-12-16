// 安装页真实截图一张不缺（M4.10）：Install.tsx 里标了 shot 的每一步，三种界面语言都要有对应截图文件
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { UI_LANGS } from '../../packages/i18n/src/index.ts';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const page = fs.readFileSync(path.join(ROOT, 'apps/web/src/pages/Install.tsx'), 'utf8');
const shotSteps = [...page.matchAll(/<Step n=\{(\d+)\}[^>]*\bshot\b/g)].map((m) => Number(m[1]));

describe('安装页截图文件', () => {
  it('直接下载第 1、3、4、5、6 步用截图（第 2 步保持示意图）', () => {
    expect(shotSteps).toEqual([1, 3, 4, 5, 6]);
  });
  for (const lang of UI_LANGS) {
    it(`${lang}：每张截图都在、是 PNG、不超过 150 KB`, () => {
      for (const n of shotSteps) {
        const f = path.join(ROOT, `apps/web/public/install/${lang}/dl-${n}.png`);
        expect(fs.existsSync(f), f).toBe(true);
        const buf = fs.readFileSync(f);
        expect(buf.subarray(1, 4).toString(), f).toBe('PNG');
        expect(buf.length, f).toBeLessThanOrEqual(150 * 1024);
      }
    });
  }
});
