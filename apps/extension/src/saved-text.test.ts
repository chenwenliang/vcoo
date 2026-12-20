import { describe, expect, it } from 'vitest';
import { translate } from '@vco/i18n';
import type { OtherVersion, SavedVersion } from '@vco/contracts';
import { askedSource, captionLanguages, continueSource, continueState, currentSource, orderOthers, otherSource, otherWhat, OTHERS_SHOW, othersLine, partialKey, sameSetting, savedDate, savedMeta, sourceName } from './saved-text';

const v: SavedVersion = { id: 'sub_a', video_id: 'vid_a', status: 'complete', source_language: 'en', target_language: 'zh-Hans', domain: { id: 'general', custom_text: null }, created_at: '2026-10-09T03:00:00+00:00', total_cues: 169, untranslated_cues: 0, refused_cues: 0, stopped: false, simulated: false, library_item_id: null, origin: 'mine', coverage: { complete: true, label: 'complete', processed_ms: 0, total_ms: null, percent: null, untranslated_cues: 0, total_cues: 169, blocks: [], gaps: [] }, missing: [], updated_at: '2026-10-09T03:00:00+00:00' };

describe('已保存字幕说明（F09.1）', () => {
  it('日期与原型一致', () => {
    const iso = new Date(2026, 9, 9, 12).toISOString();
    expect(savedDate('zh', iso)).toBe('10 月 9 日');
    expect(savedDate('ja', iso)).toBe('10月9日');
    expect(savedDate('en', iso)).toBe('Oct 9');
  });

  it('日期 · 目标语言 · 领域；自定义领域按描述', () => {
    const t = (k: string, p?: Record<string, string | number>) => translate('zh', k, p);
    const at = { ...v, created_at: new Date(2026, 9, 9, 12).toISOString() };
    expect(savedMeta(t, 'zh', at)).toBe('10 月 9 日 · 简体中文 · 通用');
    expect(savedMeta(t, 'zh', { ...at, domain: { id: 'custom', custom_text: '量子计算讲座' } })).toBe('10 月 9 日 · 简体中文 · 量子计算讲座');
  });
});

describe('部分字幕接着做（F09.3）', () => {
  const p: SavedVersion = { ...v, status: 'partial', source_kind: 'audio' };
  it('能否接着做按来源对照（Plan 3.4）', () => {
    expect(continueState(p, 'audio', false)).toBe('ok');
    expect(continueState({ ...p, source_kind: 'human_caption' }, 'human_caption', false)).toBe('ok');
    expect(continueState(p, 'human_caption', false)).toBe('diff'); // 录音做的，这次有人工字幕
    expect(continueState({ ...p, source_kind: 'human_caption' }, 'audio', false)).toBe('diff'); // 人工字幕做的，这次只能录音
    expect(continueState({ ...p, source_kind: null }, 'audio', false)).toBe('ok'); // 还没有原文（旧数据）
    expect(continueState(v, 'audio', false)).toBe('no'); // 完整字幕
    expect(continueState(p, 'audio', true)).toBe('no'); // 视频当前不可用（直播、太长等）
    expect(continueState(p, null, false)).toBe('no'); // 还没探测到来源
  });

  it('选“自动”时用这份字幕当时的源语言', () => {
    expect(continueSource('auto', p)).toBe('en');
    expect(continueSource('ja', p)).toBe('ja');
    expect(continueSource('auto', { ...p, source_language: 'und' })).toBe('auto');
    expect(continueSource('auto', null)).toBe('auto');
  });

  it('新文字（三种语言，按 Plan 第四节）', () => {
    expect(translate('zh', 'popup.saved.continue')).toBe('用这份，补上缺的部分');
    expect(translate('zh', 'popup.saved.loadOnly')).toBe('只看已有的部分');
    expect(translate('zh', 'popup.saved.continueNote')).toBe('补上缺的部分：已有字幕直接显示，只处理还没有字幕的部分和没翻译成功的句子，已做过的不再花钱。');
    expect(translate('zh', 'popup.saved.continueSourceDiff', { source: '人工字幕', other: '视频声音识别' })).toBe('这份字幕当时用人工字幕生成，这次只能用视频声音识别，不能接着生成。可以只看已有的部分，或重新生成一份。');
    expect(translate('zh', 'popup.saved.continueLoaded')).toBe('补上缺的部分');
    const keys = ['popup.saved.continue', 'popup.saved.loadOnly', 'popup.saved.continueNote', 'popup.saved.continueSourceDiff', 'popup.saved.kindHuman', 'popup.saved.kindAudio', 'popup.saved.continueLoaded', 'job_error.source.changed', 'error.version.not_continuable'];
    for (const lang of ['en', 'ja'] as const) for (const k of keys) expect(translate(lang, k)).not.toBe(k);
    expect(translate('zh', 'popup.saved.partialLater')).toBe('popup.saved.partialLater'); // 旧承诺文字已去掉
  });
});

