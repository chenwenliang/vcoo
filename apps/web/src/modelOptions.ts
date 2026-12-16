/** 设置页可选模型（F18.4）：清单来自 GET /model-options（后台“模型管理”维护，后端一处定义服务类型与官方地址）。
 *  读不出来时（断网等，Q5）用空清单：下拉只剩“其他模型…”，已保存的配置照常显示。 */
import type { Schemas } from '@vco/contracts';

export type ModelChoice = Schemas['ModelChoice'];
export type Catalog = Schemas['ModelChoiceList'] & { failed?: boolean };
type Purpose = 'translation' | 'asr';

export const EMPTY_CATALOG: Catalog = { items: [], protocols: {}, endpoints: {}, failed: true };

export function choicesFor(c: Catalog, purpose: Purpose, protocol: string): ModelChoice[] {
  return c.items.filter((x) => x.purpose === purpose && x.protocol === protocol);
}

export function modelsFor(c: Catalog, purpose: Purpose, protocol: string): string[] {
  return choicesFor(c, purpose, protocol).map((x) => x.model);
}

/** 新建配置时默认选中：后台设为默认的；它被停用（不在清单里）时用这一组第一个；一个都没有为空（手填）。 */
export function defaultModel(c: Catalog, purpose: Purpose, protocol: string): string {
  const list = choicesFor(c, purpose, protocol);
  return (list.find((x) => x.is_default) ?? list[0])?.model ?? '';
}

export function choiceOf(c: Catalog, purpose: Purpose, protocol: string, model: string): ModelChoice | undefined {
  return choicesFor(c, purpose, protocol).find((x) => x.model === model);
}

/** 选中时的提示：当前界面语言的；没写这种语言时用英文（日文可不填，PLAN-010-v1-F18.4）。 */
export function hintText(m: ModelChoice | undefined, lang: string): string {
  if (!m) return '';
  const h = m.hint as Record<string, string | null>;
  return h[lang] || h.en || '';
}

/** 服务类型的下拉：这个用途能选的；以前保存过、现在不再列出的（如 Gemini 原生识别）照常加在后面。 */
export function protocolsFor(c: Catalog, purpose: Purpose, saved?: string): string[] {
  const list = c.protocols[purpose] ?? [];
  return saved && !list.includes(saved) ? [...list, saved] : list;
}

/** 选模型时自动填的地址：后台给这个模型填的（如 Groq），没填用服务类型的官方地址。 */
export function endpointFor(c: Catalog, purpose: Purpose, protocol: string, model: string): string {
  return choiceOf(c, purpose, protocol, model)?.endpoint ?? c.endpoints[protocol] ?? '';
}

/** 地址为空或仍是自动填入的（某个官方地址或清单里某个模型的地址）：切换服务类型 / 模型时跟着换；用户自己填的不覆盖。 */
export function isAutoEndpoint(c: Catalog, e: string): boolean {
  const v = e.trim().replace(/\/+$/, '');
  if (v === '') return true;
  return Object.values(c.endpoints).includes(v) || c.items.some((x) => x.endpoint === v);
}
