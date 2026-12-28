// What devices can be let to: the server's databases, and addresses added by hand.

import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { api, errorText } from '../../lib/api.ts';
import { BrandLogo, hasBrand } from '../../components/brands.tsx';
import {
  ask,
  Button,
  Card,
  CopyButton,
  EmptyState,
  ErrorBox,
  Field,
  KindIcon,
  LoadGate,
  Menu,
  Modal,
  OptionCards,
  SettingsSection,
  StateIcon,
  usePoll,
} from '../../components/ui/index.ts';
import { type Vpn, type VpnTarget } from './shared.ts';

const pageOf = (x: VpnTarget) =>
  x.kind === 'project' ? `/projects/${x.name}` : x.kind === 'service' ? `/services/${x.name}` : null;

export function AccessSection({ v, reload }: { v: Vpn; reload: () => void }) {
  const { t } = useTranslation(['vpn', 'common']);
  const [adding, setAdding] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const title = (x: VpnTarget) => (x.kind === 'server' ? t('access.server', { port: x.port }) : x.title);
  const users = (x: VpnTarget) =>
    v.devices.filter((d) => d.enabled && (d.reach === 'all' ? x.auto : d.reach.includes(x.id))).length;
  const remove = async (x: VpnTarget) => {
    const ok = await ask({
      title: t('access.removeAsk', { name: title(x) }),
      body: t('access.removeBody'),
      confirm: t('common:actions.remove'),
    });
    if (!ok) return;
    setErr(null);
    await api(`/vpns/${v.id}/targets/${x.id}`, { method: 'DELETE' }).catch((e) => setErr(errorText(e)));
    reload();
  };
  return (
    <SettingsSection
      id="vpn-access"
      wide
      plain
      title={t('access.title')}
      desc={t('access.desc')}
      aside={<Button onClick={() => setAdding(true)}>{t('access.add')}</Button>}
    >
      <div className="space-y-4">
        <ErrorBox error={err} />
        <Card>
          {v.targets.length === 0 ? (
            <EmptyState size="compact" icon="server" title={t('access.empty')} description={t('access.emptyHint')} />
          ) : (
            <ul className="divide-y divide-[var(--line)]">
              {v.targets.map((x) => {
                const n = users(x);
                const page = pageOf(x);
                const at = `${x.address}:${x.vpnPort}`;
                return (
                  <li key={x.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 sm:px-5">
                    <span className="grid h-8 w-8 shrink-0 place-items-center rounded-tile bg-surface-2 text-muted">
                      {hasBrand(x.template) ? (
                        <BrandLogo id={x.template} size={16} />
                      ) : x.kind === 'server' ? (
                        <StateIcon name="server" size={16} />
                      ) : (
                        <KindIcon kind="service" />
                      )}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium">
                        {page ? (
                          <Link to={page} className="hover:underline">
                            {title(x)}
                          </Link>
                        ) : (
                          title(x)
                        )}
                      </div>
                      <div className="text-xs text-muted">
                        {x.up === false ? (
                          <span className="text-[var(--warn-text)]">{t('access.down')}</span>
                        ) : n ? (
                          t('access.devices', { count: n })
                        ) : (
                          t('access.nobody')
                        )}
                      </div>
                    </div>
                    {/* On a phone the address gets a line of its own, under the name. */}
                    <div className="flex basis-full items-center gap-2 ps-11 sm:basis-auto sm:ps-0">
                      <code className="flex-1 font-mono text-xs">{at}</code>
                      <CopyButton value={at} />
                      {!x.auto && (
                        <Menu
                          label={t('access.actions', { name: title(x) })}
                          items={[{ label: t('common:actions.remove'), onClick: () => void remove(x), danger: true }]}
                        />
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      </div>
      <Modal open={adding} onClose={() => setAdding(false)} title={t('access.addTitle')}>
        <AddTarget
          v={v}
          onClose={() => setAdding(false)}
          onDone={() => {
            setAdding(false);
            reload();
          }}
        />
      </Modal>
    </SettingsSection>
  );
}

function AddTarget({ v, onClose, onDone }: { v: Vpn; onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation(['vpn', 'common']);
  const { data, error, reload } = usePoll(
    () => api<{ containers: { name: string; ports: number[] }[] }>(`/vpns/${v.id}/containers`),
    0,
  );
  const [kind, setKind] = useState<'container' | 'server'>('container');
  const [name, setName] = useState('');
  const [port, setPort] = useState('');
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api(`/vpns/${v.id}/targets`, { method: 'POST', body: { kind, name, port: Number(port), address } });
      onDone();
    } catch (e2) {
      setErr(errorText(e2));
      setBusy(false);
    }
  };
  return (
    <form className="space-y-4" onSubmit={submit}>
      <OptionCards<'container' | 'server'>
        label={t('access.kind')}
        value={kind}
        onChange={setKind}
        options={[
          { id: 'container', label: t('access.container'), hint: t('access.containerHint') },
          { id: 'server', label: t('access.serverPort'), hint: t('access.serverHint') },
        ]}
      />
      {kind === 'container' &&
        (!data ? (
          <LoadGate error={error} onRetry={reload} variant="section" />
        ) : (
          <Field label={t('access.container')} hint={data.containers.length ? undefined : t('access.noContainers')}>
            <select
              value={name}
              required
              onChange={(e) => {
                setName(e.target.value);
                const [first] = data.containers.find((c) => c.name === e.target.value)?.ports ?? [];
                if (first) setPort(String(first));
              }}
            >
              <option value="">{t('common:actions.select')}</option>
              {data.containers.map((c) => (
                <option key={c.name}>{c.name}</option>
              ))}
            </select>
          </Field>
        ))}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t('access.port')}>
          <input
            value={port}
            onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))}
            inputMode="numeric"
            placeholder={kind === 'server' ? '22' : '27017'}
            required
          />
        </Field>
        <Field label={t('access.address')} hint={t('access.addressHint', { range: v.range })}>
          <input value={address} onChange={(e) => setAddress(e.target.value.trim())} placeholder={t('access.auto')} />
        </Field>
      </div>
      <p className="text-xs text-muted">{t('access.addNote')}</p>
      <ErrorBox error={err} />
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onClose}>
          {t('common:actions.cancel')}
        </Button>
        <Button variant="primary" type="submit" loading={busy}>
          {t('common:actions.add')}
        </Button>
      </div>
    </form>
  );
}
