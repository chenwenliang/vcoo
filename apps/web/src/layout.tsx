import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { ApiError } from '@vco/contracts';
import { errorText } from '@vco/i18n';
import { Button, ErrorText, Icon, LangSwitch, useI18n } from '@vco/ui';
import { api, useSession } from './app';
import { notifyLogout } from './extension';
import MustChange from './pages/MustChange';
import { NAV } from './site/content';
import { LangSelect, SiteIcon } from './site/parts';
import './site/site.css';

/** 公共页面外框：首页、功能、费用与隐私、常见问题、安装、使用说明（PLAN-008-v1，原型 PROTO-001-v21）。 */
/** legacy：安装、使用说明——正文是改版前的页面内容，只换外观（原型里这两页仍用现有共用样式）。 */
export function PublicShell({ children, title, legacy = false }: { children: ReactNode; title?: string; legacy?: boolean }) {
  const { t } = useI18n();
  const { me } = useSession();
  const loc = useLocation();
  const [menu, setMenu] = useState(false);
  const menuBtn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    document.title = title ? `${title} · VCO` : 'VCO';
    document.body.dataset.surface = 'public';
    if (legacy) document.body.dataset.legacy = '';
    else delete document.body.dataset.legacy;
  }, [title, legacy]);
  useEffect(() => {
    document.getElementById('main')?.focus({ preventScroll: true });
    setMenu(false);
  }, [loc.pathname]);
  useEffect(() => {
    // 换页回到顶部；带锚点（如 /features#s2）时跳到对应段落
    const target = loc.hash ? document.getElementById(decodeURIComponent(loc.hash.slice(1))) : null;
    if (target) target.scrollIntoView();
    else window.scrollTo({ top: 0, behavior: 'instant' });
  }, [loc.pathname, loc.hash]);
  useEffect(() => {
    if (!menu) return;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMenu(false);
        menuBtn.current?.focus();
      }
    };
    const wide = matchMedia(WIDE_NAV);
    const onWide = (m: MediaQueryListEvent) => m.matches && setMenu(false);
    document.addEventListener('keydown', onKey);
    wide.addEventListener('change', onWide);
    return () => {
      document.body.style.overflow = '';
      document.removeEventListener('keydown', onKey);
      wide.removeEventListener('change', onWide);
    };
  }, [menu]);
  const navLinks = NAV.map((n) => (
    <Link key={n.to} to={n.to} aria-current={loc.pathname === n.to ? 'page' : undefined}>
      {t(n.label)}
    </Link>
  ));
  const login = me ? (
    <Link className="head-login" to="/library">
      {t('nav.myLibrary')}
    </Link>
  ) : (
    <Link className="head-login" to="/login">
      {t('nav.login')}
    </Link>
  );
  return (
    <>
      <a className="skip" href="#main">
        {t('common.skip')}
      </a>
      <header className="site-header">
        <div className="site-wrap bar">
          <Link className="logo" to="/" aria-label={t('app.home')}>
            <span className="logo-mark">
              <SiteIcon name="activity" />
            </span>
            <span>vco</span>
          </Link>
          <nav className="site-nav" aria-label={t('nav.siteNav')}>
            {navLinks}
          </nav>
          <div className="head-actions">
            <LangSelect id="site-lang" />
            {login}
            <Link className="btn primary small" to="/install">
              {t('nav.cta')}
            </Link>
          </div>
          <button ref={menuBtn} type="button" className="menu-btn" aria-expanded={menu} aria-controls="mobile-nav" aria-label={t(menu ? 'nav.close' : 'nav.menu')} onClick={() => setMenu(!menu)}>
            <SiteIcon name={menu ? 'x' : 'menu'} />
          </button>
        </div>
        <div className="mobile-nav" id="mobile-nav" hidden={!menu}>
          <nav aria-label={t('nav.siteNav')}>
            {navLinks}
            {me ? <Link to="/library">{t('nav.myLibrary')}</Link> : <Link to="/login">{t('nav.login')}</Link>}
          </nav>
          <div className="m-actions">
            <LangSelect id="site-lang-m" />
            <Link className="btn primary" to="/install">
              {t('nav.cta')}
            </Link>
          </div>
        </div>
      </header>
      <main id="main" className="site-main" tabIndex={-1}>
        {children}
      </main>
      <footer className="site-footer">
        <div className="site-wrap">
          <div className="foot-grid">
            <div>
              <Link className="logo" to="/">
                <span className="logo-mark">
                  <SiteIcon name="activity" />
                </span>
                vco
              </Link>
              <p>{t('footer.tagline')}</p>
            </div>
            <div>
              <h2>{t('footer.product')}</h2>
              <ul>
                <li><Link to="/features">{t('nav.features')}</Link></li>
                <li><Link to="/install">{t('nav.install')}</Link></li>
                <li><Link to="/library">{t('nav.library')}</Link></li>
              </ul>
            </div>
            <div>
              <h2>{t('footer.helpCol')}</h2>
              <ul>
                <li><Link to="/help">{t('nav.help')}</Link></li>
                <li><Link to="/faq">{t('install.faq.title')}</Link></li>
                <li><Link to="/pricing">{t('nav.pricing')}</Link></li>
                <li><Link to="/terms">{t('legal.terms')}</Link></li>
                <li><Link to="/privacy">{t('legal.privacy')}</Link></li>
              </ul>
            </div>
            <div>
              <h2>{t('footer.lang')}</h2>
              <LangSelect id="site-lang-f" />
            </div>
          </div>
          <div className="foot-bottom">
            <span>© {new Date().getFullYear()} VCO</span>
            <span>{t('footer.credit')}</span>
          </div>
        </div>
      </footer>
    </>
  );
}