describe('部分字幕说明：0 句没翻译成功时不提（用户 2026-10-13）', () => {
  it('按没翻译的句数与是否停止过选文字', () => {
    expect(partialKey('popup.saved.found', false, 2)).toBe('popup.saved.foundPartial');
    expect(partialKey('popup.saved.found', true, 2)).toBe('popup.saved.foundStopped');
    expect(partialKey('popup.saved.found', false, 0)).toBe('popup.saved.foundPartialGaps');
    expect(partialKey('popup.saved.loaded', true, 0)).toBe('popup.saved.loadedStoppedGaps');
  });

  it('三处文字（三种语言）', () => {
    const meta = '10 月 13 日 · 简体中文 · 通用';
    expect(translate('zh', 'popup.saved.foundPartialGaps', { meta, m: 37 })).toBe('找到你保存的部分字幕（10 月 13 日 · 简体中文 · 通用）：共 37 句，视频还有部分没有字幕。');
    expect(translate('zh', 'popup.saved.loadedPartialGaps', { meta })).toBe('部分字幕 · 10 月 13 日 · 简体中文 · 通用 · 视频还有部分没有字幕');
    expect(translate('zh', 'popup.donePartialGaps')).toBe('部分完成 · 视频还有部分没有字幕，已保存已有的字幕');
    for (const lang of ['zh', 'en', 'ja'] as const)
      for (const k of ['popup.saved.foundPartialGaps', 'popup.saved.foundStoppedGaps', 'popup.saved.loadedPartialGaps', 'popup.saved.loadedStoppedGaps', 'popup.donePartialGaps']) {
        expect(translate(lang, k, { meta, m: 37 })).not.toBe(k);
        expect(translate(lang, k, { meta, m: 37 })).not.toMatch(/\b0\b|0 句|0 行/);
      }
  });
});

describe('这次能用的来源与来源名称（ISS-085：X 平台自动字幕）', () => {
  const probe = (source_path: string | null, human: string[] = [], auto: string[] = []) => ({ source_path, human_caption_languages: human, platform_auto_languages: auto });
  it('人工字幕 / X 平台自动字幕 / 录音；指定源语言时字幕要有这种语言', () => {
    expect(currentSource(probe('human_caption', ['en']))).toBe('human_caption');
    expect(currentSource(probe('platform_auto', [], ['ja']))).toBe('platform_auto');
    expect(currentSource(probe('platform_auto', [], ['ja']), 'ja')).toBe('platform_auto');
    expect(currentSource(probe('platform_auto', [], ['ja']), 'en')).toBeNull();
    expect(currentSource(probe('human_caption', ['en']), 'ja')).toBeNull(); // 与原来相同
    expect(currentSource(probe('audio'))).toBe('audio');
    expect(currentSource(probe(null))).toBeNull();
    expect(currentSource(null)).toBeNull();
    expect(currentSource({ source_path: 'platform_auto', human_caption_languages: [] })).toBeNull(); // 旧接口没有自动字幕语言
  });
  it('X 平台自动字幕做的部分字幕：来源相同可接着做，与人工字幕 / 录音不同', () => {
    const p: SavedVersion = { ...v, status: 'partial', source_kind: 'platform_auto' };
    expect(continueState(p, 'platform_auto', false)).toBe('ok');
    expect(continueState(p, 'human_caption', false)).toBe('diff');
    expect(continueState({ ...p, source_kind: 'audio' }, 'platform_auto', false)).toBe('diff');
  });
  it('名称放进句子：中文里以英文字母开头的前加空格（用户 2026-10-17）；其余不变', () => {
    for (const lang of ['zh', 'en', 'ja'] as const) {
      const t = (k: string, p?: Record<string, string | number>) => translate(lang, k, p);
      const s = t('popup.saved.continueSourceDiff', { source: sourceName(t, lang, 'audio'), other: sourceName(t, lang, 'platform_auto') });
      if (lang === 'zh') expect(s.startsWith('这份字幕当时用视频声音识别生成，这次只能用 X 平台自动字幕，不能接着生成')).toBe(true);
      else expect(s).toContain(t('popup.saved.kindXAuto'));
      expect(sourceName(t, lang, 'human_caption')).toBe(t('popup.saved.kindHuman'));
    }
    const zh = (k: string) => translate('zh', k);
    expect(sourceName(zh, 'zh', 'platform_auto')).toBe(' X 平台自动字幕');
    expect(sourceName((k: string) => translate('en', k), 'en', 'platform_auto')).toBe('X auto-generated captions');
  });
});

