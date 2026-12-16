import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useI18n } from '@vco/ui';
import { PublicShell } from '../layout';
import { FAQ_GROUPS, type FaqId } from '../site/content';
import { FaqList, PageHero, useToggleSet } from '../site/parts';

const ALL: FaqId[] = FAQ_GROUPS.flatMap((g) => g.items);

/** 常见问题（PLAN-008-v1，原型 PROTO-001-v21 faq.html）：分组折叠问答、左侧目录、全部展开 / 收起。 */
export default function Faq() {
  const { t } = useI18n();
  const { open, setOpen, toggle } = useToggleSet<FaqId>();
  const [on, setOn] = useState(FAQ_GROUPS[0].id);
  useEffect(() => {
    const io = new IntersectionObserver(
      (es) => es.forEach((e) => e.isIntersecting && setOn(e.target.id.slice(2))),
      { rootMargin: '-30% 0px -60% 0px' },
    );
    document.querySelectorAll('.faq-group').forEach((s) => io.observe(s));
    return () => io.disconnect();
  }, []);
  return (
    <PublicShell title={t('install.faq.title')}>
      <PageHero title={t('install.faq.title')} sub={t('site.faqp.sub')} />
      <section className="site-wrap section tight">
        <div className="faq-page">
          <nav className="faq-toc" aria-label={t('install.faq.title')}>
            {FAQ_GROUPS.map((g) => (
              <a key={g.id} href={`#g-${g.id}`} className={on === g.id ? 'on' : undefined}>
                {t(g.label)}
              </a>
            ))}
          </nav>
          <div>
            <div className="faq-tools">
              <button type="button" className="btn small" onClick={() => setOpen(new Set(ALL))}>
                {t('site.faqp.expandAll')}
              </button>
              <button type="button" className="btn small" onClick={() => setOpen(new Set())}>
                {t('site.faqp.collapseAll')}
              </button>
            </div>
            {FAQ_GROUPS.map((g) => (
              <section key={g.id} className="faq-group" id={`g-${g.id}`} aria-labelledby={`g-${g.id}-t`}>
                <h2 id={`g-${g.id}-t`}>{t(g.label)}</h2>
                <FaqList ids={g.items} prefix={`fq-${g.id}`} open={open} onToggle={toggle} />
              </section>
            ))}
            <p style={{ marginTop: 48 }}>
              <Link className="link" to="/help">
                {t('nav.help')}
              </Link>
            </p>
          </div>
        </div>
      </section>
    </PublicShell>
  );
}
