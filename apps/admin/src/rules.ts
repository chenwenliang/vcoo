/** 后台网站的即时提示规则（F18.1）。数字与字符范围都来自 GET /admin/rules（后端一处定义）；后端提交时再检查一遍。 */

import type { Schemas } from '@vco/contracts';

export type AdminRules = Schemas['AdminRules'];

export type PwProblem = 'required' | 'length' | 'chars' | 'mix' | 'admin' | 'same' | '';

/** 与后端 vco/domain/admin.py password_problem 同样的顺序（照已确认原型）：字符 → 长度 → 不能是 admin → 字母和数字 → 与当前相同。 */
export function passwordProblem(v: string, r: Pick<AdminRules, 'password_min_len' | 'password_max_len' | 'password_pattern' | 'password_forbidden'>, current?: string): PwProblem {
  if (!v) return 'required';
  if (!new RegExp(r.password_pattern).test(v)) return 'chars';
  if (v.length < r.password_min_len || v.length > r.password_max_len) return 'length';
  if (v.toLowerCase() === r.password_forbidden.toLowerCase()) return 'admin';
  if (!/[A-Za-z]/.test(v) || !/[0-9]/.test(v)) return 'mix';
  if (current !== undefined && v === current) return 'same';
  return '';
}

export const PW_MESSAGE: Record<Exclude<PwProblem, ''>, string> = {
  required: 'common.required',
  length: 'pw.errLen',
  chars: 'pw.errChars',
  mix: 'pw.errMix',
  admin: 'pw.errAdmin',
  same: 'pw.errSame',
};

/** 账号不分大小写（F18.1 Q4）：按小写检查。 */
export function accountOk(v: string, r: Pick<AdminRules, 'account_pattern'>): boolean {
  return new RegExp(r.account_pattern).test(v.trim().toLowerCase());
}

/** 地址里的菜单 → 该显示什么：有权限的菜单 / 没有权限 / 不认识的地址回到第一个菜单。 */
export function resolveMenu(path: string, all: string[], mine: string[]): { kind: 'menu' | 'denied'; menu: string } | { kind: 'redirect'; menu: string | null } {
  const menu = path.replace(/^\/+/, '').split('/')[0];
  if (!all.includes(menu)) return { kind: 'redirect', menu: mine[0] ?? null };
  return mine.includes(menu) ? { kind: 'menu', menu } : { kind: 'denied', menu };
}

/** 用户详情里的获取渠道（F18.2）：有来源域名 / 推广参数就列出来；没有但知道注册入口 = 直接访问；
 *  F18.1b 之前注册的（入口也没记）= 未知。 */
export function channelOf(acquisition: Record<string, string> | null | undefined, signupVia: string | null | undefined): { kind: 'list'; text: string } | { kind: 'direct' | 'unknown' } {
  const parts = acquisition ? Object.values(acquisition).filter(Boolean) : [];
  if (parts.length) return { kind: 'list', text: parts.join(' · ') };
  return { kind: signupVia ? 'direct' : 'unknown' };
}

/** 统计时区的名称与时差（T2：写明“本月”按哪个时区），如“中国标准时间（GMT+08:00）”；时区本身由后端 stats_timezone 给出。 */
export function tzLabel(tz: string, lang: string): string {
  const loc = lang === 'zh' ? 'zh-CN' : 'en-US';
  const part = (style: 'long' | 'longOffset') => new Intl.DateTimeFormat(loc, { timeZone: tz, timeZoneName: style }).formatToParts(new Date()).find((x) => x.type === 'timeZoneName')?.value ?? tz;
  try {
    return lang === 'zh' ? `${part('long')}（${part('longOffset')}）` : `${part('long')} (${part('longOffset')})`;
  } catch {
    return tz;
  }
}

type ModelOption = Schemas['ModelOptionOut'];

/** 模型管理表单的即时提示（F18.4）：名称格式与长度来自 GET /admin/models（后端 models_catalog 一处定义）；
 *  同一用途 + 服务类型下不分大小写不能重复（编辑时不和自己比）。后端提交时再检查一遍。 */
