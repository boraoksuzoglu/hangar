import { useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { api, errorText } from './api.ts';
import { formatList } from './i18n/format.ts';
import { Button, chipClass, ErrorBox, Field, Notice, SettingsSection, usePoll } from './ui.tsx';

/**
 * "Move to another server" for an app, a service or a Supabase project.
 * Renders nothing on a single-server Hangar. Services and projects move by a
 * fresh backup restored on the target, so they need the backup's private key.
 * readyApp: a ready-made app (a template service) is worded as an app.
 */
export function MoveCard({
  kind,
  slug,
  current,
  onMoved,
  readyApp = false,
  id,
}: {
  kind: 'app' | 'service' | 'project';
  slug: string;
  current: string | null;
  onMoved?: () => void;
  readyApp?: boolean;
  id?: string;
}) {
  const { t } = useTranslation(['components', 'common']);
  const { data } = usePoll(
    () => api<{ main: string; mainNamed?: boolean; servers: { name: string; online: boolean }[] }>('/servers/choices'),
    0,
  );
  const [to, setTo] = useState('');
  const [identity, setIdentity] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  if (!data?.servers.length) return null;
  // `current` is the server's name as the API gives it (for the main server: data.main).
  const mainLabel = data.mainNamed === false ? t('common:serverPicker.main') : data.main;
  const atMain = current == null || current === data.main;
  const here = atMain ? mainLabel : current;
  const options = [
    { name: 'main', label: mainLabel, online: true },
    ...data.servers.map((s) => ({ name: s.name, label: s.name, online: s.online })),
  ].filter((o) => (atMain ? o.name !== 'main' : o.name !== current));
  const keyed = kind !== 'app';
  // A ready-made app is a template service, but people know it as an app.
  const what = readyApp ? 'app' : kind;
  const submit = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ to: string; apps?: string[] }>(
        `/${kind === 'project' ? 'projects' : kind === 'app' ? 'apps' : 'services'}/${slug}/move`,
        {
          method: 'POST',
          body: { server: to, identity: keyed ? identity : undefined },
        },
      );
      setIdentity('');
      setDone(
        [t('move.moving', { server: r.to }), r.apps?.length ? t('move.linkedApps', { apps: formatList(r.apps) }) : '']
          .filter(Boolean)
          .join(' '),
      );
      onMoved?.();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsSection
      id={id}
      title={t('move.title')}
      desc={
        <>
          <Trans t={t} i18nKey="move.current" values={{ server: here }} components={{ b: <b /> }} />{' '}
          {kind === 'app' ? t('move.appDesc') : t('move.backupDesc')}
          {kind === 'service' && !readyApp && <> {t('move.serviceApps')}</>}
        </>
      }
    >
      <Field label={t('move.target')} group>
        <div className="flex flex-wrap gap-1.5">
          {options.map((o) => (
            <button
              key={o.name}
              type="button"
              disabled={!o.online}
              onClick={() => setTo(o.name)}
              className={chipClass(to === o.name)}
            >
              {o.label}
            </button>
          ))}
        </div>
      </Field>
      {keyed && (
        <Field label={t('move.key')} hint={t('move.keyHint')}>
          <textarea
            rows={2}
            value={identity}
            onChange={(e) => setIdentity(e.target.value)}
            placeholder="AGE-SECRET-KEY-1…"
            className="font-mono text-xs"
          />
        </Field>
      )}
      <ErrorBox error={err} />
      {done && <Notice tone="ok">{done}</Notice>}
      <Button
        variant="primary"
        loading={busy}
        disabled={!to || (keyed && !identity.includes('AGE-SECRET-KEY-1'))}
        onClick={submit}
      >
        {t(`move.submit.${what}`)}
      </Button>
    </SettingsSection>
  );
}
