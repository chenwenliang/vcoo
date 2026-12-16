import type { ReactNode } from 'react';
import { type Schemas } from '@vco/contracts';
import { HTML_LANG, type UiLang } from '@vco/i18n';
import { useI18n } from '@vco/ui';

type Usage = Schemas['VersionUsage'];
type Row = Schemas['UsageRow'];
type Maybe = Schemas['UsageMaybe'];
type T = ReturnType<typeof useI18n>['t'];

/** 金额：货币、汇率、小数位都来自后台价格表（数据库，F18.5；不在网站另写一份）；符号统一用窄写法（¥ / $，与原型 v13 一致） */
export function moneyOf(u: Usage, lang: UiLang) {
  const cur = u.currencies[lang] ?? u.currencies.en;
  const rate = u.rates[cur.code] ?? 1;
  const fmt = (v: number, opts: Intl.NumberFormatOptions) => new Intl.NumberFormat('en', { style: 'currency', currency: cur.code, currencyDisplay: 'narrowSymbol', ...opts }).format(v);
  return {
    code: cur.code,
    rate,
    /** 合计：按货币的小数位；不到最小单位时 under 为“不到 …”的那个最小单位 */
    total: (usd: number) => {
      const v = usd * rate;
      const unit = 10 ** -cur.decimals;
      const fixed = (x: number) => fmt(x, { minimumFractionDigits: cur.decimals, maximumFractionDigits: cur.decimals });
      return v > 0 && v < unit ? { under: true, text: fixed(unit) } : { under: false, text: fixed(v) };
    },
    /** 单价：不到 1 的保留 3 位有效数字（如每分钟 ¥0.0402） */
    unit: (usd: number) => {
      const v = usd * rate;
      return v >= 1 ? fmt(v, { minimumFractionDigits: cur.decimals, maximumFractionDigits: cur.decimals }) : fmt(v, { maximumSignificantDigits: 3 });
    },
  };
}