export function modelNameProblem(v: string, r: { model_pattern: string; model_max_len: number }, items: ModelOption[], purpose: string, protocol: string, selfId?: string): '' | 'required' | 'format' | 'dup' {
  const m = v.trim();
  if (!m) return 'required';
  if (m.length > r.model_max_len || !new RegExp(r.model_pattern).test(m)) return 'format';
  if (items.some((x) => x.id !== selfId && x.purpose === purpose && x.protocol === protocol && x.model.toLowerCase() === m.toLowerCase())) return 'dup';
  return '';
}

/** 默认服务地址：可不填；填了必须是 https:// 开头、没有空格（其余由后端规范化后检查）。 */
export function endpointOk(v: string): boolean {
  const e = v.trim();
  return !e || /^https:\/\/\S+$/i.test(e);
}

/** 一组里按排序号排好（后端已排，这里为调整顺序后的本地显示）。 */
export function modelGroup(items: ModelOption[], purpose: string, protocol: string): ModelOption[] {
  return items.filter((x) => x.purpose === purpose && x.protocol === protocol).sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
}

/** 价格输入（F18.5）：不小于 0、不超过 max（后端 pricing.PRICE_MAX，经 GET /admin/prices 给出）的数字；空不算。后端保存时再检查一遍。 */
export function priceInputOk(v: string, max: number): boolean {
  const s = v.trim();
  if (!/^\d+(\.\d+)?$/.test(s)) return false;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 && n <= max;
}

/** 汇率输入（F18.5 Q2）：大于 0、不超过 max 的数字。 */
export function rateInputOk(v: string, max: number): boolean {
  return priceInputOk(v, max) && Number(v.trim()) > 0;
}

/** 价格显示：美元，最多 6 位有效数字、去掉末尾的 0（如 $0.75、$0.000666667），不四舍五入成 0。 */
export function fmtPrice(n: number | null | undefined): string {
  if (n == null) return '—';
  return `$${Number(n.toPrecision(6))}`;
}

/** 编辑框里预填的价格：同样最多 6 位有效数字。 */
export function priceInput(n: number | null | undefined): string {
  return n == null ? '' : String(Number(n.toPrecision(6)));
}

/** 声音时长（照原型）：1 小时以上写“x.x h”，否则写整分钟“x min”。 */
export function fmtAudio(ms: number | null | undefined): string {
  if (ms == null) return '—';
  const s = ms / 1000;
  return s >= 3600 ? `${(s / 3600).toFixed(1)} h` : `${Math.round(s / 60)} min`;
}

/** 费用（F18.5 用量汇总）：两位小数；不到 0.01 的写两位有效数字（如 $0.0042），不显示成 0。符号：美元 $、人民币 ¥。 */
export function fmtMoney(n: number, cur: 'USD' | 'CNY'): string {
  const sym = cur === 'USD' ? '$' : '¥';
  return n > 0 && n < 0.01 ? `${sym}${Number(n.toPrecision(2))}` : `${sym}${n.toFixed(2)}`;
}

/** 可能收费的写法（PLAN-015-v1-A3b Q2，原型 PROTO-002-v6）：次数 + 能算出的约数金额；算不出的写明。给了 rate 就在括号里写人民币参考。 */
export function maybeText(m: Schemas['CostMaybe'], t: (k: string, v?: Record<string, string | number>) => string, num: (n: number) => string, rate?: number): string {
  const cant = m.no_usage + m.no_price;
  const n = t('fee.n', { n: num(m.calls) });
  const usd = m.usd;
  const amt = usd != null ? (rate != null ? t('fee.amtCny', { u: fmtMoney(usd, 'USD'), c: fmtMoney(usd * rate, 'CNY') }) : t('fee.amt', { v: fmtMoney(usd, 'USD') })) : '';
  if (!cant) return amt ? `${n} · ${amt}` : n;
  if (cant === m.calls) return `${n} · ${t('fee.cantAll')}`;
  return `${n} · ${amt}${t('fee.cantPart', { k: num(cant) })}`;
}

// ---------------- 配置管理 · 发信（F18.6） ----------------

type MailData = Schemas['MailSettingsOut'];
export interface MailFormIn {
  mode: 'smtp' | 'off' | null;
  host: string;
  port: string;
  security: string;
  username: string;
  password: string;
}

