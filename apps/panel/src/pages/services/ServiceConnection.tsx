// How apps connect to it.

import { useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { api, errorText } from '../../lib/api.ts';
import { Button, CopyField, ErrorBox, Field, Modal, Notice, Toggle, isReadyApp } from '../../components/ui/index.ts';
import { type Detail, Section } from './shared.tsx';

type Connection = {
  host: string;
  port: number | null;
  localPort: number;
  public: boolean;
  internalUrl: string | null;
  localUrl: string | null;
  env: string[];
  fields: Record<string, string>;
  login: { user: string; password: string } | null;
};

export function ConnectionSection({ d, reload }: { d: Detail; reload: () => void }) {
  const { t } = useTranslation(['services', 'common']);
  const s = d.service;
  // "this server" with one server; the service's server by name with several.
  const server = d.serverLabel;
  const [c, setC] = useState<Connection | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const reveal = async () => {
    setBusy(true);
    setErr(null);
    try {
      setC(await api<Connection>(`/services/${s.slug}/connection`));
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const setPublic = async (open: boolean) => {
    setBusy(true);
    setErr(null);
    try {
      await api(`/services/${s.slug}/public`, { method: 'PUT', body: { public: open } });
      setConfirmOpen(false);
      reload();
      if (c) setC(await api<Connection>(`/services/${s.slug}/connection`));
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (isReadyApp(s)) {
    return (
      <Section
        id="svc-connection"
        title={t('login.title')}
        desc={s.url ? t('login.address', { url: s.url }) : undefined}
      >
        {!c ? (
          <Button onClick={reveal} loading={busy}>
            {t('login.show')}
          </Button>
        ) : c.login ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t('login.user')}>
              <CopyField value={c.login.user} />
            </Field>
            <Field label={t('login.password')} hint={t('login.passwordHint')}>
              <CopyField value={c.login.password} secret />
            </Field>
          </div>
        ) : (
          <p className="text-sm text-muted">{t('login.none')}</p>
        )}
        <ErrorBox error={err} />
      </Section>
    );
  }

  return (
    <Section id="svc-connection" title={t('connection.title')} desc={t('connection.desc')}>
      <div className="text-sm">
        {t('connection.env')}{' '}
        <span className="font-mono text-xs">
          {d.service.env.concat(`${s.slug.toUpperCase().replace(/-/g, '_')}_URL`).join(', ')}
        </span>
        {d.linkedApps.length > 0 && (
          <span className="text-muted">
            {' '}
            · {t('connection.linked')}{' '}
            {d.linkedApps.map((a, i) => (
              <span key={a.slug}>
                {i > 0 && ', '}
                <Link className="underline" to={`/apps/${a.slug}/settings`}>
                  {a.name}
                </Link>
              </span>
            ))}
          </span>
        )}
      </div>
      {!c ? (
        <Button onClick={reveal} loading={busy}>
          {t('connection.show')}
        </Button>
      ) : (
        <div className="space-y-3">
          <Field label={t('connection.fromApps')}>
            <CopyField value={c.internalUrl} secret />
          </Field>
          <Field
            label={server ? t('connection.fromServerNamed', { server }) : t('connection.fromServer')}
            hint={t('connection.tunnelHint', { port: c.localPort })}
          >
            <CopyField value={c.localUrl} secret />
          </Field>
          {c.public && (
            <Field
              label={t('connection.fromInternet')}
              hint={
                server
                  ? t('connection.fromInternetHintNamed', { server, host: d.publicHost })
                  : t('connection.fromInternetHint', { host: d.publicHost })
              }
            >
              <CopyField value={c.localUrl?.replace('127.0.0.1', d.publicHost) ?? null} secret />
            </Field>
          )}
          {Object.keys(c.fields).length > 0 && (
            <div className="grid gap-3 sm:grid-cols-3">
              {Object.entries(c.fields).map(([k, v]) => (
                <Field key={k} label={k}>
                  <CopyField value={v} secret={/PASSWORD/.test(k)} />
                </Field>
              ))}
            </div>
          )}
        </div>
      )}
      <div className="border-t border-line pt-4">
        <Toggle
          checked={s.public}
          onChange={(v) => (v ? setConfirmOpen(true) : setPublic(false))}
          label={t('connection.publicToggle', { port: s.port })}
          hint={
            s.public
              ? t('connection.publicOn')
              : server
                ? t('connection.privateNamed', { server })
                : t('connection.private')
          }
        />
      </div>
      <ErrorBox error={err} />
      <Modal
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        title={t('connection.openTitle', { name: s.name })}
      >
        <div className="space-y-4 text-sm">
          <Notice tone="warn">
            <Trans
              t={t}
              i18nKey="connection.openNotice"
              values={{ port: s.port }}
              components={{ code: <span className="font-mono text-xs" /> }}
            />
          </Notice>
          <div className="flex justify-end gap-2">
            <Button onClick={() => setConfirmOpen(false)}>{t('common:actions.cancel')}</Button>
            <Button variant="danger" loading={busy} onClick={() => setPublic(true)}>
              {t('connection.open')}
            </Button>
          </div>
        </div>
      </Modal>
    </Section>
  );
}
