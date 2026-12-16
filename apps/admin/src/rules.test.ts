import { describe, expect, it } from 'vitest';
import { PACKS, fromBrowser, translate } from './i18n';
import { accountOk, alertList, alertProblem, channelOf, endpointOk, fmtAudio, fmtMoney, fmtPrice, fmtSize, mailFormProblems, mailPwProblem, maybeText, modelGroup, modelNameProblem, passwordProblem, priceInput, priceInputOk, rateInputOk, releaseFileProblem, releaseNotesProblems, releaseReasonKey, resolveMenu, tzLabel } from './rules';

// 与后端 GET /admin/rules 同样的规则（数值在后端 config.py 一处定义，这里只用于测试）
const R = { password_min_len: 8, password_max_len: 64, password_pattern: '^[\\x21-\\x7e]+$', password_forbidden: 'admin', account_pattern: '^[a-z0-9._-]{3,32}$' };
const MENUS = ['dashboard', 'ops', 'users', 'content', 'models', 'usage', 'config', 'release', 'perm', 'audit'];

describe('admin password rules (A2)', () => {
  it('order (prototype): required → chars → length → admin → mix → same', () => {
    expect(passwordProblem('', R)).toBe('required');
    expect(passwordProblem('Ab1', R)).toBe('length');
    expect(passwordProblem('a'.repeat(64) + '1', R)).toBe('length');
    expect(passwordProblem('abc defg1', R)).toBe('chars');
    expect(passwordProblem('密码abcdefg1', R)).toBe('chars');
    expect(passwordProblem('abcdefgh', R)).toBe('mix');
    expect(passwordProblem('12345678', R)).toBe('mix');
    expect(passwordProblem('Admin', { ...R, password_min_len: 1 })).toBe('admin');
    expect(passwordProblem('ab cd', R)).toBe('chars'); // 7 位以下且有空格：先说空格（原型）
    expect(passwordProblem('Abcdef12', R, 'Abcdef12')).toBe('same');
    expect(passwordProblem('Abcdef12', R, 'admin')).toBe('');
    expect(passwordProblem('a'.repeat(63) + '1', R)).toBe('');
  });
  it('the forbidden password comes from rules', () => {
    expect(passwordProblem('ADMIN1', { ...R, password_min_len: 1, password_forbidden: 'admin1' })).toBe('admin');
  });
});

describe('admin account rule (A11, Q4 case-insensitive)', () => {
  it('3–32 letters, digits, . - _', () => {
    expect(accountOk('ops01', R)).toBe(true);
    expect(accountOk('Ops.01', R)).toBe(true);
    expect(accountOk('ab', R)).toBe(false);
    expect(accountOk('a'.repeat(33), R)).toBe(false);
    expect(accountOk('has space', R)).toBe(false);
    expect(accountOk('中文', R)).toBe(false);
  });
});

describe('menu routing (A3)', () => {
  it('own menu / denied / unknown → first menu', () => {
    expect(resolveMenu('/perm', MENUS, ['usage', 'perm'])).toEqual({ kind: 'menu', menu: 'perm' });
    expect(resolveMenu('/config', MENUS, ['usage'])).toEqual({ kind: 'denied', menu: 'config' });
    expect(resolveMenu('/', MENUS, ['usage', 'perm'])).toEqual({ kind: 'redirect', menu: 'usage' });
    expect(resolveMenu('/nope', MENUS, ['audit'])).toEqual({ kind: 'redirect', menu: 'audit' });
  });
});

