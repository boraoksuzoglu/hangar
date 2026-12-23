// The page of one Supabase project: its header and tabs.

import { Trans, useTranslation } from 'react-i18next';
import { Link, Route, Routes, useParams } from 'react-router';
import { api } from '../../lib/api.ts';
import { ProjectBackups } from '../backups/Backups.tsx';
import { FunctionsTab } from './Functions.tsx';
import { EmailTemplates } from './EmailTemplates.tsx';
import { StatsTab } from '../monitoring/Stats.tsx';
import { GroupPicker, type GroupRef } from '../../components/groups/index.ts';
import {
  ErrorBox,
  LoadGate,
  Notice,
  SideNavLayout,
  Spinner,
  StatusBadge,
  usePoll,
  type SideNavGroup,
  RunActions,
} from '../../components/ui/index.ts';
import { type Detail } from './shared.tsx';
import { Overview } from './ProjectOverview.tsx';
import { AuthSettings } from './AuthSettings.tsx';
import { Logs } from './ProjectLogs.tsx';
import { Danger } from './ProjectManage.tsx';

export function ProjectPage() {
  const { t } = useTranslation(['projects', 'common']);
  const { slug = '' } = useParams();
  const busyStates = ['creating', 'starting', 'stopping', 'deleting', 'restoring', 'upgrading'];
  const { data, error, reload } = usePoll(() => api<Detail>(`/projects/${slug}`), 4000, [slug]);
  const p = data?.project;

  if (!p) return <LoadGate error={error} onRetry={reload} />;

  const base = `/projects/${slug}`;
  // The project's pages, grouped like Settings; the routes are the old tabs.
  const nav: SideNavGroup[] = [
    {
      label: t('common:kinds.project'),
      items: [
        { label: t('nav.general'), to: base, end: true },
        { label: t('nav.functions'), to: `${base}/functions` },
        { label: t('common:kinds.backups'), to: `${base}/backups` },
      ],
    },
    {
      label: t('nav.monitoring'),
      items: [
        { label: t('nav.stats'), to: `${base}/stats` },
        { label: t('common:fields.logs'), to: `${base}/logs` },
      ],
    },
    {
      label: t('nav.configuration'),
      items: [
        { label: t('nav.auth'), to: `${base}/auth` },
        { label: t('nav.emails'), to: `${base}/emails` },
        { label: t('nav.manage'), to: `${base}/danger` },
      ],
    },
  ];

  return (
    <div className="space-y-6">
      <div>
        <Link to="/supabase" className="text-sm text-muted hover:underline">
          ← {t('list.title')}
        </Link>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <h1 className="text-4xl font-light tracking-tight">{p.name}</h1>
          <StatusBadge status={p.status} />
          <GroupPicker
            type="project"
            slug={p.slug}
            group={(p as { group?: GroupRef | null }).group}
            onChange={reload}
          />
          {busyStates.includes(p.status) && <Spinner />}
          <div className="ml-auto">
            <RunActions
              path={`/projects/${p.slug}/actions`}
              running={p.status === 'running'}
              stopped={p.status === 'stopped'}
              busy={p.busy}
              kind="project"
              onDone={reload}
            />
          </div>
        </div>
        <div className="text-sm text-muted">{p.domain ?? p.url}</div>
      </div>

      {p.status === 'error' && <ErrorBox error={t('detail.lastFailed', { message: p.statusMessage })} />}
      {p.status === 'restoring' && <Notice>{t('detail.restoring')}</Notice>}
      {/* statusMessage is the server's own (English) text; statusTone says whether it is a warning. */}
      {p.status === 'running' && p.statusMessage && !p.primaryDomainChanged && (
        <Notice tone={p.statusTone === 'warn' ? 'warn' : 'ok'}>{p.statusMessage}</Notice>
      )}
      {p.status === 'upgrading' && <Notice>{t('detail.upgrading', { message: p.statusMessage })}</Notice>}
      {p.upgradeAvailable && p.status === 'running' && (
        <Notice>
          <Trans
            t={t}
            i18nKey="detail.updateAvailable"
            components={{ link: <Link className="font-medium underline" to={`/projects/${slug}/danger`} /> }}
          />
        </Notice>
      )}
      {p.status === 'creating' && <Notice>{t('detail.creating')}</Notice>}

      <SideNavLayout label={t('detail.sections', { name: p.name })} groups={nav}>
        <Routes>
          <Route index element={<Overview d={data} reload={reload} />} />
          <Route path="auth" element={<AuthSettings slug={slug} />} />
          <Route path="emails/:type?" element={<EmailTemplates slug={slug} />} />
          <Route path="functions" element={<FunctionsTab p={p} />} />
          <Route path="stats" element={<StatsTab path={`/projects/${slug}`} />} />
          <Route path="backups" element={<ProjectBackups p={p} />} />
          <Route path="logs" element={<Logs slug={slug} services={data.services} />} />
          <Route path="danger" element={<Danger p={p} reload={reload} />} />
        </Routes>
      </SideNavLayout>
    </div>
  );
}
