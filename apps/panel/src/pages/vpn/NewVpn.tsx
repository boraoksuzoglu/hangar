// Adding WireGuard to a server: a new one, or the one the server has already.

import { useState, type FormEvent } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';
import { api, errorText } from '../../lib/api.ts';
import { CodeBlock } from '../../components/CodeBlock.tsx';
import { Button, ErrorBox, Field, Notice, ServerPicker, Toggle } from '../../components/ui/index.ts';
import { vpnPath } from './shared.ts';

const CONF_START = ['[Interface]', 'Address = 10.8.0.1/24', '…'].join('\n');

export function NewVpnForm({ onBack, onClose }: { onBack: () => void; onClose: () => void }) {
  const { t } = useTranslation(['vpn', 'common']);
  const navigate = useNavigate();
  const [server, setServer] = useState('');
  const [existing, setExisting] = useState(false);
  const [conf, setConf] = useState('');
  const [advanced, setAdvanced] = useState(false);
  const [port, setPort] = useState('51820');
  const [range, setRange] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const r = existing
        ? await api<{ id: number }>('/vpns/import', { method: 'POST', body: { server, conf } })
        : await api<{ id: number }>('/vpns', { method: 'POST', body: { server, port: Number(port), range } });
      onClose();
      navigate(vpnPath(r.id));
    } catch (e2) {
      setErr(errorText(e2));
      setBusy(false);
    }
  };
  return (
    <form className="space-y-4" onSubmit={submit}>
      <p className="text-sm text-muted">{t('new.desc')}</p>
      <ServerPicker value={server} onChange={setServer} hint={t('new.serverHint')} />
      <Toggle checked={existing} onChange={setExisting} label={t('new.existing')} hint={t('new.existingHint')} />
      {existing ? (
        <>
          {!server && (
            <div className="space-y-2">
              <p className="text-sm text-muted">{t('new.command')}</p>
              <CodeBlock lang="bash" code="sudo ./hangar vpn import wg0" />
            </div>
          )}
          <Field
            label={t(server ? 'new.conf' : 'new.confInstead')}
            hint={<Trans t={t} i18nKey="new.confHint" components={{ code: <code /> }} />}
          >
            <textarea
              className="font-mono text-xs"
              rows={6}
              value={conf}
              onChange={(e) => setConf(e.target.value)}
              placeholder={CONF_START}
              spellCheck={false}
              autoComplete="off"
              required
            />
          </Field>
        </>
      ) : (
        <>
          <Toggle checked={advanced} onChange={setAdvanced} label={t('common:fields.advanced')} />
          {advanced && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t('settings.port')}>
                <input
                  value={port}
                  onChange={(e) => setPort(e.target.value.replace(/\D/g, '').slice(0, 5))}
                  inputMode="numeric"
                  required
                />
              </Field>
              <Field label={t('settings.range')} hint={t('new.rangeHint')}>
                <input value={range} onChange={(e) => setRange(e.target.value.trim())} placeholder={t('access.auto')} />
              </Field>
            </div>
          )}
          <Notice>{t('new.firewall', { port: port || '51820' })}</Notice>
        </>
      )}
      <ErrorBox error={err} />
      <div className="flex justify-between gap-2">
        <Button type="button" variant="ghost" onClick={onBack}>
          ← {t('common:actions.back')}
        </Button>
        <Button variant="primary" type="submit" loading={busy}>
          {t(existing ? 'new.takeOver' : 'common:actions.create')}
        </Button>
      </div>
    </form>
  );
}