/** 宽于这个宽度时显示完整导航，否则收成菜单按钮（与 site.css 的 1080px 断点一致）。 */
const WIDE_NAV = '(min-width:1081px)';

export function PageHead({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <div className="page-head">
      <div>
        <h1>{title}</h1>
        <p>{subtitle}</p>
      </div>
    </div>
  );
}

/** 应用外壳：资料库、详情、设置，以及登录、注册、找回密码、重设密码各页（与原型 shell 相同：侧栏 + 顶栏）。 */
export function AppShell({ children, title: pageTitle }: { children: ReactNode; title: string }) {
  const { t } = useI18n();
  const { me } = useSession();
  const loc = useLocation();
  const nav = useNavigate();
  const mustChange = !!me?.must_change_password; // F18.2：管理员重置后先改密码，再看是否要补同意
  const consent = !mustChange && needsTerms(me);
  const title = mustChange ? t('mc.title') : consent ? t('consent.title') : pageTitle;
  useEffect(() => {
    document.title = `${title} · VCO`;
    document.body.dataset.surface = 'app';
  }, [title]);
  useEffect(() => {
    document.getElementById('main')?.focus({ preventScroll: true });
  }, [loc.pathname]);
  const items: [string, string, string][] = [
    ['/library', 'library', t('nav.library')],
    ['/settings', 'settings', t('nav.settings')],
  ];
  const initial = (me?.email ?? '?').slice(0, 1).toUpperCase();
  return (
    <>
      <a className="skip" href="#main">
        {t('common.skip')}
      </a>
      <aside className="sidebar">
        <Link className="logo" to="/" aria-label={t('app.home')}>
          <span className="logo-mark">
            <Icon name="activity" />
          </span>
          <span className="wordmark">vco</span>
        </Link>
        <nav className="nav" aria-label={t('nav.mainNav')}>
          {items.map(([to, icon, label]) => {
            const active = loc.pathname.startsWith(to);
            return (
              <Link key={to} to={to} className={active ? 'active' : ''} aria-current={active ? 'page' : undefined}>
                <Icon name={icon} />
                <span>{label}</span>
              </Link>
            );
          })}
        </nav>
        <div className="sidebar-bottom">
          <button className="profile" onClick={() => nav(me ? '/settings/account' : '/login')}>
            <span className="avatar">{initial}</span>
            <span className="profile-text">
              <b className="small" translate="no" title={me?.email ?? undefined}>{me ? me.email : t('nav.notLoggedIn')}</b>
              <br />
              <span className="muted">{t('nav.account')}</span>
            </span>
            <Icon name="chevron" />
          </button>
        </div>
      </aside>
      <div className="shell">
        <header className="topbar">
          <b>{title}</b>
          <div className="row">
            <LangSwitch id="app-lang" />
            <Link className="icon-btn" to="/help" aria-label={t('nav.help')}>
              <Icon name="help" />
            </Link>
          </div>
        </header>
        <main className="main" id="main" tabIndex={-1}>
          {mustChange ? <MustChange /> : consent ? <TermsConsent /> : children}
        </main>
      </div>
    </>
  );
}

/** 已登录、但没同意当前版本的注册协议与隐私说明（F04.8）。 */
export function needsTerms(me: { terms: { accepted_version: string | null; current_version: string } } | null | undefined): boolean {
  return !!me && me.terms.accepted_version !== me.terms.current_version;
}

/** 补同意（F04.8，原型 PROTO-001-v22 P7）：只在网站拦（PLAN-009-v1-F04.8 Q1），同意后才显示原来的页面。 */
function TermsConsent() {
  const { t, lang } = useI18n();
  const { me, setMe, reload } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const version = me!.terms.current_version;
  const [before, rest] = t('consent.body', { v: version }).split('{terms}');
  const [middle, after] = (rest ?? '').split('{privacy}');
  const agree = async () => {
    setError('');
    setBusy(true);
    try {
      setMe(await api.post('/me/terms', { version }));
    } catch (e) {
      const code = e instanceof ApiError ? e.code : undefined;
      setError(errorText(lang, code));
      if (code === 'terms.version_outdated') await reload(); // 协议刚升级：显示新版本，请再同意
    } finally {
      setBusy(false);
    }
  };
  const logout = async () => {
    await api.post('/auth/logout').catch(() => undefined);
    await notifyLogout();
    window.location.assign('/login');
  };
  return (
    <div className="auth-layout">
      <section className="auth-form" data-terms-consent="">
        <h1>{t('consent.title')}</h1>
        <p>
          {before}
          <a href="/terms" target="_blank" rel="noopener">
            {t('legal.termsLink')}
          </a>
          {middle}
          <a href="/privacy" target="_blank" rel="noopener">
            {t('legal.privacyLink')}
          </a>
          {after}
        </p>
        <ErrorText>{error}</ErrorText>
        <div className="btn-stack">
          <Button variant="primary fullwidth" disabled={busy} onClick={() => void agree()}>
            {t('consent.agree')}
          </Button>
          <Button variant="fullwidth" disabled={busy} onClick={() => void logout()}>
            {t('consent.logout')}
          </Button>
        </div>
      </section>
    </div>
  );
}
