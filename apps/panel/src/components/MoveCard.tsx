// Moving something to another server.

import { useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { api, ApiError, errorText } from '../lib/api.ts';
import { formatDate, formatList } from '../i18n/format.ts';
import { ask, Button, chipClass, ErrorBox, Field, Notice, SettingsSection, usePoll } from './ui/index.ts';

type Blocker = { code: string; params?: Record<string, unknown> };
type Kept = {
  id: string;
  kind: 'app' | 'service' | 'project';
  slug: string;
  role: 'original' | 'copy';
  server: string;
  serverId: number | null;
  serverGone: boolean;
  stopped: boolean;
  from: string;
  to: string;
  movedAt: string;
  withService: string | null;
  removeBlockers: Blocker[];
  startBlockers: Blocker[] | null;
};

// A blocker is a server error code with its params: the errors catalog says it.
const blockerText = (b: Blocker) => errorText(new ApiError(409, b.code, b.code, b.params));

/**
 * What moves of this resource keep: a move never deletes the original, it
 * stays on the old server, stopped, until an admin removes it ("Remove
 * original", once nothing depends on it) or starts it again (the move turned
 * out wrong). After that, the moved copy is kept the same way. Renders
 * nothing when there is none (or for members: the list is admin-only).
 */
function KeptCopies({ kind, slug, onChange }: { kind: Kept['kind']; slug: string; onChange?: () => void }) {
  const { t } = useTranslation(['components', 'common']);
  const { data, reload } = usePoll(
    () => api<{ kept: Kept[] }>(`/moves/kept?kind=${kind}&slug=${encodeURIComponent(slug)}`),
    15_000,
    [kind, slug],
  );
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  if (!data?.kept.length) return null;
  const act = async (k: Kept, what: 'remove' | 'start') => {
    const ok = await ask(
      what === 'remove'
        ? {
            title: t(k.role === 'original' ? 'move.kept.removeTitle' : 'move.kept.removeCopyTitle', {
              server: k.server,
            }),
            body: t(k.serverGone ? 'move.kept.removeGoneBody' : 'move.kept.removeBody', { server: k.server }),
            confirm: t(k.role === 'original' ? 'move.kept.remove' : 'move.kept.removeCopy'),
          }
        : {
            title: t('move.kept.startTitle', { server: k.server }),
            body: t(kind === 'service' ? 'move.kept.startBodyService' : 'move.kept.startBody', {
              server: k.server,
              to: k.to,
            }),
            confirm: t('move.kept.start'),
          },
    );
    if (!ok) return;
    setBusy(`${k.id}:${what}`);
    setErr(null);
    try {
      if (what === 'remove')
        // The copy this dialog was for: refused if the move keeps the other one by now.
        await api(`/moves/${encodeURIComponent(k.id)}/kept`, {
          method: 'DELETE',
          body: { confirm: k.slug, role: k.role, server: k.serverId },
        });
      else
        await api(`/moves/${encodeURIComponent(k.id)}/start-original`, { method: 'POST', body: { confirm: k.slug } });
      reload();
      onChange?.();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="space-y-3">
      {data.kept.map((k) => (
        <Notice key={k.id} tone="warn">
          <div className="space-y-2">
            <p>
              <b>
                {t(
                  k.role === 'original'
                    ? k.stopped
                      ? 'move.kept.original'
                      : 'move.kept.originalRunning'
                    : 'move.kept.copy',
                  { server: k.server },
                )}
              </b>{' '}
              {t('move.kept.since', { from: k.from, to: k.to, date: formatDate(k.movedAt) })}
              {k.withService && <> {t('move.kept.withService', { service: k.withService })}</>}
            </p>
            {k.removeBlockers.length > 0 && (
              <ul className="list-disc space-y-0.5 pl-5 text-xs">
                {k.removeBlockers.map((b) => (
                  <li key={b.code}>{blockerText(b)}</li>
                ))}
              </ul>
            )}
            <div className="flex flex-wrap gap-2">
              <Button
                variant="danger"
                loading={busy === `${k.id}:remove`}
                disabled={!!busy || k.removeBlockers.length > 0}
                onClick={() => act(k, 'remove')}
              >
                {t(k.role === 'original' ? 'move.kept.remove' : 'move.kept.removeCopy')}
              </Button>
              {k.startBlockers && (
                <Button
                  loading={busy === `${k.id}:start`}
                  disabled={!!busy || k.startBlockers.length > 0}
                  title={k.startBlockers.map(blockerText).join(' ') || undefined}
                  onClick={() => act(k, 'start')}
                >
                  {t('move.kept.start')}
                </Button>
              )}
            </div>
            {k.startBlockers && k.startBlockers.length > 0 && (
              <p className="text-xs text-muted">
                {t('move.kept.cannotStart', { reason: k.startBlockers.map(blockerText).join(' ') })}
              </p>
            )}
          </div>
        </Notice>
      ))}
      <ErrorBox error={err} />
    </div>
  );
}

/**
 * "Move to another server" for an app, a service or a Supabase project.
 * Renders nothing on a single-server Hangar. Services and projects move by a
 * fresh backup restored on the target, so they need the backup's private key;
 * so does an app with persistent folders (`folders`).
 * readyApp: a ready-made app (a template service) is worded as an app.
 */
export function MoveCard({
  kind,
  slug,
  current,
  onMoved,
  readyApp = false,
  folders = false,
  id,
}: {
  kind: 'app' | 'service' | 'project';
  slug: string;
  current: string | null;
  onMoved?: () => void;
  readyApp?: boolean;
  folders?: boolean;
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
  // The server asked for it: a folder off the list still has data.
  const [needsKey, setNeedsKey] = useState(false);
  // Kept copies show even when no other server is left to move to.
  if (!data?.servers.length) return <KeptCopies kind={kind} slug={slug} onChange={onMoved} />;
  // `current` is the server's name as the API gives it (for the main server: data.main).
  const mainLabel = data.mainNamed === false ? t('common:serverPicker.main') : data.main;
  const atMain = current == null || current === data.main;
  const here = atMain ? mainLabel : current;
  const options = [
    { name: 'main', label: mainLabel, online: true },
    ...data.servers.map((s) => ({ name: s.name, label: s.name, online: s.online })),
  ].filter((o) => (atMain ? o.name !== 'main' : o.name !== current));
  const keyed = kind !== 'app' || folders || needsKey;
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
      if (e instanceof ApiError && e.code === 'MOVE_BACKUP_KEY_REQUIRED') setNeedsKey(true);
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
          {t(kind !== 'app' ? 'move.backupDesc' : keyed ? 'move.foldersDesc' : 'move.appDesc')}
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
      <KeptCopies kind={kind} slug={slug} onChange={onMoved} />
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
