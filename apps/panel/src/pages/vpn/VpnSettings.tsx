// The address and ports devices connect to, and their name servers.

import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errorText } from '../../lib/api.ts';
import { CopyField, Field, Notice, SaveBar, SettingsSection, Toggle } from '../../components/ui/index.ts';
import { type Vpn } from './shared.ts';

const values = (v: Vpn) => ({
  endpoint: v.endpoint ?? '',
  port: String(v.port),
  extraPort: v.extraPort ? String(v.extraPort) : '',
  dns: v.dns,
});

export function VpnSettings({ v, reload }: { v: Vpn; reload: () => void }) {
  const { t } = useTranslation('vpn');
  const saved = values(v);
  const [draft, setDraft] = useState<Partial<typeof saved>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const f = { ...saved, ...draft };
  const keys = (Object.keys(saved) as (keyof typeof saved)[]).filter((k) => f[k] !== saved[k]);
  const set = (k: keyof typeof saved, x: string) => {
    setDone(null);
    setDraft((d) => ({ ...d, [k]: x }));
  };
  const digits = (x: string) => x.replace(/\D/g, '').slice(0, 5);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api(`/vpns/${v.id}`, { method: 'PATCH', body: Object.fromEntries(keys.map((k) => [k, f[k]])) });
      setDraft({});
      setDone(t('settings.saved'));
      reload();
    } catch (e2) {
      setErr(errorText(e2));
    } finally {
      setBusy(false);
    }
  };
  const devicesNeedIt = v.devices.length > 0 && keys.some((k) => k !== 'extraPort');
  return (
    <SettingsSection id="vpn-settings" title={t('settings.title')} desc={t('settings.desc')}>
      <form id="vpn-form" className="space-y-4" onSubmit={submit}>
        <Field label={t('settings.endpoint')} hint={t('settings.endpointHint')}>
          <input
            value={f.endpoint}
            onChange={(e) => set('endpoint', e.target.value.trim())}
            placeholder={v.endpoint ? 'vpn.example.com' : (v.endpointNow ?? 'vpn.example.com')}
          />
        </Field>
        <Field label={t('settings.port')}>
          <input value={f.port} onChange={(e) => set('port', digits(e.target.value))} inputMode="numeric" required />
        </Field>
        <Toggle
          checked={!!f.extraPort}
          onChange={(on) => set('extraPort', on ? saved.extraPort || '443' : '')}
          label={t('settings.extra', { port: f.extraPort || '443' })}
          hint={t('settings.extraHint')}
        />
        <Field label={t('settings.dns')} hint={t('settings.dnsHint')}>
          <input value={f.dns} onChange={(e) => set('dns', e.target.value)} placeholder="1.1.1.1" />
        </Field>
        {devicesNeedIt && <Notice tone="warn">{t('settings.newFiles')}</Notice>}
      </form>
      <Field label={t('settings.range')} group>
        <CopyField value={v.range} />
      </Field>
      <Field label={t('settings.publicKey')} group>
        <CopyField value={v.publicKey} />
      </Field>
      <SaveBar
        dirty={keys.length > 0}
        busy={busy}
        error={err}
        saved={done}
        changed={keys.map((k) => t(`settings.names.${k}`))}
        formId="vpn-form"
        onReset={() => {
          setDraft({});
          setErr(null);
        }}
      />
    </SettingsSection>
  );
}
