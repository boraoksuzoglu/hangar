// The page of one service.

import { useTranslation } from 'react-i18next';
import { Link, Navigate, useLocation, useParams } from 'react-router';
import { api } from '../../lib/api.ts';
import { BrandLogo } from '../../components/brands.tsx';
import { useServiceTexts } from './ServiceSize.tsx';
import { AddressesSection } from '../domains/AddressesSection.tsx';
import { GroupPicker } from '../../components/groups/index.ts';
import {
  ErrorBox,
  LoadGate,
  Notice,
  SettingsStack,
  SideNavLayout,
  Spinner,
  StatusBadge,
  usePoll,
  isReadyApp,
  readyAppPath,
  type SideNavGroup,
  RunActions,
} from '../../components/ui/index.ts';
import { type Detail } from './shared.tsx';
import { ConnectionSection } from './ServiceConnection.tsx';
import { BackupsSection } from './ServiceBackups.tsx';
import { Containers, SizeSection, ManageSection } from './ServiceManage.tsx';

const busyStates = ['creating', 'starting', 'stopping', 'deleting', 'restoring'];

/**
 * A service's page. A ready-made web app (Umami…) uses the same page under
 * /apps/ready/<slug>, worded as an app; each kind's old address redirects to
 * its own one.
 */
export function ServiceDetailPage() {
  const { t } = useTranslation(['services', 'common', 'failover']);
  const texts = useServiceTexts();
  const { slug = '' } = useParams();
  const { pathname } = useLocation();
  const { data, error, reload } = usePoll(() => api<Detail>(`/services/${slug}`), 4000, [slug]);
  if (!data || data.service.slug !== slug) return <LoadGate error={error} onRetry={reload} />;
  const s = data.service;
  const ready = isReadyApp(s);
  const home = ready ? readyAppPath(s.slug) : `/services/${s.slug}`;
  if (pathname !== home) return <Navigate to={home} replace />;
  // One page: the side navigation scrolls to its sections (listed once they are on the page).
  const nav: SideNavGroup[] = [
    {
      label: t(ready ? 'common:kinds.app' : 'common:kinds.service'),
      items: [
        { label: t(ready ? 'login.title' : 'connection.title'), anchor: 'svc-connection' },
        { label: t('nav.addresses'), anchor: 'svc-addresses' },
        { label: t('common:kinds.backups'), anchor: 'svc-backups' },
      ],
    },
    { label: t('nav.monitoring'), items: [{ label: t('containers.title'), anchor: 'svc-containers' }] },
    {
      label: t('nav.configuration'),
      items: [
        { label: t('size.title'), anchor: 'svc-size' },
        { label: t('common:fields.domain'), anchor: 'svc-domain' },
        { label: t('failover:app.title'), anchor: 'svc-failover' },
        { label: t('nav.move'), anchor: 'svc-move' },
        { label: t('common:actions.delete'), anchor: 'svc-delete' },
      ],
    },
  ];
  return (
    <div className="space-y-6">
      <div>
        <Link to={ready ? '/apps' : '/services'} className="text-sm text-muted hover:underline">
          ← {t(ready ? 'common:kinds.apps' : 'common:kinds.services')}
        </Link>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <span className="grid h-12 w-12 place-items-center rounded-tile border border-[var(--line)] bg-surface-2">
            <BrandLogo id={s.template} size={26} />
          </span>
          <h1 className="text-4xl font-light tracking-tight">{s.name}</h1>
          <StatusBadge status={s.status} />
          <GroupPicker type="service" slug={s.slug} group={s.group} onChange={reload} />
          {busyStates.includes(s.status) && <Spinner />}
          <div className="ml-auto">
            <RunActions
              path={`/services/${s.slug}/actions`}
              running={s.status === 'running'}
              stopped={s.status === 'stopped'}
              busy={s.busy}
              kind={ready ? 'app' : 'service'}
              onDone={reload}
            />
          </div>
        </div>
        <div className="text-sm text-muted">
          {s.templateName}
          {ready && <> · {t('detail.readyApp')}</>} · {s.slug}
          {s.serverName && <> · {t('detail.server', { name: s.serverName })}</>}
          {s.url && (
            <>
              {' · '}
              <a className="underline" href={s.url} target="_blank" rel="noreferrer">
                {s.url.replace(/^https?:\/\//, '')}
              </a>
            </>
          )}
        </div>
      </div>

      {s.status === 'error' && <ErrorBox error={t('detail.lastFailed', { message: s.statusMessage })} />}
      {s.status === 'creating' && <Notice>{t('detail.creating')}</Notice>}
      {s.status === 'restoring' && <Notice>{t('detail.restoring')}</Notice>}
      {s.status === 'running' && s.statusMessage && (
        <Notice tone={s.statusTone === 'warn' ? 'warn' : 'ok'}>{s.statusMessage}</Notice>
      )}
      {s.status === 'running' && s.firstRun && s.url && (
        <Notice tone="warn">
          {texts.firstRun(s.template, s.firstRun)}{' '}
          <a className="font-medium underline" href={s.url} target="_blank" rel="noreferrer">
            {s.url.replace(/^https?:\/\//, '')} ↗
          </a>
        </Notice>
      )}
      {data.domainStatus?.state === 'error' && (
        <Notice tone="warn">{t('detail.domainProblem', { message: data.domainStatus.message })}</Notice>
      )}

      <SideNavLayout label={t('common:sideNav.sections', { label: s.name })} groups={nav}>
        <SettingsStack>
          {s.status === 'running' && <ConnectionSection d={data} reload={reload} />}
          {s.domain && <AddressesSection id="svc-addresses" kind="service" slug={s.slug} hideEmpty />}
          <BackupsSection s={s} />
          <Containers slug={s.slug} d={data} />
          <SizeSection d={data} reload={reload} />
          <ManageSection d={data} reload={reload} />
        </SettingsStack>
      </SideNavLayout>
    </div>
  );
}
