import { useRef, useState, type KeyboardEvent } from 'react';
import { Link } from 'react-router-dom';
import { Modal, Notice, useI18n } from '@vco/ui';
import { PublicShell } from '../layout';
import { FEATURE_CARDS, HOME_FAQ, MODEL_CARDS, MODEL_USE_LABEL, SHOWCASE, type FaqId } from '../site/content';
import { CtaCard, FaqList, Shot, SiteIcon, useToggleSet } from '../site/parts';

// 演示录屏（决定 D1）尚未制作；配置 VITE_VCO_DEMO_VIDEO 后播放
const DEMO_VIDEO: string | undefined = import.meta.env.VITE_VCO_DEMO_VIDEO;

/** 产品截图轮播：页签 / 左右箭头 / 键盘左右键、Home、End；不自动播放。 */
function Showcase() {
  const { t } = useI18n();
  const [cur, setCur] = useState(0);
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const n = SHOWCASE.length;
  const go = (i: number, focus = false) => {
    const next = (i + n) % n;
    setCur(next);
    if (focus) tabs.current[next]?.focus();
  };
  const onKey = (e: KeyboardEvent) => {
    const to = { ArrowRight: cur + 1, ArrowLeft: cur - 1, Home: 0, End: n - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    go(to, true);
  };
  const tab = SHOWCASE[cur];
  return (
    <section className="section showcase" id="showcase" aria-labelledby="show-title">
      <div className="site-wrap">
        <div className="section-head center">
          <h2 id="show-title">{t('site.show.title')}</h2>
          <p>{t('site.show.sub')}</p>
        </div>
        <div className="stage">
          <button type="button" className="arrow prev" aria-label={t('site.show.prev')} aria-controls="show-panel" onClick={() => go(cur - 1)}>
            <SiteIcon name="prev" />
          </button>
          <div id="show-panel" role="tabpanel" className="stage-shot" aria-labelledby={`tab-${tab.id}`}>
            <Shot id={tab.shot} eager />
          </div>
          <button type="button" className="arrow next" aria-label={t('site.show.next')} aria-controls="show-panel" onClick={() => go(cur + 1)}>
            <SiteIcon name="next" />
          </button>
        </div>
        <div className="tabs" role="tablist" aria-label={t('site.show.tabs')} onKeyDown={onKey}>
          {SHOWCASE.map((x, i) => (
            <button
              key={x.id}
              ref={(el) => {
                tabs.current[i] = el;
              }}
              type="button"
              role="tab"
              id={`tab-${x.id}`}
              aria-controls="show-panel"
              aria-selected={i === cur}
              tabIndex={i === cur ? 0 : -1}
              onClick={() => go(i)}
            >
              {t(x.label)}
            </button>
          ))}
        </div>
        <p className="show-cap" aria-live="polite">
          {t(tab.cap)}
        </p>
      </div>
    </section>
  );
}

export default function Home() {
  const { t } = useI18n();
  const [demo, setDemo] = useState(false);
  const faq = useToggleSet<FaqId>();
  return (
    <PublicShell>
      <section className="hero site-wrap" aria-labelledby="hero-title">
        <div className="card-dark dark">
          <div>
            <div className="hero-icons" aria-hidden="true">
              <span className="icon-tile">
                <SiteIcon name="sub" />
              </span>
              <span className="icon-tile">
                <SiteIcon name="lib" />
              </span>
            </div>
            <h1 id="hero-title">{t('home.title')}</h1>
            <p className="lead">{t('home.lead1')}</p>
            <p className="lead">{t('home.lead2')}</p>
            <div className="ctas">
              <Link className="btn primary large" to="/install">
                {t('home.ctaInstall')}
              </Link>
              <button type="button" className="btn large" onClick={() => setDemo(true)}>
                {t('home.ctaDemo')}
              </button>
            </div>
            <p className="trust">{t('home.trust')}</p>
          </div>
          <div className="hero-shot">
            <Shot id="yt-overlay" eager />
          </div>
          <span className="bg-credit">NASA</span>
        </div>
      </section>

      <Showcase />

      <section className="section tight" aria-labelledby="how-title">
        <div className="site-wrap">
          <div className="section-head">
            <h2 id="how-title">{t('home.how')}</h2>
          </div>
          <ol className="steps">
            <li className="step">
              <span className="num">1</span>
              <h3>{t('home.how1.title')}</h3>
              <p>{t('home.how1.body')}</p>
              <Link className="link" to="/install">
                {t('home.how1.link')} <SiteIcon name="arrow" />
              </Link>
            </li>
            <li className="step">
              <span className="num">2</span>
              <h3>{t('home.how2.title')}</h3>
              <p>{t('home.how2.body')}</p>
              <button type="button" className="link" onClick={() => setDemo(true)}>
                {t('home.ctaDemo')} <SiteIcon name="arrow" />
              </button>
            </li>
            <li className="step">
              <span className="num">3</span>
              <h3>{t('home.how3.title')}</h3>
              <p>{t('home.how3.body')}</p>
              <Link className="link" to="/library">
                {t('home.how3.link')} <SiteIcon name="arrow" />
              </Link>
            </li>
          </ol>
        </div>
      </section>

      <section className="section" aria-labelledby="feat-title">
        <div className="site-wrap">
          <div className="section-head">
            <h2 id="feat-title">{t('site.feat.title')}</h2>
          </div>
          <div className="feature-grid">
            {FEATURE_CARDS.map((f) => (
              <article key={f.title} className="card-dark dark">
                <span className="icon-tile" aria-hidden="true">
                  <SiteIcon name={f.icon} />
                </span>
                <h3>{t(f.title)}</h3>
                <p>{t(f.body)}</p>
                <Link className="link" to={`/features#${f.anchor}`}>
                  {t('site.feat.more')} <SiteIcon name="arrow" />
                </Link>
              </article>
            ))}
          </div>
        </div>
      </section>

      <section className="section tight" aria-labelledby="models-title">
        <div className="site-wrap">
          <div className="section-head">
            <h2 id="models-title">{t('site.models.title')}</h2>
            <p>{t('site.models.sub')}</p>
          </div>
          <div className="model-grid">
            {MODEL_CARDS.map((m) => (
              <article key={m.title} className="model">
                <div className="chips">
                  {m.uses.map((u) => (
                    <span key={u} className={`chip${u === 'tr' ? ' y' : ''}`}>
                      {t(MODEL_USE_LABEL[u])}
                    </span>
                  ))}
                </div>
                <h3>{t(m.title)}</h3>
                <p>{t(m.body)}</p>
              </article>
            ))}
          </div>
          <p className="note">{t('settings.translationNotice')}</p>
        </div>
      </section>

      <section className="section tight">
        <div className="site-wrap split">
          <div className="panel" aria-labelledby="sites-title">
            <h2 id="sites-title">{t('home.facts.sites')}</h2>
            <div className="site-row">
              <span className="site-logo" aria-hidden="true">
                ▶
              </span>
              <div>
                <b>{t('site.show.siteYt')}</b>
                <span>{t('site.sites.ytB')}</span>
              </div>
            </div>
            <div className="site-row">
              <span className="site-logo" aria-hidden="true">
                X
              </span>
              <div>
                <b>{t('site.show.siteX')}</b>
                <span>{t('site.sites.xB')}</span>
              </div>
            </div>
            <p className="small-note">{t('site.sites.note')}</p>
          </div>
          <div className="panel" aria-labelledby="facts-title">
            <h2 id="facts-title">{t('home.facts')}</h2>
            <div className="facts">
              <div className="fact">
                <h3>{t('home.facts.cost')}</h3>
                <p>{t('home.facts.costBody')}</p>
              </div>
              <div className="fact">
                <h3>{t('home.facts.privacy')}</h3>
                <p>{t('home.facts.privacyBody')}</p>
              </div>
              <div className="fact">
                <h3>{t('site.facts.keys')}</h3>
                <p>{t('site.facts.keysB')}</p>
              </div>
            </div>
            <Link className="link" to="/pricing">
              {t('site.facts.more')} <SiteIcon name="arrow" />
            </Link>
          </div>
        </div>
      </section>

      <section className="section tight" aria-labelledby="faq-title">
        <div className="site-wrap">
          <div className="section-head">
            <h2 id="faq-title">{t('install.faq.title')}</h2>
          </div>
          <FaqList ids={HOME_FAQ} prefix="hf" open={faq.open} onToggle={faq.toggle} />
          <Link className="btn faq-more" to="/faq">
            {t('site.faq.all')}
          </Link>
        </div>
      </section>

      <CtaCard className="site-wrap" second={{ to: '/features', label: t('nav.features') }} />

      <Modal title={t('home.demo.title')} open={demo} onClose={() => setDemo(false)}>
        {DEMO_VIDEO ? (
          // 不自动播放声音；减少动态效果时也不自动播放
          <video src={DEMO_VIDEO} controls muted playsInline style={{ width: '100%', borderRadius: 14 }} />
        ) : (
          <Notice>{t('home.demo.pending')}</Notice>
        )}
      </Modal>
    </PublicShell>
  );
}
