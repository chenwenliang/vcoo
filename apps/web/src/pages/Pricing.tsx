import { useI18n } from '@vco/ui';
import { PublicShell } from '../layout';
import { PRICE_ITEMS, PRIVACY_ITEMS } from '../site/content';
import { CtaCard, PageHero } from '../site/parts';

/** 费用与隐私（PLAN-008-v1，原型 PROTO-001-v21 pricing.html）：文字全部来自现有说明，不写价格数字。 */
export default function Pricing() {
  const { t } = useI18n();
  return (
    <PublicShell title={t('home.facts')}>
      <PageHero title={t('home.facts')} sub={t('site.pp.sub')}>
        <nav className="chips-nav" aria-label={t('home.facts')}>
          <a href="#cost">{t('home.facts.cost')}</a>
          <a href="#privacy">{t('home.facts.privacy')}</a>
        </nav>
      </PageHero>
      <section className="site-wrap section tight" id="cost" aria-labelledby="cost-t" style={{ scrollMarginTop: 96 }}>
        <div className="section-head">
          <h2 id="cost-t">{t('home.facts.cost')}</h2>
        </div>
        <div className="price-grid">
          <article className="card-dark dark">
            <div className="big-zero" aria-hidden="true">
              0
            </div>
            <h3 style={{ marginTop: 32, fontSize: 32 }}>{t('site.pp.free.t')}</h3>
            <p>{t('site.pp.free.b')}</p>
            <span className="bg-credit">NASA</span>
          </article>
          <div className="price-list">
            {PRICE_ITEMS.map((p) => (
              <article key={p.title} className="panel">
                <h3>{t(p.title)}</h3>
                {p.body && <p>{t(p.body)}</p>}
                {p.ticks && (
                  <ul className="ticks">
                    {p.ticks.map((k) => (
                      <li key={k}>{t(k)}</li>
                    ))}
                  </ul>
                )}
              </article>
            ))}
          </div>
        </div>
      </section>
      <section className="site-wrap section tight" id="privacy" aria-labelledby="priv-t" style={{ scrollMarginTop: 96 }}>
        <div className="section-head">
          <h2 id="priv-t">{t('home.facts.privacy')}</h2>
        </div>
        <div className="privacy-grid">
          {PRIVACY_ITEMS.map((p, i) => (
            <article key={p.title} className={`panel${i === PRIVACY_ITEMS.length - 1 ? ' wide' : ''}`}>
              <h3>{t(p.title)}</h3>
              <p>{t(p.body)}</p>
            </article>
          ))}
        </div>
      </section>
      <CtaCard className="site-wrap" second={{ to: '/faq', label: t('install.faq.title') }} />
    </PublicShell>
  );
}