describe('原文语言手输 und / mul 系按“自动识别”（ISS-238）', () => {
  it('askedSource：空的、auto、完整合法的 und / mul 系 → auto；其余原样（输入到一半的 u、un 不换算）', () => {
    for (const s of ['', 'auto', 'und', 'UND', 'mul', 'MUL', 'und-Latn', 'Mul-001']) expect(askedSource(s)).toBe('auto');
    for (const s of ['ja', 'en-US', 'u', 'un', 'mu', 'xx_1', 'und\n', 'undx']) expect(askedSource(s)).toBe(s);
  });
  it('换算后判断这次能用的来源：有字幕的视频手输 und 和自动识别一样能开始；继续做时按已有字幕的语言取', () => {
    const human = { source_path: 'human_caption', human_caption_languages: ['en'] };
    const xauto = { source_path: 'platform_auto', human_caption_languages: [], platform_auto_languages: ['ja'] };
    for (const s of ['und', 'MUL', 'und-Latn']) {
      expect(currentSource(human, askedSource(s))).toBe(currentSource(human, 'auto'));
      expect(currentSource(xauto, askedSource(s))).toBe(currentSource(xauto, 'auto'));
      expect(continueSource(askedSource(s), { ...v, status: 'partial' })).toBe(continueSource('auto', { ...v, status: 'partial' }));
    }
    expect(currentSource(human, askedSource('ja'))).toBeNull(); // 选了视频没有的语言：照旧不能开始
  });
});

describe('有字幕、但没有所选原文语言时列出能用的语言（ISS-240，PROTO-001-v27）', () => {
  const human = (langs: string[], auto: string[] = []) => ({ source_path: 'human_caption', human_caption_languages: langs, platform_auto_languages: auto });
  const xauto = (auto: string[]) => ({ source_path: 'platform_auto', human_caption_languages: [], platform_auto_languages: auto });
  it('后端定的来源是哪种就列哪种；没有字幕、旧接口没给语言时不列', () => {
    expect(captionLanguages(human(['en']))).toEqual(['en']);
    expect(captionLanguages(human(['es', 'fr', 'en', 'de', 'pt-BR']))).toEqual(['es', 'fr', 'en', 'de', 'pt-BR']);
    expect(captionLanguages(human(['en'], ['ja']))).toEqual(['en']); // X 两种字幕：只列作者字幕（作者字幕没有所选语言时不改用平台自动字幕）
    expect(captionLanguages(xauto(['ja']))).toEqual(['ja']);
    expect(captionLanguages({ source_path: 'platform_auto', human_caption_languages: [] })).toEqual([]); // 旧接口没有自动字幕语言
    expect(captionLanguages({ source_path: 'audio', human_caption_languages: [] })).toEqual([]);
    expect(captionLanguages({ source_path: null, human_caption_languages: ['en'] })).toEqual([]);
    expect(captionLanguages(null)).toEqual([]);
    expect(captionLanguages(undefined)).toEqual([]);
  });
  it('这种情况仍不能开始（2026-10-17 决定）；列出的语言选了以后都能开始，自动识别也能', () => {
    const cases: [ReturnType<typeof human>, string][] = [
      [human(['en']), 'ja'],
      [human(['es', 'fr', 'en', 'de', 'pt-BR']), 'ja'],
      [human(['en'], ['ja']), 'ja'],
      [xauto(['ja']), 'en'],
      [human(['en-US', 'ja-JP']), 'ko'],
      [human(['en']), 'u'], // 输入到一半
    ];
    for (const [p, asked] of cases) {
      expect(currentSource(p, askedSource(asked))).toBeNull();
      const langs = captionLanguages(p);
      expect(langs.length).toBeGreaterThan(0);
      for (const l of langs) expect(currentSource(p, askedSource(l))).not.toBeNull();
      expect(currentSource(p, askedSource('auto'))).not.toBeNull();
    }
  });
  it('新文字：列出的语言、共几种填进去，三语都有', () => {
    expect(translate('zh', 'popup.noLangNote', { langs: '英语' })).toBe('这个视频的字幕里没有你选的源语言。能用的有：英语。把源语言改成“自动识别”或其中一种，就能用这些字幕翻译。');
    expect(translate('zh', 'popup.noLangNoteMore', { langs: '英语、西班牙语、法语', n: 5 })).toContain('能用的有：英语、西班牙语、法语 等 5 种。');
    for (const lang of ['zh', 'en', 'ja'] as const) for (const k of ['popup.pathNoLang', 'popup.noLangNote', 'popup.noLangNoteMore']) expect(translate(lang, k)).not.toBe(k);
  });
});