/** 要不要重新填密码（与后端 mail_settings._password_for 同样的判断，后端为准，Q2）：
 *  SMTP 且填了账号、没填密码时，只有后台已保存过密码、且服务器 / 端口 / 加密方式 / 账号都没改才沿用。 */
export function mailPwProblem(d: MailData, f: MailFormIn): '' | 'changed' | 'missing' {
  if (f.mode !== 'smtp' || !f.username.trim() || f.password) return '';
  if (d.source !== 'admin' || !d.password_mask) return 'missing';
  const same = d.host.toLowerCase() === f.host.trim().toLowerCase() && String(d.port) === f.port.trim() && d.security === f.security && d.username === f.username.trim();
  return same ? '' : 'changed';
}

/** 发信表单的即时检查（与后端 vco/domain/mail.py 同样的规则，后端为准）：返回 字段 → 文字键。不发信时服务器各项不检查。 */
export function mailFormProblems(d: MailData, f: MailFormIn & { from: string }): Record<string, string> {
  const e: Record<string, string> = {};
  if (f.mode !== 'smtp') return e;
  const r = d.rules;
  const host = f.host.trim();
  if (!host) e['s-host'] = 'common.required';
  else if (host.length > r.host_max || /[\s/?#@]/.test(host)) e['s-host'] = 'config.errHost';
  const p = Number(f.port.trim());
  if (!/^\d+$/.test(f.port.trim()) || p < r.port_min || p > r.port_max) e['s-port'] = 'config.errPort';
  if (!/^[\x21-\x7e]*$/.test(f.username.trim())) e['s-user'] = 'config.errUser'; // 只能英文字母、数字和符号（SMTP 登录按 ASCII 发送）
  if (!/^[\x20-\x7e]*$/.test(f.password)) e['s-pw'] = 'config.errPw';
  if (!/[^\s@<]+@[^\s@>]+\.[^\s@>]+/.test(f.from.trim())) e['s-from'] = 'config.errFrom'; // 与原型同样的即时提示；后端按标准写法再检查
  const pw = mailPwProblem(d, f);
  if (pw && !e['s-pw']) e['s-pw'] = pw === 'changed' ? 'config.pwRequired' : 'config.pwMissing';
  return e;
}

/** 告警邮件收件人（ISS-181 S4 修订 3，原型 PROTO-002-v8）：逗号、分号或换行分开，去掉空的、统一小写、去重（保持先后）。 */
export function alertList(v: string): string[] {
  return [...new Set(v.split(/[\s,，;；]+/).map((x) => x.trim().toLowerCase()).filter(Boolean))];
}

/** 收件人的即时提示：第一个格式不对的地址，或超过上限（后端保存时按标准写法再检查一遍）。 */
export function alertProblem(list: string[], max: number): { key: string; e?: string } | null {
  const bad = list.find((x) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x));
  if (bad) return { key: 'config.errAlertTo', e: bad };
  if (list.length > max) return { key: 'config.errAlertToMax' };
  return null;
}

// ---------------- 发布管理（F18.7） ----------------

/** 选中的文件先在网页上挡住两种（原型：不是 .zip；Q7：超过上限）；其余以后端检查为准。 */
export function releaseFileProblem(name: string, size: number, maxMb: number): '' | 'not_zip' | 'too_large' {
  if (!/\.zip$/i.test(name)) return 'not_zip';
  if (size > maxMb * 1024 * 1024) return 'too_large';
  return '';
}

/** 更新说明：中文、英文必填（日文可不填）；返回有问题的输入框编号。 */
export function releaseNotesProblems(notes: { zh: string; en: string; ja: string }): string[] {
  return (['zh', 'en'] as const).filter((k) => !notes[k].trim()).map((k) => `n-${k}`);
}

// 原型里已有文字的三种原因沿用原型的键，其余见 release.err.*（后端 vco/domain/release.py REASONS，另有 published、file_missing）
const RELEASE_REASON_KEY: Record<string, string> = { not_zip: 'release.errZip', no_manifest: 'release.errManifest', not_newer: 'release.errVersion' };

export function releaseReasonKey(reason: string): string {
  return RELEASE_REASON_KEY[reason] ?? `release.err.${reason}`;
}

export function fmtSize(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;
}
