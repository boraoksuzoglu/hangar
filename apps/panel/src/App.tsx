import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { BrowserRouter, Link, Navigate, Route, Routes, useLocation } from 'react-router';
import { useTranslation } from 'react-i18next';
import { api, errorText, type AppState } from './api.ts';
import { applyAccountLocale, storedLocale } from './i18n/index.ts';
import { ask, Button, ConfirmHost, ErrorBox, Loading, Logo, Notice, SideNavLayout, type SideNavGroup } from './ui.tsx';
import { CodeBlock } from './CodeBlock.tsx';
import { CommandPalette } from './Command.tsx';
import { Header } from './Header.tsx';
import { InvitePage, LoginPage, SetupPage } from './pages/Auth.tsx';
import { ProjectsPage } from './pages/Projects.tsx';
import { ProjectPage } from './pages/Project.tsx';
import { UsersPage } from './pages/Users.tsx';
import { AccountPage } from './pages/Account.tsx';
import { AppsPage } from './pages/Apps.tsx';
import { AppDetailPage } from './pages/AppDetail.tsx';
import { OverviewPage } from './pages/Overview.tsx';
import { NotificationsPage } from './pages/Notifications.tsx';
import { ReauthHost, SecuritySettingsPage, SetupRequiredPage } from './pages/Security.tsx';
import { AuditPage } from './pages/Audit.tsx';
import { SystemPage } from './pages/System.tsx';
import { ServersPage } from './pages/Servers.tsx';
import { BackupSettingsPage } from './pages/BackupSettings.tsx';
import { SmtpPage } from './pages/Smtp.tsx';
import { MigratePage } from './pages/Migrate.tsx';
import { DomainsPage } from './pages/Addresses.tsx';
import { StatusPage } from './pages/Status.tsx';
import { UptimePage } from './pages/Uptime.tsx';
import { ServiceDetailPage, ServicesPage } from './pages/Services.tsx';
// The group canvas is loaded on demand: the main bundle stays small.
const GroupCanvasPage = lazy(() => import('./pages/GroupCanvas.tsx'));
// Settings → AI carries the setup snippets of many AI tools: loaded when opened.
const McpPage = lazy(() => import('./pages/Mcp.tsx').then((m) => ({ default: m.McpPage })));

type Ctx = { state: AppState; refresh: () => Promise<void> };
const StateCtx = createContext<Ctx | null>(null);
export const useAppState = () => useContext(StateCtx)!;

export function App() {
  // Subscribes the whole tree to language changes: App re-renders, and with
  // it every screen, so text and formatted values switch without a reload.
  useTranslation();
  const [state, setState] = useState<AppState | null>(null);
  const refresh = useCallback(async () => setState(await api<AppState>('/state')), []);
  useEffect(() => {
    refresh();
    const onUnauthorized = () => refresh();
    window.addEventListener('hangar:unauthorized', onUnauthorized);
    return () => window.removeEventListener('hangar:unauthorized', onUnauthorized);
  }, [refresh]);
  // The account's saved language wins over this browser's choice. An account
  // that never saved one (null) takes the language chosen on this browser.
  const user = state?.user;
  useEffect(() => {
    if (!user) return;
    if (user.locale) applyAccountLocale(user.locale);
    else if (user.locale === null) {
      const local = storedLocale();
      if (local) api('/account', { method: 'PATCH', body: { locale: local } }).catch(() => {});
    }
  }, [user?.id, user?.locale]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!state)
    return (
      <div className="grid min-h-screen place-items-center">
        <div className="hangar-bg" />
        <Loading />
      </div>
    );

  return (
    <StateCtx.Provider value={{ state, refresh }}>
      <div className="hangar-bg" />
      <BrowserRouter>
        <Routes>
          <Route path="/setup" element={state.needsSetup ? <SetupPage /> : <Navigate to="/" replace />} />
          <Route path="/invite" element={<InvitePage />} />
          <Route path="/status" element={<StatusPage />} />
          <Route path="/login" element={state.user ? <Navigate to="/" replace /> : <LoginPage />} />
          <Route
            path="*"
            element={
              state.needsSetup ? (
                <SetupMissing />
              ) : !state.user ? (
                <Navigate
                  to={
                    location.pathname === '/' || location.pathname.startsWith('/login')
                      ? '/login'
                      : `/login?next=${encodeURIComponent(location.pathname + location.search)}`
                  }
                  replace
                />
              ) : (
                <Shell />
              )
            }
          />
        </Routes>
      </BrowserRouter>
    </StateCtx.Provider>
  );
}

