import { languageName, type UiLang } from '@vco/i18n';
import type { Schemas } from '@vco/contracts';
import { sourceLanguageText } from './srcLang';

type Entry = Schemas['LibraryEntry'];
type T = (k: string, v?: Record<string, string | number>) => string;

/** 资料库按视频合并（F10.6，原型 v10）：卡片与详情页签共用的文字，只写这一处 */

/** 卡片语言：“英语 → 简体中文、日语、韩语”；原文不同“日语 / 英语 → 简体中文”；超过 3 种“… 等 5 种” */
export function langSummary(t: T, lang: UiLang, vs: Entry[]): string {
  const srcs = [...new Set(vs.map((v) => sourceLanguageText(t, lang, v)))];
  const tgts = [...new Set(vs.map((v) => v.target_language))];
  const list = tgts
    .slice(0, 3)
    .map((l) => languageName(lang, l))
    .join(t('common.sep'));
  return `${srcs.join(' / ')} → ${tgts.length > 3 ? t('grp.more', { list, n: tgts.length }) : list}`;
}

/** 一份的名字：目标语言；同一目标语言不止一份时，用原文（或领域）区分 */
export function versionLabel(t: T, lang: UiLang, v: Entry, vs: Entry[]): string {
  const base = languageName(lang, v.target_language);
  const same = vs.filter((x) => x.target_language === v.target_language);
  if (same.length < 2) return base;
  if (new Set(same.map((x) => sourceLanguageText(t, lang, x))).size > 1) return `${base} · ${t('grp.from', { l: sourceLanguageText(t, lang, v) })}`;
  return `${base} · ${v.domain.id === 'custom' ? (v.domain.custom_text ?? '') : t(`domain.${v.domain.id}`)}`;
}

/** 一份的进度：完整 / 87%（不完整最多 99%）/ 总长不知道时“02:10”；任务卡住时“需要处理”（F10.7，ISS-068） */
export function pctText(t: T, v: Entry, fmtTime: (ms: number) => string): string {
  if (v.job?.status === 'blocked') return t('job.blocked');
  const c = v.coverage;
  if (c.complete) return t('cov.complete');
  return c.percent != null ? `${c.percent}%` : fmtTime(c.processed_ms);
}
