import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { BrowserRouter, Link, Navigate, Route, Routes, useLocation } from 'react-router';
import { api, type AppState } from './api.ts';
import { ConfirmHost, Loading, Logo, SideNavLayout, type SideNavGroup } from './ui.tsx';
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
// Ayarlar → AI carries the setup snippets of many AI tools: loaded when opened.
const McpPage = lazy(() => import('./pages/Mcp.tsx').then((m) => ({ default: m.McpPage })));

type Ctx = { state: AppState; refresh: () => Promise<void> };
const StateCtx = createContext<Ctx | null>(null);
export const useAppState = () => useContext(StateCtx)!;

export function App() {
  const [state, setState] = useState<AppState | null>(null);
  const refresh = useCallback(async () => setState(await api<AppState>('/state')), []);
  useEffect(() => {
    refresh();
    const onUnauthorized = () => refresh();
    window.addEventListener('hangar:unauthorized', onUnauthorized);
    return () => window.removeEventListener('hangar:unauthorized', onUnauthorized);
  }, [refresh]);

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

function SetupMissing() {
  return (
    <div className="mx-auto mt-24 max-w-md space-y-3 px-4 text-center">
      <div className="flex justify-center">
        <Logo size={40} />
      </div>
      <h1 className="text-xl font-semibold">Kurulum tamamlanmadı</h1>
      <p className="text-sm text-muted">
        Yönetici hesabını oluşturmak için kurulumdaki tek kullanımlık bağlantıyı aç. Bağlantıyı sunucuda şu komutla
        görebilirsin:
      </p>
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
                {/* DNS automation moved from Ayarlar to Alan adları. */}
                <Route path="/settings/dns" element={<Navigate to="/domains/dns" replace />} />
                <Route path="/settings/*" element={<SettingsLayout />} />
                <Route path="/domains/*" element={<DomainsPage />} />
                <Route path="/projects/:slug/*" element={<ProjectPage />} />
                {/* AI and Kullanıcılar moved into Ayarlar; old links keep working. */}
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

// Ayarlar. A member sees only the tabs it may use (its own AI tokens); an
// admin-only tab opened by a member goes to the first allowed one. The side
// navigation lists the tabs in their groups, in this order.
const SETTINGS_TABS: { path: string; label: string; group: string; adminOnly: boolean; element: ReactNode }[] = [
  { path: 'security', label: 'Güvenlik', group: 'Erişim', adminOnly: true, element: <SecuritySettingsPage /> },
  { path: 'users', label: 'Kullanıcılar', group: 'Erişim', adminOnly: true, element: <UsersPage /> },
  {
    path: 'ai',
    label: 'AI',
    group: 'Erişim',
    adminOnly: false,
    element: (
      <Suspense fallback={<Loading variant="section" />}>
        <McpPage />
      </Suspense>
    ),
  },
  { path: 'servers', label: 'Sunucular', group: 'Altyapı', adminOnly: true, element: <ServersPage /> },
  { path: 'backups', label: 'Yedekler', group: 'Altyapı', adminOnly: true, element: <BackupSettingsPage /> },
  { path: 'uptime', label: 'Uptime', group: 'Altyapı', adminOnly: true, element: <UptimePage /> },
  { path: 'system', label: 'Sistem', group: 'Altyapı', adminOnly: true, element: <SystemPage /> },
  { path: 'notifications', label: 'Bildirimler', group: 'İletişim', adminOnly: true, element: <NotificationsPage /> },
  { path: 'email', label: 'E-posta', group: 'İletişim', adminOnly: true, element: <SmtpPage /> },
  { path: 'audit', label: 'İşlem kaydı', group: 'Kayıt', adminOnly: true, element: <AuditPage /> },
];

function SettingsLayout() {
  const { state } = useAppState();
  const admin = state.user?.role === 'admin';
  const tabs = SETTINGS_TABS.filter((t) => admin || !t.adminOnly);
  const first = `/settings/${tabs[0].path}`;
  const groups: SideNavGroup[] = [];
  for (const t of tabs) {
    const item = { label: t.label, to: `/settings/${t.path}` };
    const g = groups.find((x) => x.label === t.group);
    if (g) g.items.push(item);
    else groups.push({ label: t.group, items: [item] });
  }
  const routes = (
    <Routes>
      <Route index element={<Navigate to={first} replace />} />
      {tabs.map((t) => (
        <Route key={t.path} path={t.path} element={t.element} />
      ))}
      <Route path="*" element={<Navigate to={first} replace />} />
    </Routes>
  );
  return (
    <div className="space-y-6 sm:space-y-8">
      <h1 className="text-3xl font-light sm:text-4xl">Ayarlar</h1>
      {/* A single tab (a member's AI) needs no navigation. */}
      {tabs.length > 1 ? (
        <SideNavLayout label="Ayarlar" groups={groups} autoSections>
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
                Sürüm ve güncellemeler
              </Link>
            </>
          )}
        </footer>
      )}
    </div>
  );
}
