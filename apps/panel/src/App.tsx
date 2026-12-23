// The panel: who is signed in decides between set-up, sign-in and the signed-in frame (layout/Shell.tsx).

import { useCallback, useEffect, useState } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router';
import { useTranslation } from 'react-i18next';
import { api, type AppState } from './lib/api.ts';
import { applyAccountLocale, storedLocale } from './i18n/index.ts';
import { Loading } from './components/ui/index.ts';
import { InvitePage, LoginPage, SetupPage } from './pages/account/Auth.tsx';
import { StatusPage } from './pages/monitoring/Status.tsx';
import { StateCtx } from './lib/app-state.ts';
import { SetupMissing } from './layout/Banners.tsx';
import { Shell } from './layout/Shell.tsx';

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
