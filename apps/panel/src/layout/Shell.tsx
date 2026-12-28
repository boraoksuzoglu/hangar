// The signed-in panel: header, command palette and the pages.

import { lazy, Suspense, useEffect, useState } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router';
import { ConfirmHost, Loading } from '../components/ui/index.ts';
import { CommandPalette } from './Command.tsx';
import { Header } from './Header.tsx';
import { ProjectsPage } from '../pages/supabase/Projects.tsx';
import { ProjectPage } from '../pages/supabase/Project.tsx';
import { AccountPage } from '../pages/account/Account.tsx';
import { AppsPage } from '../pages/apps/Apps.tsx';
import { AppDetailPage } from '../pages/apps/AppDetail.tsx';
import { OverviewPage } from '../pages/overview/Overview.tsx';
import { ReauthHost, SetupRequiredPage } from '../pages/settings/Security.tsx';
import { MigratePage } from '../pages/supabase/Migrate.tsx';
import { DomainsPage } from '../pages/domains/Addresses.tsx';
import { ServiceDetailPage } from '../pages/services/ServiceDetail.tsx';
import { ServicesPage } from '../pages/services/Services.tsx';
import { VpnPage } from '../pages/vpn/VpnPage.tsx';
import { useAppState } from '../lib/app-state.ts';
import { RehearsalBanner } from './Banners.tsx';
import { SettingsLayout } from './SettingsLayout.tsx';

// The group canvas is loaded on demand: the main bundle stays small.
const GroupCanvasPage = lazy(() => import('../pages/groups/GroupCanvas.tsx'));

export function Shell() {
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
                <Route
                  path="/vpn/:id"
                  element={user.role === 'admin' ? <VpnPage /> : <Navigate to="/apps" replace />}
                />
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
