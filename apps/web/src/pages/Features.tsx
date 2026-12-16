import { useI18n } from '@vco/ui';
import { PublicShell } from '../layout';
import { FEATURE_SECTIONS } from '../site/content';
import { CtaCard, PageHero, Shot } from '../site/parts';

/** 功能介绍（PLAN-008-v1，原型 PROTO-001-v21 features.html）：有截图的段落图文左右交替。 */
export default function Features() {
  const { t } = useI18n();
  let flip = false;
  return (
    <PublicShell title={t('nav.features')}>
      <PageHero title={t('nav.features')} sub={t('site.fp.sub')}>
        <nav className="chips-nav" aria-label={t('nav.features')}>
          {FEATURE_SECTIONS.map((s) => (
            <a key={s.id} href={`#${s.id}`}>
              {t(s.title)}
            </a>
          ))}
        </nav>
      </PageHero>
      <div className="site-wrap">
        {FEATURE_SECTIONS.map((s, i) => {
          let cls = ' fp-text-only';
          if (s.shot) {
            flip = !flip;
            cls = flip ? '' : ' flip';
          }
          return (
            <section key={s.id} className={`fp-sec${cls}`} id={s.id} aria-labelledby={`${s.id}-t`}>
              <div className="fp-text">
                <span className="num">{String(i + 1).padStart(2, '0')}</span>
                <h2 id={`${s.id}-t`}>{t(s.title)}</h2>
                <p>{t(s.body)}</p>
                {s.ticks.length > 0 && (
                  <ul className="ticks">
                    {s.ticks.map((k) => (
                      <li key={k}>{t(k)}</li>
                    ))}
                  </ul>
                )}
              </div>
              {s.shot && (
                <div>
                  <Shot id={s.shot} />
                </div>
              )}
            </section>
          );
        })}
      </div>
      <CtaCard className="site-wrap section tight" second={{ to: '/faq', label: t('install.faq.title') }} />
    </PublicShell>
  );
}