describe('admin language packs (zh, en)', () => {
  const ph = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');
  it('same keys, non-empty, same placeholders', () => {
    expect(Object.keys(PACKS.en).sort()).toEqual(Object.keys(PACKS.zh).sort());
    for (const k of Object.keys(PACKS.zh)) {
      expect(PACKS.zh[k].trim(), k).not.toBe('');
      expect(PACKS.en[k].trim(), k).not.toBe('');
      expect(ph(PACKS.en[k]), k).toBe(ph(PACKS.zh[k]));
    }
  });
  it('no Chinese in English pack', () => {
    for (const [k, v] of Object.entries(PACKS.en)) expect(/[㐀-鿿]/.test(v), `${k} ${v}`).toBe(false);
  });
  it('every menu has a name; every audit action used by F18.1 has a label', () => {
    for (const m of MENUS) expect(PACKS.zh[`nav.${m}`]).toBeTruthy();
    for (const a of ['login', 'login_failed', 'logout', 'password_change', 'admin_create', 'admin_roles', 'admin_disable', 'admin_enable', 'admin_reset_password', 'role_save', 'role_delete', 'access_denied'])
      expect(PACKS.zh[`audit.a.${a}`], a).toBeTruthy();
    for (const a of ['user_disable', 'user_enable', 'user_reset_password']) expect(PACKS.zh[`audit.a.${a}`], a).toBeTruthy(); // F18.2
  });
  it('browser language: Chinese → zh, others → en', () => {
    expect(fromBrowser(['zh-TW'])).toBe('zh');
    expect(fromBrowser(['ja-JP'])).toBe('en');
    expect(fromBrowser([])).toBe('en');
    expect(translate('en', 'login.foot', { n: 5, m: 15 })).toBe('5 wrong attempts in a row lock the account for 15 minutes.');
  });
});

describe('users (F18.2)', () => {
  it('acquisition channel: listed / direct / unknown', () => {
    expect(channelOf({ ref: 'x.com', utm_source: 'tw' }, 'web')).toEqual({ kind: 'list', text: 'x.com · tw' });
    expect(channelOf(null, 'extension')).toEqual({ kind: 'direct' });
    expect(channelOf({}, 'web')).toEqual({ kind: 'direct' });
    expect(channelOf(null, null)).toEqual({ kind: 'unknown' });
  });
  it('statistics time zone label (T2): name + offset, from the zone the server gives', () => {
    expect(tzLabel('Asia/Shanghai', 'zh')).toBe('中国标准时间（GMT+08:00）');
    expect(tzLabel('Asia/Shanghai', 'en')).toBe('China Standard Time (GMT+08:00)');
    expect(tzLabel('Asia/Tokyo', 'en')).toBe('Japan Standard Time (GMT+09:00)');
    expect(tzLabel('Not/AZone', 'en')).toBe('Not/AZone');
  });
  it('status names and the three confirm dialogs have both languages, with the {e} slot for the email', () => {
    for (const s of ['active', 'mustChange', 'disabled']) expect(PACKS.en[`users.st.${s}`]).toBeTruthy();
    for (const k of ['users.disableBody', 'users.enableBody', 'users.resetBody', 'users.newPwBody']) for (const l of ['zh', 'en'] as const) expect(PACKS[l][k], `${l} ${k}`).toContain('{e}');
  });
});

