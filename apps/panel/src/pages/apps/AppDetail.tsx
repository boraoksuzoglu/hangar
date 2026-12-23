// The page of one app: its header and tabs.

import { Link, Navigate, Route, Routes, useParams } from 'react-router';
import { useTranslation } from 'react-i18next';
import { api } from '../../lib/api.ts';
import { GroupPicker } from '../../components/groups/index.ts';
import {
  LoadGate,
  SettingsStack,
  SideNavLayout,
  Spinner,
  usePoll,
  type SideNavGroup,
  RunActions,
} from '../../components/ui/index.ts';
import { JobsTab } from './Jobs.tsx';
import { SourceTab } from './AppSource.tsx';
import { StatsTab } from '../monitoring/Stats.tsx';
import { AppStatus, repoLabel } from './Apps.tsx';
import { SecretFilesSection } from './AppExtras.tsx';
import { FoldersTab } from './AppFolders.tsx';
import { type Detail } from './detail.ts';
import { Deploys } from './Deploys.tsx';
import { EnvEditor } from './EnvEditor.tsx';
import { Settings } from './AppSettings.tsx';
import { RuntimeLogs, Manage } from './Manage.tsx';

export function AppDetailPage() {
  const { t } = useTranslation(['apps', 'common']);
  const { slug = '' } = useParams();
  const { data, error, reload } = usePoll(() => api<Detail>(`/apps/${slug}`), 3000, [slug]);
  if (!data) return <LoadGate error={error} onRetry={reload} />;
  const a = data.app;
  const base = `/apps/${slug}`;
  // The app's pages, grouped like Settings; the routes are the old tabs.
  const nav: SideNavGroup[] = [
    {
      label: t('nav.app'),
      items: [
        { label: t('nav.deploys'), to: base, end: true },
        ...(!a.repoUrl ? [{ label: t('nav.source'), to: `${base}/source` }] : []),
        { label: t('nav.env'), to: `${base}/env` },
        // A static site runs no process: no folders, jobs, runtime logs or secret files.
        ...(!a.static ? [{ label: t('nav.folders'), to: `${base}/folders` }] : []),
        ...(!a.static ? [{ label: t('nav.jobs'), to: `${base}/jobs` }] : []),
      ],
    },
    {
      label: t('nav.monitoring'),
      items: [
        { label: t('nav.stats'), to: `${base}/stats` },
        ...(!a.static ? [{ label: t('common:fields.logs'), to: `${base}/logs` }] : []),
      ],
    },
    {
      label: t('nav.configuration'),
      items: [
        { label: t('nav.settings'), to: `${base}/settings` },
        { label: t('nav.manage'), to: `${base}/manage` },
      ],
    },
  ];
  return (
    <div className="space-y-6">
      <div>
        <Link to="/apps" className="text-sm text-muted hover:underline">
          {t('detail.back')}
        </Link>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <h1 className="text-4xl font-light tracking-tight">{a.name}</h1>
          <AppStatus status={a.status} />
          <GroupPicker type="app" slug={a.slug} group={a.group} onChange={reload} />
          {a.static && (
            <span
              className="rounded-pill border border-[var(--line)] px-2.5 py-1 text-xs text-muted"
              title={t('detail.staticTitle')}
            >
              {t('detail.static')}
            </span>
          )}
          {a.building && <Spinner />}
          <div className="ml-auto">
            <RunActions
              path={`/apps/${a.slug}/actions`}
              running={a.status === 'live'}
              stopped={a.status === 'stopped'}
              busy={a.building}
              restart={!a.static}
              kind="app"
              stopNote={a.static ? t('detail.stopNoteStatic') : undefined}
              onDone={reload}
            />
          </div>
        </div>
        <div className="text-sm text-muted">
          {a.url ? (
            <a href={a.url} target="_blank" rel="noreferrer" className="hover:underline">
              {a.domain ?? a.url} ↗
            </a>
          ) : (
            '—'
          )}{' '}
          · {a.repoUrl ? `${repoLabel(a.repoUrl)} (${a.branch})` : t('uploadedCode')}
        </div>
      </div>
      <SideNavLayout label={t('detail.navLabel', { name: a.name })} groups={nav}>
        <Routes>
          <Route index element={<Deploys d={data} reload={reload} />} />
          <Route
            path="env"
            element={
              <SettingsStack>
                <EnvEditor a={a} />
                {!a.static && <SecretFilesSection a={a} reload={reload} />}
              </SettingsStack>
            }
          />
          <Route
            path="settings"
            element={
              <Settings
                a={a}
                redirectStatus={data.redirectStatus ?? {}}
                catchAllStatus={data.catchAllStatus ?? null}
                reload={reload}
              />
            }
          />
          <Route path="source" element={<SourceTab slug={slug} onDeployed={reload} />} />
          <Route
            path="folders"
            element={a.static ? <Navigate to={base} replace /> : <FoldersTab a={a} reload={reload} />}
          />
          <Route
            path="jobs"
            element={
              a.static ? (
                <Navigate to={base} replace />
              ) : (
                <JobsTab slug={slug} live={!!a.liveDeploymentId} framework={a.framework} />
              )
            }
          />
          <Route path="stats" element={<StatsTab path={`/apps/${slug}`} sizes={false} />} />
          <Route path="logs" element={a.static ? <Navigate to={base} replace /> : <RuntimeLogs slug={slug} />} />
          <Route path="manage" element={<Manage a={a} reload={reload} />} />
        </Routes>
      </SideNavLayout>
    </div>
  );
}