describe('这个视频你自己其他设置的字幕（ISS-258，PROTO-001-v29）', () => {
  const o = (id: string, target: string, over: Partial<OtherVersion> = {}): OtherVersion => ({ id, target_language: target, domain: { id: 'computing', custom_text: null }, source_language: 'en', detected_source_language: null, switch_source: 'auto', status: 'complete', created_at: '2026-12-20T00:00:00+00:00', ...over });
  const tz = (k: string, p?: Record<string, string | number>) => translate('zh', k, p);
  const te = (k: string, p?: Record<string, string | number>) => translate('en', k, p);

  it('先显示 3 行（Q4）', () => {
    expect(OTHERS_SHOW).toBe(3);
  });

  it('现在的目标语言一组照后端放最前；其他目标语言几组按界面语言的名称排（用户选 A），组内顺序不动', () => {
    const rows = [o('a1', 'zh-Hans'), o('a2', 'zh-Hans', { status: 'partial' }), o('e1', 'en', { status: 'in_progress' }), o('j1', 'ja'), o('j2', 'ja', { status: 'partial' }), o('k1', 'ko')];
    const ids = (lang: 'zh' | 'en' | 'ja') => orderOthers(rows, 'zh-Hans', lang).map((r) => r.id);
    expect(ids('en')).toEqual(['a1', 'a2', 'e1', 'j1', 'j2', 'k1']); // English、Japanese、Korean
    const zhNames = ['en', 'ja', 'ko'].map((l) => ({ l, n: new Intl.DisplayNames(['zh-CN'], { type: 'language' }).of(l)! })).sort((a, b) => a.n.localeCompare(b.n, 'zh-CN'));
    const byLang: Record<string, string[]> = { en: ['e1'], ja: ['j1', 'j2'], ko: ['k1'] };
    expect(ids('zh')).toEqual(['a1', 'a2', ...zhNames.flatMap((x) => byLang[x.l])]);
    expect(orderOthers(rows, 'ZH-hans', 'en')[0].id).toBe('a1'); // 大小写不同也算现在的目标语言
    expect(orderOthers([], 'zh-Hans', 'zh')).toEqual([]);
  });

  it('同一种设置（只差源语言）才写源语言；自定义按描述（去首尾空格）', () => {
    expect(sameSetting(o('x', 'zh-Hans'), 'zh-Hans', 'computing', '')).toBe(true);
    expect(sameSetting(o('x', 'zh-Hans'), 'zh-Hans', 'general', '')).toBe(false);
    expect(sameSetting(o('x', 'ja'), 'zh-Hans', 'computing', '')).toBe(false);
    const c = o('x', 'zh-Hans', { domain: { id: 'custom', custom_text: '数据库内核' } });
    expect(sameSetting(c, 'zh-Hans', 'custom', ' 数据库内核 ')).toBe(true);
    expect(sameSetting(c, 'zh-Hans', 'custom', '别的描述')).toBe(false);
  });

  it('源语言：und 写识别出的语言，识别不出写“自动识别”', () => {
    expect(otherSource(tz, 'zh', o('x', 'zh-Hans', { source_language: 'en' }))).toBe('源语言：英语');
    expect(otherSource(tz, 'zh', o('x', 'zh-Hans', { source_language: 'und', detected_source_language: 'en' }))).toBe('源语言：英语');
    expect(otherSource(tz, 'zh', o('x', 'zh-Hans', { source_language: 'und' }))).toBe('源语言：自动识别');
    expect(otherSource(te, 'en', o('x', 'zh-Hans', { source_language: 'und' }))).toBe('Source: auto-detected');
  });

  it('读屏名称：语言 · 领域（· 源语言）· 状态；自定义写描述', () => {
    expect(otherWhat(tz, 'zh', o('x', 'zh-Hans', { status: 'partial' }), false)).toBe('简体中文 · 计算机 · 部分字幕');
    expect(otherWhat(tz, 'zh', o('x', 'zh-Hans'), true)).toBe('简体中文 · 计算机 · 源语言：英语 · 完整字幕');
    expect(otherWhat(tz, 'zh', o('x', 'en', { status: 'in_progress', domain: { id: 'custom', custom_text: '量子计算讲座' } }), false)).toBe('英语 · 量子计算讲座 · 正在生成');
    expect(translate('zh', 'popup.others.useLabel', { what: '简体中文 · 计算机 · 部分字幕' })).toBe('改用这个设置：简体中文 · 计算机 · 部分字幕');
  });

  it('情况 B 那一行：英文 1 种用单数，中日不分', () => {
    expect(othersLine(te, 'en', 1)).toBe('You also have subtitles for this video in 1 other setting');
    expect(othersLine(te, 'en', 2)).toBe('You also have subtitles for this video in 2 other settings');
    expect(othersLine(tz, 'zh', 1)).toBe('这个视频还有 1 种其他设置的字幕');
    expect(othersLine((k, p) => translate('ja', k, p), 'ja', 3)).toBe('この動画には、ほかの設定の字幕が 3 種類あります');
  });
});