/** 价格抄录日期（YYYY-MM-DD）按界面语言写，带年份 */
function dayText(lang: UiLang, day: string) {
  const d = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? day : new Intl.DateTimeFormat(HTML_LANG[lang], { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' }).format(d);
}

function bigNum(t: T, lang: UiLang, n: number) {
  if (lang === 'en') return n.toLocaleString('en-US');
  return n >= 10000 ? t('use.wan', { n: (n / 10000).toFixed(1).replace(/\.0$/, '') }) : n.toLocaleString(lang === 'ja' ? 'ja-JP' : 'zh-CN');
}

function durText(t: T, ms: number) {
  const sec = Math.round(ms / 1000);
  return t('use.dur', { m: Math.floor(sec / 60), s: sec % 60 });
}

function RowText({ r }: { r: Row }) {
  const { t, lang } = useI18n();
  const model = r.model ? <span translate="no">{r.model}</span> : <span className="muted" data-nomodel>{t('use.noModel')}</span>;
  return (
    <dd>
      {model} · {r.purpose === 'translate' ? t('use.tokens', { i: bigNum(t, lang, r.tokens_in), o: bigNum(t, lang, r.tokens_out) }) : durText(t, r.audio_ms)}
      {r.self_hosted ? (
        <>
          {' · '}
          <span data-self>{t('use.self')}</span>
        </>
      ) : !r.priced ? (
        <>
          {' · '}
          <span className="muted" data-noprice>
            {t('use.noPrice')}
          </span>
        </>
      ) : null}
    </dd>
  );
}

/** “可能收费”括号里的写法（PLAN-015-v1-A3b Q2，原型 v25）：能算出的约数金额；算不出的写“用量不明” / “没有参考价格” */
export function maybeAmount(t: T, mb: Maybe, money: ReturnType<typeof moneyOf>) {
  const cant = mb.no_usage + mb.no_price;
  let v = '';
  if (mb.usd != null) {
    const s = money.total(mb.usd);
    v = s.under ? t('use.under', { v: s.text }) : t('use.about', { v: s.text });
  }
  if (v && !cant) return v;
  if (v) return t('use.maybePart', { v, k: cant });
  if (mb.no_usage && !mb.no_price) return t('use.maybeUnknown');
  if (mb.no_price && !mb.no_usage) return t('use.maybeNoPrice');
  return t('use.maybeNone');
}

/** 详情右侧“用了多少”（F10.9，原型 v11 / v13；A3b 起只算已确认收费，可能收费另写一行，原型 v25）：当前页签这一份；包含第一次生成和之后每次接着生成 */
export function UsagePanel({ u }: { u: Usage }) {
  const { t, lang } = useI18n();
  const wrap = (body: ReactNode) => (
    <div className="panel aside-panel usage" data-usage>
      <h3>{t('use.title')}</h3>
      {body}
    </div>
  );
  if (u.state !== 'detail') {
    const key = u.state === 'shared' ? 'use.shared' : u.state === 'none' ? 'use.none' : 'use.empty';
    return wrap(
      <p className="small muted" data-usage-state={u.state}>
        {t(key)}
      </p>,
    );
  }
  const m = moneyOf(u, lang);
  const sum = m.total(u.usd_total ?? 0);
  const value = sum.under ? t('use.under', { v: sum.text }) : sum.text;
  // 都没有参考价格：不写 0；不到最小单位：直接写“不到 ¥0.01”（不再加“约”）
  const cost =
    u.usd_total == null && u.has_unpriced
      ? t('use.noPrice')
      : u.has_unpriced
        ? sum.under
          ? t('use.underPart', { v: sum.text })
          : t('use.partOnly', { v: value })
        : sum.under
          ? value
          : t('use.about', { v: value });
  const mb = u.maybe;
  // 估算用到的价格：已确认收费的各模型，再加只在可能收费里用到的模型
  const priced = u.rows.filter((r) => r.priced && r.price).map((r) => ({ purpose: r.purpose, model: r.model, price: r.price! }));
  const used = [...priced, ...mb.prices.filter((x) => !priced.some((r) => r.purpose === x.purpose && r.model === x.model))];
  const how = used.map((r) => (r.purpose === 'translate' ? t('use.priceTr', { m: r.model ?? '', a: m.unit(r.price.usd_in ?? 0), b: m.unit(r.price.usd_out ?? 0) }) : t('use.priceAsr', { m: r.model ?? '', a: m.unit(r.price.usd_minute ?? 0) })));
  return wrap(
    <>
      {u.rows.length ? (
        <dl className="info-list usage-list">
          {u.rows.map((r, i) => (
            <RowGroup key={i} r={r} />
          ))}
          <dt>{t('use.cost')}</dt>
          <dd>
            <b data-cost>{cost}</b>
          </dd>
        </dl>
      ) : null}
      {mb.calls ? (
        <p className="small usage-maybe" data-maybe={mb.calls}>
          {t(u.rows.length ? 'use.maybe' : 'use.maybeOnly', { n: mb.calls, v: maybeAmount(t, mb, m) })}
        </p>
      ) : null}
      <p className="small muted">{u.runs > 1 ? t('use.runs', { n: u.runs }) : t('use.runs1')}</p>
      <p className="small muted">{t('use.note')}</p>
      <details className="small usage-how">
        <summary>{t('use.how')}</summary>
        <ul>
          {how.map((h, i) => (
            <li key={i}>{h}</li>
          ))}
          {m.rate !== 1 ? <li>{t('use.rate', { r: String(m.rate) })}</li> : null}
          <li>{t('use.asOf', { d: dayText(lang, u.prices_updated) })}</li>
          {mb.calls ? <li>{t('use.howMaybe')}</li> : null}
        </ul>
      </details>
    </>,
  );
}

function RowGroup({ r }: { r: Row }) {
  const { t } = useI18n();
  return (
    <>
      <dt>{r.purpose === 'translate' ? t('use.tr') : t('use.asr')}</dt>
      <RowText r={r} />
    </>
  );
}
