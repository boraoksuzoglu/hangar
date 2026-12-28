// Adding a device, or changing what it may do.

import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errorText } from '../../lib/api.ts';
import { Button, ErrorBox, Field, OptionCards, Toggle } from '../../components/ui/index.ts';
import { type NewFile } from './DeviceFile.tsx';
import { type Vpn, type VpnDevice } from './shared.ts';

type Reach = 'none' | 'all' | 'some';

export function DeviceForm({
  v,
  device,
  onClose,
  onDone,
}: {
  v: Vpn;
  device: VpnDevice | null;
  onClose: () => void;
  onDone: (file: NewFile | null) => void;
}) {
  const { t } = useTranslation(['vpn', 'common']);
  const [name, setName] = useState(device?.name ?? '');
  const [internet, setInternet] = useState(device?.internet ?? true);
  const [reach, setReach] = useState<Reach>(
    !device ? 'none' : device.reach === 'all' ? 'all' : device.reach.length ? 'some' : 'none',
  );
  const [ids, setIds] = useState<number[]>(device && device.reach !== 'all' ? device.reach : []);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    const body = { name, internet, reach: reach === 'all' ? 'all' : reach === 'some' ? ids : [] };
    try {
      if (device) {
        await api(`/vpns/${v.id}/devices/${device.id}`, { method: 'PATCH', body });
        onDone(null);
      } else {
        const r = await api<Omit<NewFile, 'name'>>(`/vpns/${v.id}/devices`, { method: 'POST', body });
        onDone({ ...r, name });
      }
    } catch (e2) {
      setErr(errorText(e2));
      setBusy(false);
    }
  };
  return (
    <form className="space-y-4" onSubmit={submit}>
      <Field label={t('form.name')}>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={t('form.namePlaceholder')}
          maxLength={60}
          required
          autoFocus={!device}
        />
      </Field>
      <Toggle checked={internet} onChange={setInternet} label={t('form.internet')} hint={t('form.internetHint')} />
      {device && device.internet !== internet && <p className="text-xs text-muted">{t('form.internetNewFile')}</p>}
      <Field label={t('form.reach')} group>
        <OptionCards<Reach>
          label={t('form.reach')}
          value={reach}
          onChange={setReach}
          options={[
            { id: 'none', label: t('form.none') },
            { id: 'all', label: t('form.all'), hint: t('form.allHint') },
            { id: 'some', label: t('form.some'), disabled: v.targets.length === 0 },
          ]}
        />
      </Field>
      {reach === 'some' && (
        <div className="max-h-64 divide-y divide-[var(--line)] overflow-y-auto rounded-inner border border-line">
          {v.targets.map((x) => (
            <label key={x.id} className="flex cursor-pointer items-center gap-3 px-3.5 py-2.5 text-sm">
              <input
                type="checkbox"
                checked={ids.includes(x.id)}
                onChange={(e) => setIds(e.target.checked ? [...ids, x.id] : ids.filter((i) => i !== x.id))}
              />
              <span className="min-w-0 flex-1 truncate">
                {x.kind === 'server' ? t('access.server', { port: x.port }) : x.title}
              </span>
              <span className="font-mono text-xs text-muted">
                {x.address}:{x.vpnPort}
              </span>
            </label>
          ))}
        </div>
      )}
      <ErrorBox error={err} />
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onClose}>
          {t('common:actions.cancel')}
        </Button>
        <Button variant="primary" type="submit" loading={busy}>
          {device ? t('common:actions.save') : t('form.submit')}
        </Button>
      </div>
    </form>
  );
}
