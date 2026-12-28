// The phones and computers that may connect.

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errorText, fmtBytes } from '../../lib/api.ts';
import { formatRelativeTime } from '../../i18n/format.ts';
import {
  ask,
  Button,
  Card,
  Dot,
  EmptyState,
  ErrorBox,
  Menu,
  Modal,
  Notice,
  SettingsSection,
} from '../../components/ui/index.ts';
import { DeviceFile, type NewFile } from './DeviceFile.tsx';
import { DeviceForm } from './DeviceForm.tsx';
import { type Vpn, type VpnDevice } from './shared.ts';

export function DevicesSection({ v, reload }: { v: Vpn; reload: () => void }) {
  const { t } = useTranslation(['vpn', 'common']);
  // The form: 'new', or the device being changed. After that, a new device's file.
  const [form, setForm] = useState<'new' | VpnDevice | null>(null);
  const [file, setFile] = useState<NewFile | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const act = async (fn: () => Promise<unknown>) => {
    setErr(null);
    try {
      await fn();
    } catch (e) {
      setErr(errorText(e));
    }
    reload();
  };
  const path = (d: VpnDevice) => `/vpns/${v.id}/devices/${d.id}`;
  const renew = async (d: VpnDevice) => {
    const ok = await ask({
      title: t('devices.renewAsk', { name: d.name }),
      body: t('devices.renewBody'),
      confirm: t('devices.renewConfirm'),
    });
    if (ok)
      await act(async () => {
        const r = await api<Omit<NewFile, 'name'>>(`${path(d)}/renew`, { method: 'POST' });
        setFile({ ...r, name: d.name });
      });
  };
  const remove = async (d: VpnDevice) => {
    const ok = await ask({
      title: t('devices.removeAsk', { name: d.name }),
      body: t('devices.removeBody'),
      confirm: t('common:actions.remove'),
    });
    if (ok) await act(() => api(path(d), { method: 'DELETE' }));
  };
  const reach = (d: VpnDevice) => {
    const n = d.reach === 'all' ? 0 : d.reach.length;
    const parts = [
      d.internet && t('devices.internet'),
      d.reach === 'all' ? t('devices.allDatabases') : n > 0 && t('devices.addresses', { count: n }),
    ].filter(Boolean);
    return parts.length ? parts.join(' + ') : t('devices.nothing');
  };
  const never = v.devices.length > 0 && v.devices.every((d) => !d.lastSeen);

  return (
    <SettingsSection
      id="vpn-devices"
      wide
      plain
      title={t('devices.title')}
      desc={t('devices.desc')}
      aside={
        v.devices.length > 0 && (
          <Button variant="primary" onClick={() => setForm('new')}>
            {t('devices.add')}
          </Button>
        )
      }
    >
      <div className="space-y-4">
        <ErrorBox error={err} />
        {never && v.state === 'running' && (
          <Notice>
            {t('devices.firewall', { port: v.port, count: v.extraPort ? 2 : 1, extra: v.extraPort ?? '' })}
          </Notice>
        )}
        <Card>
          {v.devices.length === 0 ? (
            <EmptyState
              size="compact"
              icon="shield"
              title={t('devices.empty')}
              description={t('devices.emptyHint')}
              action={{ label: t('devices.add'), onClick: () => setForm('new') }}
            />
          ) : (
            <ul className="divide-y divide-[var(--line)]">
              {v.devices.map((d) => (
                <li key={d.id} className="flex items-center gap-3 px-4 py-3 sm:px-5">
                  <Dot color={d.online ? 'var(--ok)' : 'var(--idle)'} />
                  <div className={`min-w-0 flex-1 ${d.enabled ? '' : 'opacity-60'}`}>
                    <div className="flex flex-wrap items-baseline gap-x-2">
                      <span className="min-w-0 truncate text-sm font-medium">{d.name}</span>
                      <span className="font-mono text-xs text-muted">{d.address}</span>
                    </div>
                    <div className="text-xs text-muted">{reach(d)}</div>
                    <div className="text-xs text-muted sm:hidden">
                      <Seen d={d} />
                    </div>
                  </div>
                  <div className="hidden text-right text-xs text-muted sm:block">
                    <div>
                      <Seen d={d} />
                    </div>
                    {d.down + d.up > 0 && (
                      <div title={t('devices.traffic')}>
                        ↓ {fmtBytes(d.down)} · ↑ {fmtBytes(d.up)}
                      </div>
                    )}
                  </div>
                  <Menu
                    label={t('devices.actions', { name: d.name })}
                    items={[
                      { label: t('common:actions.edit'), onClick: () => setForm(d) },
                      { label: t('devices.renew'), onClick: () => void renew(d) },
                      {
                        label: t(d.enabled ? 'devices.turnOff' : 'devices.turnOn'),
                        onClick: () => void act(() => api(path(d), { method: 'PATCH', body: { enabled: !d.enabled } })),
                      },
                      { label: t('common:actions.remove'), onClick: () => void remove(d), danger: true },
                    ]}
                  />
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
      <Modal
        open={!!form}
        onClose={() => setForm(null)}
        title={form && form !== 'new' ? form.name : t('devices.addTitle')}
      >
        {form && (
          <DeviceForm
            v={v}
            device={form === 'new' ? null : form}
            onClose={() => setForm(null)}
            onDone={(f) => {
              setForm(null);
              setFile(f);
              reload();
            }}
          />
        )}
      </Modal>
      <DeviceFile file={file} onClose={() => setFile(null)} />
    </SettingsSection>
  );
}

function Seen({ d }: { d: VpnDevice }) {
  const { t } = useTranslation('vpn');
  if (!d.enabled) return <>{t('devices.off')}</>;
  if (d.online) return <span className="text-[var(--accent-text)]">{t('devices.online')}</span>;
  return <>{d.lastSeen ? t('devices.seen', { ago: formatRelativeTime(d.lastSeen) }) : t('devices.never')}</>;
}
