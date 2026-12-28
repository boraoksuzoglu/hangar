// WireGuard on one server: its devices, what they reach, its settings.

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router';
import { api, errorText } from '../../lib/api.ts';
import { BrandLogo } from '../../components/brands.tsx';
import {
  ask,
  Button,
  ErrorBox,
  LoadGate,
  Notice,
  ReadyBadge,
  RunActions,
  SettingsSection,
  SettingsStack,
  SideNavLayout,
  StatusPill,
  usePoll,
} from '../../components/ui/index.ts';
import { AccessSection } from './Access.tsx';
import { DevicesSection } from './Devices.tsx';
import { UsesSection } from './Uses.tsx';
import { VpnSettings } from './VpnSettings.tsx';
import { type Vpn } from './shared.ts';

const COLOR = { running: 'var(--ok)', stopped: 'var(--bad)', offline: 'var(--warn)', ready: 'var(--idle)' };

export function VpnPage() {
  const { t } = useTranslation(['vpn', 'common']);
  const { id = '' } = useParams();
  const { data: v, error, reload } = usePoll(() => api<Vpn>(`/vpns/${id}`), 5000, [id]);
  if (!v) return <LoadGate error={error} onRetry={reload} />;
  const server = v.serverName ?? t('common:serverPicker.main');
  const groups = [
    {
      items: [
        { label: t('devices.title'), anchor: 'vpn-devices' },
        { label: t('access.title'), anchor: 'vpn-access' },
        { label: t('uses.title'), anchor: 'vpn-uses' },
        { label: t('settings.title'), anchor: 'vpn-settings' },
        { label: t('common:actions.delete'), anchor: 'vpn-delete' },
      ],
    },
  ];
  return (
    <div className="space-y-6">
      <div>
        <Link to="/apps" className="text-sm text-muted hover:underline">
          ← {t('common:kinds.apps')}
        </Link>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <span className="grid h-12 w-12 place-items-center rounded-tile border border-[var(--line)] bg-surface-2">
            <BrandLogo id="wireguard" size={26} />
          </span>
          <h1 className="text-4xl font-light tracking-tight">WireGuard</h1>
          <StatusPill color={COLOR[v.state]}>{t(`state.${v.state}`)}</StatusPill>
          <ReadyBadge />
          <div className="ml-auto">
            <RunActions
              path={`/vpns/${v.id}`}
              running={v.state === 'running' || v.state === 'stopped'}
              stopped={v.state === 'ready'}
              restart={false}
              noun="WireGuard"
              stopNote={t('stopNote')}
              onDone={reload}
            />
          </div>
        </div>
        <div className="text-sm text-muted">
          {t('server', { name: server })}
          {v.endpointNow && ` · ${v.endpointNow}:${v.port}`}
        </div>
      </div>

      <ErrorBox error={error} />
      {v.state === 'ready' && <Notice tone="warn">{t('readyNote', { port: v.port })}</Notice>}
      {v.state === 'stopped' && <Notice tone="warn">{t('stoppedNote')}</Notice>}
      {v.state === 'offline' && <Notice tone="warn">{t('offlineNote', { server })}</Notice>}

      <SideNavLayout label={t('common:sideNav.sections', { label: 'WireGuard' })} groups={groups}>
        <SettingsStack>
          <DevicesSection v={v} reload={reload} />
          <AccessSection v={v} reload={reload} />
          <UsesSection v={v} />
          <VpnSettings key={v.id} v={v} reload={reload} />
          <DeleteSection v={v} />
        </SettingsStack>
      </SideNavLayout>
    </div>
  );
}

function DeleteSection({ v }: { v: Vpn }) {
  const { t } = useTranslation(['vpn', 'common']);
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const remove = async () => {
    if (!(await ask({ title: t('delete.ask'), body: t('delete.body'), confirm: t('common:actions.delete') }))) return;
    setBusy(true);
    setErr(null);
    try {
      await api(`/vpns/${v.id}`, { method: 'DELETE' });
      navigate('/apps');
    } catch (e) {
      setErr(errorText(e));
      setBusy(false);
    }
  };
  return (
    <SettingsSection id="vpn-delete" title={t('common:actions.delete')} desc={t('delete.desc')}>
      <Button variant="danger" onClick={remove} loading={busy}>
        {t('delete.button')}
      </Button>
      <ErrorBox error={err} />
    </SettingsSection>
  );
}
