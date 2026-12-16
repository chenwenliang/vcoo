import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { UI_LANG_LABELS, UI_LANGS, type UiLang } from '@vco/i18n';
import { useI18n } from '@vco/ui';
import { FAQ, SHOT_DIR, SHOT_EXT, SHOTS, type FaqId, type ShotId, type SiteIconName } from './content';

// 线条图标（与原型 PROTO-001-v21 相同的画法；只用于网站公共页面）
const PATHS: Record<SiteIconName, string> = {
  activity: 'M3 12h4l3-8 4 16 3-8h4',
  sub: 'M3 5h18v14H3z M7 13h4 M13 13h4 M7 16h10',
  lib: 'M4 4h5v16H4z M10 4h5v16h-5z M16 5l4 1-3 14-4-1z',
  ear: 'M6 9a6 6 0 1 1 12 0c0 4-4 5-4 9a3 3 0 0 1-6 0 M10 9a2 2 0 1 1 4 0',
  move: 'M12 3v18 M3 12h18 M12 3l-3 3 M12 3l3 3 M12 21l-3-3 M12 21l3-3 M3 12l3-3 M3 12l3 3 M21 12l-3-3 M21 12l-3 3',
  edit: 'M4 20h4L19 9l-4-4L4 16z M14 6l4 4',
  dl: 'M12 3v12m-5-5 5 5 5-5 M4 16v5h16v-5',
  share: 'M18 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M6 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M18 22a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M8.6 13.5l6.8 4 M15.4 6.5l-6.8 4',
  prev: 'm15 5-7 7 7 7',
  next: 'm9 5 7 7-7 7',
  plus: 'M12 5v14 M5 12h14',
  menu: 'M4 7h16 M4 12h16 M4 17h16',
  x: 'M6 6l12 12 M18 6 6 18',
  arrow: 'M5 12h14 M13 6l6 6-6 6',
};

export function SiteIcon({ name }: { name: SiteIconName }) {
  return (
    <svg className="i" viewBox="0 0 24 24" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  );
}

/** 语言下拉（页头、手机菜单、页脚各一个）；切换后整站换语言，登录后随账户保存（AppProviders）。 */
export function LangSelect({ id }: { id: string }) {
  const { lang, setLang, t } = useI18n();
  return (
    <>
      <label className="sr" htmlFor={id}>
        {t('footer.lang')}
      </label>
      <select className="lang-select" id={id} translate="no" value={lang} onChange={(e) => setLang(e.target.value as UiLang)}>
        {UI_LANGS.map((l) => (
          <option key={l} value={l}>
            {UI_LANG_LABELS[l]}
          </option>
        ))}
      </select>
    </>
  );
}

/** 浏览器外框 + 真实截图（按界面语言）；加载失败时显示占位，不出现破图。 */
export function Shot({ id, eager = false }: { id: ShotId; eager?: boolean }) {
  const { lang } = useI18n();
  const src = `${SHOT_DIR}/${lang}/${id}.${SHOT_EXT}`;
  return (
    <figure className="frame">
      <div className="frame-bar" aria-hidden="true">
        <i />
        <i />
        <i />
        <span>{SHOTS[id].bar}</span>
      </div>
      <ShotImage key={src} id={id} src={src} eager={eager} />
    </figure>
  );
}

function ShotImage({ id, src, eager }: { id: ShotId; src: string; eager: boolean }) {
  const { t } = useI18n();
  const [failed, setFailed] = useState(false);
  const name = t(SHOTS[id].name);
  return (
    <div className="shot" data-shot={id}>
      {!failed && <img src={src} alt={name} loading={eager ? 'eager' : 'lazy'} decoding="async" onError={() => setFailed(true)} />}
      {failed && (
        <div className="ph">
          <span className="tag">{t('site.shot.failed')}</span>
          <b>{name}</b>
        </div>
      )}
    </div>
  );
}

/** 常见问题：展开 / 收起（打开状态由使用者保存，常见问题页要“全部展开 / 收起”）。 */
export function FaqList({ ids, prefix, open, onToggle }: { ids: FaqId[]; prefix: string; open: ReadonlySet<FaqId>; onToggle: (id: FaqId) => void }) {
  const { t } = useI18n();
  return (
    <div className="faq-list">
      {ids.map((id) => {
        const on = open.has(id);
        return (
          <div className="faq-item" key={id}>
            <h3>
              <button type="button" className="faq-q" aria-expanded={on} aria-controls={`${prefix}-${id}`} id={`${prefix}-q-${id}`} onClick={() => onToggle(id)}>
                <span>{t(FAQ[id].q)}</span>
                <span className="pm">
                  <SiteIcon name="plus" />
                </span>
              </button>
            </h3>
            <div className="faq-a" id={`${prefix}-${id}`} role="region" aria-labelledby={`${prefix}-q-${id}`} hidden={!on}>
              {t(FAQ[id].a)}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function useToggleSet<T>() {
  const [open, setOpen] = useState<ReadonlySet<T>>(new Set());
  const toggle = (id: T) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  return { open, setOpen, toggle };
}

export function PageHero({ title, sub, children }: { title: string; sub: string; children?: ReactNode }) {
  return (
    <section className="page-hero site-wrap">
      <div className="card-dark dark">
        <h1>{title}</h1>
        <p>{sub}</p>
        {children}
        <span className="bg-credit">NASA</span>
      </div>
    </section>
  );
}

export function CtaCard({ className, second }: { className: string; second: { to: string; label: string } }) {
  const { t } = useI18n();
  return (
    <section className={className} aria-labelledby="cta-title">
      <div className="card-dark dark cta-card">
        <h2 id="cta-title">{t('site.cta.title')}</h2>
        <p>{t('site.cta.body')}</p>
        <div className="ctas">
          <Link className="btn primary large" to="/install">
            {t('home.ctaInstall')}
          </Link>
          <Link className="btn large" to={second.to}>
            {second.label}
          </Link>
        </div>
        <span className="bg-credit">NASA</span>
      </div>
    </section>
  );
}
