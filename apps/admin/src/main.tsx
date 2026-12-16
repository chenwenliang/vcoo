import { StrictMode, useEffect, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import '@vco/ui/src/vco.css';
import './admin.css';
import { I18nProvider, useT } from './i18n';
import { resolveMenu } from './rules';
import { SessionProvider, useSession } from './session';
import Audit from './pages/Audit';
import Config from './pages/Config';
import Content from './pages/Content';
import Dashboard from './pages/Dashboard';
import Login from './pages/Login';
import Models from './pages/Models';
import Ops from './pages/Ops';
import Password from './pages/Password';
import Perm from './pages/Perm';
import Release from './pages/Release';
import Usage from './pages/Usage';
import Users from './pages/Users';
import { Denied, MobileBlock, Shell, Wip } from './pages/Shell';

const PAGES: Record<string, () => ReactElement> = { dashboard: Dashboard, ops: Ops, users: Users, content: Content, models: Models, usage: Usage, config: Config, release: Release, perm: Perm, audit: Audit };

function useTitle(key: string) {
  const { t } = useT();
  useEffect(() => {
    document.title = `${t(key)} · ${t('app.name')}`;
  }, [t, key]);
}

function LoginRoute() {
  const { me } = useSession();
  useTitle('login.title');
  if (me) return <Navigate to={me.must_change_password ? '/password' : '/'} replace />;
  return <Login />;
}

function PasswordRoute() {
  const { me } = useSession();
  useTitle('pw.title');
  if (!me) return <Navigate to="/login" replace />;
  if (!me.must_change_password) return <Navigate to="/" replace />;
  return <Password />;
}

function MenuRoute() {
  const { me, rules } = useSession();
  const { pathname } = useLocation();
  const r = me && rules ? resolveMenu(pathname, rules.menus, me.menus) : null;
  useTitle(r && r.kind !== 'redirect' ? (r.kind === 'denied' ? 'denied.title' : `nav.${r.menu}`) : 'app.name');
  if (!me) return <Navigate to="/login" replace />;
  if (me.must_change_password) return <Navigate to="/password" replace />;
  if (!r) return null;
  if (r.kind === 'redirect') return r.menu ? <Navigate to={`/${r.menu}`} replace /> : <Shell menu={null}>{null}</Shell>;
  if (r.kind === 'denied')
    return (
      <Shell menu={null}>
        <Denied menu={r.menu} />
      </Shell>
    );
  const Page = PAGES[r.menu];
  return <Shell menu={r.menu}>{Page ? <Page /> : <Wip menu={r.menu} />}</Shell>;
}

function App() {
  const { ready } = useSession();
  if (!ready) return null;
  return (
    <Routes>
      <Route path="/login" element={<LoginRoute />} />
      <Route path="/password" element={<PasswordRoute />} />
      <Route path="*" element={<MenuRoute />} />
    </Routes>
  );
}

createRoot(document.getElementById('app')!).render(
  <StrictMode>
    <BrowserRouter>
      <I18nProvider>
        <SessionProvider>
          <MobileBlock />
          <div className="admin-app">
            <App />
          </div>
        </SessionProvider>
      </I18nProvider>
    </BrowserRouter>
  </StrictMode>,
);