// A restored copy in rehearsal mode (./hangar restore-all --rehearsal): it
// sends nothing, backs up nothing and changes no DNS until an admin ends it.
function RehearsalBanner() {
  const { t } = useTranslation('nav');
  const { state, refresh } = useAppState();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const end = async () => {
    if (!(await ask({ title: t('rehearsal.endTitle'), body: t('rehearsal.endBody'), confirm: t('rehearsal.end') })))
      return;
    setBusy(true);
    setErr(null);
    try {
      await api('/rehearsal/end', { method: 'POST' });
      await refresh();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mb-4">
      <Notice tone="warn">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="font-medium">{t('rehearsal.title')}</div>
            <div className="text-sm text-muted">{t('rehearsal.body')}</div>
          </div>
          {state.user?.role === 'admin' && (
            <Button onClick={end} loading={busy}>
              {t('rehearsal.end')}
            </Button>
          )}
        </div>
      </Notice>
      <ErrorBox error={err} />
    </div>
  );
}

function SetupMissing() {
  const { t } = useTranslation('nav');
  return (
    <div className="mx-auto mt-24 max-w-md space-y-3 px-4 text-center">
      <div className="flex justify-center">
        <Logo size={40} />
      </div>
      <h1 className="text-xl font-semibold">{t('setupMissing.title')}</h1>
      <p className="text-sm text-muted">{t('setupMissing.body')}</p>
      <CodeBlock lang="bash" className="text-left" code="sudo cat /opt/hangar/data/setup-url.txt" />
    </div>
  );
}

function Shell() {
  const { state } = useAppState();
  const location = useLocation();
  const user = state.user!;
  const [palette, setPalette] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPalette((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const wide = location.pathname === '/' || location.pathname.startsWith('/groups/');
  // Header and page share one frame: full width on the map and the group canvas, 1280 px elsewhere.
  const frame = wide ? 'w-full' : 'mx-auto w-full max-w-7xl';
  return (
    <div className="min-h-screen">
      <Header frame={frame} onSearch={() => setPalette(true)} />
      <ReauthHost />
      <ConfirmHost />
      <CommandPalette open={palette} onClose={() => setPalette(false)} />
      <main className={`px-3 sm:px-4 lg:px-8 ${wide ? 'pt-2 sm:pt-4' : 'pt-4 pb-16 sm:pt-8'}`}>
        <div className={frame}>
          {state.rehearsal && <RehearsalBanner />}
          {state.twoFactor?.setupRequired ? (
            <SetupRequiredPage />
          ) : (
            <div key={location.pathname.split('/').slice(0, 3).join('/')} className="rise">
              <Routes>
                <Route
                  path="/"
                  element={user.role === 'admin' ? <OverviewPage /> : <Navigate to="/supabase" replace />}
                />
                <Route path="/supabase" element={<ProjectsPage />} />
                <Route path="/migrate" element={user.role === 'admin' ? <MigratePage /> : <Navigate to="/" />} />
                {/* DNS automation moved from Settings to Domains. */}
                <Route path="/settings/dns" element={<Navigate to="/domains/dns" replace />} />
                <Route path="/settings/*" element={<SettingsLayout />} />
                <Route path="/domains/*" element={<DomainsPage />} />
                <Route path="/projects/:slug/*" element={<ProjectPage />} />
                {/* AI and Users moved into Settings; old links keep working. */}
                <Route path="/users" element={<Navigate to="/settings/users" replace />} />
                <Route path="/ai" element={<Navigate to="/settings/ai" replace />} />
                <Route path="/account" element={<AccountPage />} />
                <Route path="/apps" element={<AppsPage />} />
                <Route path="/apps/:slug/*" element={<AppDetailPage />} />
                {/* Ready-made web apps (template services such as Umami) open as apps. */}
                <Route path="/apps/ready/:slug" element={<ServiceDetailPage />} />
                <Route path="/services" element={<ServicesPage />} />
                <Route path="/services/:slug" element={<ServiceDetailPage />} />
                <Route
                  path="/groups/:slug"
                  element={
                    <Suspense fallback={<Loading />}>
                      <GroupCanvasPage />
                    </Suspense>
                  }
                />
                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
            </div>
          )}
        </div>
      </main>
    </div>
  );
}

// Settings. A member sees only the tabs it may use (its own AI tokens); an
// admin-only tab opened by a member goes to the first allowed one. The side
// navigation lists the tabs in their groups, in this order. Labels:
// nav:settings.tabs.<path> and nav:settings.groups.<group>.
type SettingsTab =
  'security' | 'users' | 'ai' | 'servers' | 'backups' | 'uptime' | 'system' | 'notifications' | 'email' | 'audit';
type SettingsGroup = 'access' | 'infrastructure' | 'communication' | 'records';
const SETTINGS_TABS: { path: SettingsTab; group: SettingsGroup; adminOnly: boolean; element: ReactNode }[] = [
  { path: 'security', group: 'access', adminOnly: true, element: <SecuritySettingsPage /> },
  { path: 'users', group: 'access', adminOnly: true, element: <UsersPage /> },
  {
    path: 'ai',
    group: 'access',
    adminOnly: false,
    element: (
      <Suspense fallback={<Loading variant="section" />}>
        <McpPage />
      </Suspense>
    ),
  },
  { path: 'servers', group: 'infrastructure', adminOnly: true, element: <ServersPage /> },
  { path: 'backups', group: 'infrastructure', adminOnly: true, element: <BackupSettingsPage /> },
  { path: 'uptime', group: 'infrastructure', adminOnly: true, element: <UptimePage /> },
  { path: 'system', group: 'infrastructure', adminOnly: true, element: <SystemPage /> },
  { path: 'notifications', group: 'communication', adminOnly: true, element: <NotificationsPage /> },
  { path: 'email', group: 'communication', adminOnly: true, element: <SmtpPage /> },
  { path: 'audit', group: 'records', adminOnly: true, element: <AuditPage /> },
];

function SettingsLayout() {
  const { t } = useTranslation('nav');
  const { state } = useAppState();
  const admin = state.user?.role === 'admin';
  const tabs = SETTINGS_TABS.filter((t) => admin || !t.adminOnly);
  const first = `/settings/${tabs[0].path}`;
  const groups: SideNavGroup[] = [];
  for (const tab of tabs) {
    const item = { label: t(`settings.tabs.${tab.path}`), to: `/settings/${tab.path}` };
    const label = t(`settings.groups.${tab.group}`);
    const g = groups.find((x) => x.label === label);
    if (g) g.items.push(item);
    else groups.push({ label, items: [item] });
  }
  const routes = (
    <Routes>
      <Route index element={<Navigate to={first} replace />} />
      {tabs.map((tab) => (
        <Route key={tab.path} path={tab.path} element={tab.element} />
      ))}
      <Route path="*" element={<Navigate to={first} replace />} />
    </Routes>
  );
  return (
    <div className="space-y-6 sm:space-y-8">
      <h1 className="text-3xl font-light sm:text-4xl">{t('settings.title')}</h1>
      {/* A single tab (a member's AI) needs no navigation. */}
      {tabs.length > 1 ? (
        <SideNavLayout label={t('settings.title')} groups={groups} autoSections>
          {routes}
        </SideNavLayout>
      ) : (
        routes
      )}
      {state.version && (
        <footer className="border-t border-[var(--line)] pt-4 text-xs text-muted">
          Hangar {state.version}
          {admin && (
            <>
              {' · '}
              <Link to="/settings/system" className="hover:text-[var(--text)]">
                {t('settings.versionLink')}
              </Link>
            </>
          )}
        </footer>
      )}
    </div>
  );
}
