import { describe, expect, it } from 'vitest';
import { EMPTY_CATALOG, defaultModel, endpointFor, hintText, isAutoEndpoint, modelsFor, protocolsFor, type Catalog, type ModelChoice } from './modelOptions';

const h = (zh: string | null, en: string | null, ja: string | null) => ({ zh, en, ja });
const m = (purpose: 'translation' | 'asr', protocol: string, model: string, over: Partial<ModelChoice> = {}): ModelChoice => ({ purpose, protocol, model, endpoint: null, tag: null, hint: h(null, null, null), is_default: false, ...over });
const C: Catalog = {
  items: [
    m('translation', 'openai_compatible', 'gpt-4'),
    m('translation', 'openai_compatible', 'gpt-4o-mini', { is_default: true }),
    m('asr', 'openai_compatible', 'whisper-1', { is_default: true, tag: 'usable', hint: h('中文', 'English', null) }),
    m('asr', 'openai_compatible', 'whisper-large-v3-turbo', { endpoint: 'https://api.groq.com/openai/v1', tag: 'recommended' }),
  ],
  protocols: { translation: ['openai_compatible', 'gemini', 'anthropic'], asr: ['openai_compatible', 'whisperx'] },
  endpoints: { openai_compatible: 'https://api.openai.com/v1', gemini: 'https://generativelanguage.googleapis.com', anthropic: 'https://api.anthropic.com', whisperx: '' },
};

describe('model options from the admin list (F18.4)', () => {
  it('lists in order per purpose and type', () => {
    expect(modelsFor(C, 'translation', 'openai_compatible')).toEqual(['gpt-4', 'gpt-4o-mini']);
    expect(modelsFor(C, 'translation', 'gemini')).toEqual([]);
  });
  it('default: the marked one, else the first, else empty (type it in)', () => {
    expect(defaultModel(C, 'translation', 'openai_compatible')).toBe('gpt-4o-mini');
    const noDefault = { ...C, items: C.items.map((x) => ({ ...x, is_default: false })) };
    expect(defaultModel(noDefault, 'translation', 'openai_compatible')).toBe('gpt-4');
    expect(defaultModel(C, 'translation', 'gemini')).toBe('');
  });
  it('hint: UI language, else English', () => {
    const w1 = C.items[2];
    expect(hintText(w1, 'zh')).toBe('中文');
    expect(hintText(w1, 'ja')).toBe('English');
    expect(hintText(undefined, 'zh')).toBe('');
    expect(hintText(C.items[0], 'en')).toBe('');
  });
  it('endpoint follows the model, else the official address of the type', () => {
    expect(endpointFor(C, 'asr', 'openai_compatible', 'whisper-large-v3-turbo')).toBe('https://api.groq.com/openai/v1');
    expect(endpointFor(C, 'asr', 'openai_compatible', 'whisper-1')).toBe('https://api.openai.com/v1');
    expect(endpointFor(C, 'translation', 'gemini', 'typed-in')).toBe('https://generativelanguage.googleapis.com');
  });
  it('auto-filled endpoints are replaced, user ones are kept', () => {
    expect(isAutoEndpoint(C, '')).toBe(true);
    expect(isAutoEndpoint(C, 'https://api.openai.com/v1/')).toBe(true);
    expect(isAutoEndpoint(C, 'https://api.groq.com/openai/v1')).toBe(true);
    expect(isAutoEndpoint(C, 'https://my.example.com/v1')).toBe(false);
  });
  it('types: the listed ones plus a saved type that is no longer listed', () => {
    expect(protocolsFor(C, 'asr')).toEqual(['openai_compatible', 'whisperx']);
    expect(protocolsFor(C, 'asr', 'gemini')).toEqual(['openai_compatible', 'whisperx', 'gemini']);
    expect(protocolsFor(C, 'asr', 'whisperx')).toEqual(['openai_compatible', 'whisperx']);
  });
  it('list could not be read (Q5): nothing to pick, the saved type still shows', () => {
    expect(modelsFor(EMPTY_CATALOG, 'translation', 'openai_compatible')).toEqual([]);
    expect(protocolsFor(EMPTY_CATALOG, 'translation', 'anthropic')).toEqual(['anthropic']);
    expect(isAutoEndpoint(EMPTY_CATALOG, 'https://api.openai.com/v1')).toBe(false);
  });
});