describe('model form rules (A7, F18.4)', () => {
  // 与后端 GET /admin/models 同样的规则（在 models_catalog 一处定义，这里只用于测试）
  const MR = { model_pattern: '^[A-Za-z0-9._:-]+$', model_max_len: 80 };
  const o = (id: string, model: string, position: number, protocol = 'openai_compatible', purpose: 'translation' | 'asr' = 'translation') =>
    ({ id, model, position, protocol, purpose, endpoint: null, tag: null, hint_zh: null, hint_en: null, hint_ja: null, is_default: false, enabled: true, locked: false, version: 1, updated_at: '' }) as const;
  const items = [o('a', 'gpt-4o', 1), o('b', 'gpt-4', 0), o('c', 'gpt-4o', 0, 'gemini')];
  it('name: required → format (letters, digits, . - _ :, max length) → duplicate (case-insensitive, same type only)', () => {
    expect(modelNameProblem('  ', MR, items, 'translation', 'openai_compatible')).toBe('required');
    expect(modelNameProblem('deep seek', MR, items, 'translation', 'openai_compatible')).toBe('format');
    expect(modelNameProblem('模型', MR, items, 'translation', 'openai_compatible')).toBe('format');
    expect(modelNameProblem('x'.repeat(81), MR, items, 'translation', 'openai_compatible')).toBe('format');
    expect(modelNameProblem('x'.repeat(80), MR, items, 'translation', 'openai_compatible')).toBe('');
    expect(modelNameProblem('GPT-4O', MR, items, 'translation', 'openai_compatible')).toBe('dup');
    expect(modelNameProblem('GPT-4O', MR, items, 'translation', 'openai_compatible', 'a')).toBe(''); // 编辑自己
    expect(modelNameProblem('gpt-4o', MR, items, 'translation', 'anthropic')).toBe('');
    expect(modelNameProblem('gpt-4o', MR, items, 'asr', 'openai_compatible')).toBe('');
    expect(modelNameProblem('org.m_v2:latest-1', MR, items, 'translation', 'openai_compatible')).toBe('');
  });
  it('endpoint: empty or https', () => {
    expect(endpointOk('')).toBe(true);
    expect(endpointOk('https://api.groq.com/openai/v1')).toBe(true);
    expect(endpointOk('HTTPS://x.com')).toBe(true);
    expect(endpointOk('http://x.com')).toBe(false);
    expect(endpointOk('https://x .com')).toBe(false);
  });
  it('group sorted by position', () => {
    expect(modelGroup([...items], 'translation', 'openai_compatible').map((x) => x.model)).toEqual(['gpt-4', 'gpt-4o']);
  });
});

describe('usage & cost helpers (F18.5)', () => {
  it('price input: number from 0 to max', () => {
    expect(priceInputOk('0', 100000)).toBe(true);
    expect(priceInputOk('0.075', 100000)).toBe(true);
    expect(priceInputOk(' 4.5 ', 100000)).toBe(true);
    expect(priceInputOk('', 100000)).toBe(false);
    expect(priceInputOk('-1', 100000)).toBe(false);
    expect(priceInputOk('abc', 100000)).toBe(false);
    expect(priceInputOk('1e3', 100000)).toBe(false);
    expect(priceInputOk('100001', 100000)).toBe(false);
  });
  it('rate input must be above 0', () => {
    expect(rateInputOk('6.6927', 100000)).toBe(true);
    expect(rateInputOk('0', 100000)).toBe(false);
  });
  it('price display keeps small prices', () => {
    expect(fmtPrice(0.75)).toBe('$0.75');
    expect(fmtPrice(0.04 / 60)).toBe('$0.000666667');
    expect(fmtPrice(30)).toBe('$30');
    expect(fmtPrice(null)).toBe('—');
    expect(priceInput(0.04 / 60)).toBe('0.000666667');
    expect(priceInput(null)).toBe('');
  });
  it('audio duration like the prototype', () => {
    expect(fmtAudio(null)).toBe('—');
    expect(fmtAudio(0)).toBe('0 min');
    expect(fmtAudio(90_000)).toBe('2 min');
    expect(fmtAudio(5_400_000)).toBe('1.5 h');
  });
  it('every usage.* key exists in both languages', () => {
    const zhKeys = Object.keys(PACKS.zh).filter((k) => k.startsWith('usage.'));
    expect(zhKeys.length).toBeGreaterThan(70);
    expect(zhKeys.filter((k) => !(k in PACKS.en))).toEqual([]);
  });
});

describe('money (F18.5)', () => {
  it('two decimals, small amounts not shown as 0', () => {
    expect(fmtMoney(1.2345, 'USD')).toBe('$1.23');
    expect(fmtMoney(0, 'CNY')).toBe('¥0.00');
    expect(fmtMoney(0.00421, 'USD')).toBe('$0.0042');
  });
});

