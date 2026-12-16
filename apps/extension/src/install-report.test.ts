import { describe, expect, it } from 'vitest';
import { afterReport, needsReport, onInstalledState } from './install-report';

const id = () => 'b9f6c3a2-1111-4222-8333-444455556666';

describe('插件“已安装”报告（F18.1b）', () => {
  it('首次安装生成编号（install）；老插件更新时才第一次有编号（update）；有了编号不再变', () => {
    expect(onInstalledState('install', undefined, id)).toEqual({ id: id(), kind: 'install' });
    expect(onInstalledState('update', undefined, id)).toEqual({ id: id(), kind: 'update' });
    const cur = { id: 'x', kind: 'install' as const, reported: true };
    expect(onInstalledState('update', cur, id)).toBe(cur);
    expect(onInstalledState('chrome_update', undefined, id)).toBeUndefined();
  });

  it('没报过要报；报过后只在登录着且没关联过时再报一次', () => {
    const st = { id: 'x', kind: 'install' as const };
    expect(needsReport(undefined, true)).toBe(false);
    expect(needsReport(st, false)).toBe(true);
    const done = afterReport(st, false, 'ok');
    expect(needsReport(done, false)).toBe(false);
    expect(needsReport(done, true)).toBe(true);
    const linked = afterReport(done, true, 'ok');
    expect(linked).toEqual({ id: 'x', kind: 'install', reported: true, linked: true });
    expect(needsReport(linked, true)).toBe(false);
  });

  it('断网 / 限次：下次再报；被明确拒绝：不再重试', () => {
    const st = { id: 'x', kind: 'update' as const };
    expect(afterReport(st, true, 'retry')).toBe(st);
    expect(needsReport(afterReport(st, false, 'rejected'), false)).toBe(false);
  });
});
