// Settings: the tabs and who may see them.

import { lazy, Suspense, type ReactNode } from 'react';
import { Link, Navigate, Route, Routes } from 'react-router';
import { useTranslation } from 'react-i18next';
import { Loading, SideNavLayout, type SideNavGroup } from '../components/ui/index.ts';
import { UsersPage } from '../pages/settings/Users.tsx';
import { NotificationsPage } from '../pages/settings/Notifications.tsx';
import { SecuritySettingsPage } from '../pages/settings/Security.tsx';
import { AuditPage } from '../pages/settings/Audit.tsx';
import { SystemPage } from '../pages/settings/System.tsx';
import { ServersPage } from '../pages/settings/Servers.tsx';
import { BackupSettingsPage } from '../pages/backups/BackupSettings.tsx';
import { SmtpPage } from '../pages/settings/Smtp.tsx';
import { UptimePage } from '../pages/monitoring/Uptime.tsx';
import { useAppState } from '../lib/app-state.ts';

// Settings → AI carries the setup snippets of many AI tools: loaded when opened.
const McpPage = lazy(() => import('../pages/settings/Mcp.tsx').then((m) => ({ default: m.McpPage })));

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

export function SettingsLayout() {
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