describe('mail settings form (F18.6, A9)', () => {
  // 与后端 GET /admin/config/mail 的 rules 同样的数字（后端 vco/domain/mail.py 一处定义，这里只用于测试）
  const rules = { modes: ['smtp', 'off'], securities: ['starttls', 'ssl', 'none'], host_max: 255, user_max: 255, password_max: 255, from_max: 320, port_min: 1, port_max: 65535, alert_to_max: 10 };
  const saved = { source: 'admin', status: 'ok', mode: 'smtp', host: 'smtp.example.com', port: 587, security: 'starttls', username: 'u', password_mask: '••••', from_addr: 'VCO <a@example.com>', register_notice: true, alert_to: [] as string[], last_test: null, version: 3, rules } as const;
  const env = { ...saved, source: 'env', password_mask: null } as const;
  const f = (o: Partial<Parameters<typeof mailFormProblems>[1]> = {}) => ({ mode: 'smtp' as const, host: 'smtp.example.com', port: '587', security: 'starttls', username: 'u', password: '', from: 'VCO <a@example.com>', ...o });

  it('ok when nothing changed and saved password is kept', () => {
    expect(mailFormProblems(saved, f())).toEqual({});
  });
  it('required host, port 1–65535, sender must contain an address, no spaces', () => {
    expect(mailFormProblems(saved, f({ host: ' ' }))['s-host']).toBe('common.required');
    expect(mailFormProblems(saved, f({ host: 'smtp example.com', password: 'p' }))['s-host']).toBe('config.errHost');
    expect(mailFormProblems(saved, f({ host: 'smtp.example.com/x', password: 'p' }))['s-host']).toBe('config.errHost');
    for (const port of ['0', '65536', 'abc', '5.5', '']) expect(mailFormProblems(saved, f({ port, password: 'p' }))['s-port']).toBe('config.errPort');
    for (const port of ['1', '465', '65535']) expect(mailFormProblems(saved, f({ port, password: 'p' }))['s-port']).toBeUndefined();
    expect(mailFormProblems(saved, f({ from: 'VCO' }))['s-from']).toBe('config.errFrom');
    expect(mailFormProblems(saved, f({ from: 'no-reply@example.com' }))['s-from']).toBeUndefined();
    expect(mailFormProblems(saved, f({ username: 'a b', password: 'p' }))['s-user']).toBe('config.errUser');
    expect(mailFormProblems(saved, f({ username: '用户', password: 'p' }))['s-user']).toBe('config.errUser'); // 只能英文字母、数字和符号（审查中-1）
    expect(mailFormProblems(saved, f({ password: '密码' }))['s-pw']).toBe('config.errPw');
    expect(mailFormProblems(saved, f({ password: 'pass word!' }))['s-pw']).toBeUndefined(); // 密码可以有空格
  });
  it('off mode checks nothing', () => {
    expect(mailFormProblems(saved, f({ mode: 'off', host: '', port: '0', from: '' }))).toEqual({});
  });
  it('Q2: re-enter password when server, port, encryption or username changes', () => {
    for (const o of [{ host: 'other.example.com' }, { port: '465' }, { security: 'ssl' }, { username: 'v' }]) expect(mailPwProblem(saved, f(o))).toBe('changed');
    expect(mailPwProblem(saved, f({ host: 'SMTP.example.com' }))).toBe(''); // 地址不分大小写
    expect(mailPwProblem(saved, f({ host: 'other.example.com', password: 'p' }))).toBe('');
    expect(mailPwProblem(saved, f({ username: '' }))).toBe(''); // 不登录不需要密码
    expect(mailPwProblem(env, f())).toBe('missing'); // 服务器配置文件里的密码不复制到后台
    expect(mailFormProblems(env, f())['s-pw']).toBe('config.pwMissing');
  });
});

