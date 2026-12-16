import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useI18n } from '@vco/ui';
import { api } from '../app';
import { PublicShell } from '../layout';
import { legalSections, type LegalKind } from '../site/content';

/** 注册协议 / 隐私说明（F04.8，原型 PROTO-001-v22 P6）：版本与生效日期从后端 GET /legal 读取（只在后端定义）；读取失败时不显示这一行。 */
export default function Legal({ kind }: { kind: LegalKind }) {
  const { t } = useI18n();
  const [meta, setMeta] = useState<{ version: string; effective_date: string } | null>(null);
  useEffect(() => {
    api.get('/legal').then(setMeta, () => setMeta(null));
  }, []);
  const other: LegalKind = kind === 'terms' ? 'privacy' : 'terms';
  const sections = legalSections(kind);
  const title = t(`legal.${kind}`);
  return (
    <PublicShell title={title}>
      <section className="page-hero site-wrap">
        <div className="card-dark dark">
          <h1>{title}</h1>
          <p>
            {meta && (
              <>
                <span data-legal-meta="">{t('legal.meta', { v: meta.version, d: meta.effective_date })}</span>
                <br />
              </>
            )}
            VCO
          </p>
          <span className="bg-credit">NASA</span>
        </div>
      </section>
      <section className="site-wrap section tight">
        <div className="legal-page">
          <nav className="legal-toc" aria-labelledby="legal-toc-t">
            <h2 id="legal-toc-t">{t('legal.toc')}</h2>
            {sections.map((s, i) => (
              <a key={s.id} href={`#${s.id}`}>
                {i + 1}. {t(s.title)}
              </a>
            ))}
          </nav>
          <div className="legal-body">
            {sections.map((s, i) => (
              <section key={s.id} id={s.id} aria-labelledby={`${s.id}-t`}>
                <h2 id={`${s.id}-t`}>
                  {i + 1}. {t(s.title)}
                </h2>
                {s.paragraphs.map((p) => (
                  <p key={p}>{t(p)}</p>
                ))}
              </section>
            ))}
            <p className="legal-see">
              {t('legal.see')}：
              <Link className="link" to={`/${other}`}>
                {t(`legal.${other}`)}
              </Link>
            </p>
          </div>
        </div>
      </section>
    </PublicShell>
  );
}
