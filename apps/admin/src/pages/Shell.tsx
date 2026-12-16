/** A3 外框（PROTO-002-v3）：左侧只显示有权限的菜单；顶部账号、角色、语言、退出；没有权限页；还在开发中的菜单（F18.1 Q1；10 个菜单现在都有页面，不会出现）。 */
import { useEffect, useRef, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { post } from '../api';
import { LANG_LABELS, LANGS, useT, type Lang } from '../i18n';
import { OpsBanner } from '../ops';
import { useSession } from '../session';
import { Icon } from '../ui';

export function LangSelect({ id = 'a-lang' }: { id?: string }) {
  const { t, lang, setLang } = useT();
  return (
    <label className="lang-switch" htmlFor={id}>
      <span>{t('lang.label')}</span>
      <select id={id} translate="no" value={lang} onChange={(e) => setLang(e.target.value as Lang)}>
        {LANGS.map((l) => (
          <option key={l} value={l}>
            {LANG_LABELS[l]}
          </option>
        ))}
      </select>
    </label>
  );
}

/** 登录页、改密码页右上角也能切换语言。 */
export function AuthLang() {
  return (
    <div className="auth-lang lang-switch">
      <LangSelect />
    </div>
  );
}

export function roleLabel(r: { name: string; is_super: boolean }, t: (k: string) => string): string {
  return r.is_super ? t('perm.role.super') : r.name;
}

export function Shell({ menu, children }: { menu: string | null; children: ReactNode }) {
  const { t } = useT();
  const { me, logout } = useSession();
  if (!me) return null;
  return (
    <>
      <a className="skip" href="#main">
        {t('common.skip')}
      </a>
      <aside className="sidebar">
        <Link className="logo" to="/" aria-label={t('app.name')}>
          <span className="logo-mark">
            <Icon name="activity" />
          </span>
          <span className="wordmark">vco</span>
          <span className="admin-badge">{t('app.short')}</span>
        </Link>
        <nav className="nav" aria-label={t('nav.main')}>
          {me.menus.map((m) => (
            <Link key={m} to={`/${m}`} className={m === menu ? 'active' : ''} aria-current={m === menu ? 'page' : undefined}>
              <Icon name={m} />
              <span>{t(`nav.${m}`)}</span>
            </Link>
          ))}
        </nav>
      </aside>
      <div className="shell">
        <header className="topbar">
          <b>{t('app.name')}</b>
          <div className="admin-who">
            <LangSelect />
            <span>
              <b translate="no">{me.display_name || me.account}</b>{' '}
              <span className="muted" translate="no">
                {me.display_name ? me.account : ''}
              </span>
              <br />
              <span className="muted">{t('nav.role', { r: me.roles.map((r) => roleLabel(r, t)).join(t('common.listSep')) })}</span>
            </span>
            <button type="button" className="btn small" id="logout" onClick={() => void logout('login.loggedOut')}>
              <Icon name="logout" />
              {t('nav.logout')}
            </button>
          </div>
        </header>
        <main className="main" id="main" tabIndex={-1}>
          <OpsBanner menu={menu} />
          {children}
        </main>
      </div>
    </>
  );
}

export function Denied({ menu }: { menu: string }) {
  const { t } = useT();
  const { me } = useSession();
  const sent = useRef('');
  useEffect(() => {
    if (sent.current === menu) return; // 同一次打开只记一条（开发模式下效果会执行两次）
    sent.current = menu;
    void post('/audit/denied', { menu }).catch(() => undefined);
  }, [menu]);
  const first = me?.menus[0];
  return (
    <div className="denied" role="alert">
      <h1>{t('denied.title')}</h1>
      <p>{t('denied.body', { m: t(`nav.${menu}`) })}</p>
      {first ? (
        <Link className="btn primary" to={`/${first}`}>
          {t('denied.back', { m: t(`nav.${first}`) })}
        </Link>
      ) : null}
    </div>
  );
}

/** 还没做好的菜单（F18.1 Q1）：菜单照常显示、角色里照常能勾，点开写“还在开发中”。10 个菜单现在都有页面，不会出现。 */
export function Wip({ menu }: { menu: string }) {
  const { t } = useT();
  return (
    <>
      <div className="page-head">
        <div>
          <h1>{t(`nav.${menu}`)}</h1>
        </div>
      </div>
      <div className="notice" role="status" id="wip">
        <b>{t('wip.title')}</b>
        <br />
        {t('wip.body', { m: t(`nav.${menu}`) })}
      </div>
    </>
  );
}

export function MobileBlock() {
  const { t } = useT();
  return (
    <div className="mobile-block" role="alert">
      <span className="logo">
        <span className="logo-mark">
          <Icon name="activity" />
        </span>
        vco
      </span>
      <h1>{t('login.mobile')}</h1>
      <p className="muted">{t('login.mobileBody')}</p>
    </div>
  );
}