describe('release (A10, F18.7)', () => {
  it('file: must end with .zip, at most max MB (Q7); the rest is checked by the backend', () => {
    expect(releaseFileProblem('vco-extension-0.3.0.zip', 1000, 20)).toBe('');
    expect(releaseFileProblem('VCO.ZIP', 20 * 1024 * 1024, 20)).toBe('');
    expect(releaseFileProblem('vco.crx', 10, 20)).toBe('not_zip');
    expect(releaseFileProblem('zip', 10, 20)).toBe('not_zip');
    expect(releaseFileProblem('a.zip', 20 * 1024 * 1024 + 1, 20)).toBe('too_large');
  });
  it('notes: Chinese and English required, Japanese optional', () => {
    expect(releaseNotesProblems({ zh: '中', en: 'en', ja: '' })).toEqual([]);
    expect(releaseNotesProblems({ zh: ' ', en: '', ja: '日' })).toEqual(['n-zh', 'n-en']);
    expect(releaseNotesProblems({ zh: '中', en: '  ', ja: '' })).toEqual(['n-en']);
  });
  it('every backend reason has text in both languages', () => {
    const reasons = ['too_large', 'not_zip', 'unsafe_path', 'no_manifest', 'bad_manifest', 'bad_version', 'not_newer', 'used_before', 'no_key', 'wrong_origin', 'origin_count', 'dev_build', 'published', 'file_missing'];
    for (const lang of ['zh', 'en'] as const) for (const r of reasons) expect(PACKS[lang][releaseReasonKey(r)], `${lang} ${r}`).toBeTruthy();
    expect(releaseReasonKey('not_zip')).toBe('release.errZip');
    expect(translate('zh', releaseReasonKey('used_before'), { v: '0.3.0', m: '0.3.1' })).toContain('0.3.1');
  });
  it('size like the install page', () => {
    expect(fmtSize(239593)).toBe('234 KB');
    expect(fmtSize(5 * 1024 * 1024)).toBe('5.0 MB');
  });
});

describe('uncertain (may be charged) text (A3b, PROTO-002-v6)', () => {
  const tz = (k: string, v?: Record<string, string | number>) => translate('zh', k, v);
  const te = (k: string, v?: Record<string, string | number>) => translate('en', k, v);
  const num = (n: number) => n.toLocaleString('en-US');
  const m = (calls: number, usd: number | null, no_usage = 0, no_price = 0) => ({ calls, usd, no_usage, no_price });
  it('count + approximate amount; CNY in brackets when a rate is given', () => {
    expect(maybeText(m(3, 0.00093), tz, num, 6.6927)).toBe('3 次 · 约 $0.00093（¥0.0062）');
    expect(maybeText(m(3, 0.04), te, num)).toBe('3 · ≈ $0.04');
  });
  it('part / all not estimable', () => {
    expect(maybeText(m(145, 0.04, 6, 4), tz, num)).toBe('145 次 · 约 $0.04（其中 10 次算不出金额）');
    expect(maybeText(m(2, null, 1, 1), tz, num)).toBe('2 次 · 算不出金额');
    expect(maybeText(m(2, null, 1, 1), te, num)).toBe('2 · can’t be estimated');
  });
  it('a model priced at 0 still shows the amount (review low-3)', () => {
    expect(maybeText(m(2, 0, 1, 0), tz, num)).toBe('2 次 · 约 $0.00（其中 1 次算不出金额）');
  });
});

describe('alert email recipients (ISS-181 S4 revision 3, PROTO-002-v8)', () => {
  it('splits on commas / new lines, trims, lowercases, de-duplicates', () => {
    expect(alertList(' OPS@Example.com,\noncall@example.com；ops@example.com ,, ')).toEqual(['ops@example.com', 'oncall@example.com']);
    expect(alertList('')).toEqual([]);
  });
  it('points at the first bad address; at most max', () => {
    expect(alertProblem(['a@example.com', 'nope', 'x@'], 10)).toEqual({ key: 'config.errAlertTo', e: 'nope' });
    expect(alertProblem(Array.from({ length: 11 }, (_, i) => `a${i}@example.com`), 10)).toEqual({ key: 'config.errAlertToMax' });
    expect(alertProblem(['a@example.com'], 10)).toBeNull();
  });
});

