// Backups of a project: list, restore, point-in-time recovery.

import { useEffect, useState, type FormEvent } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';
import { api, errorText, fmtBytes, type Project } from '../../lib/api.ts';
import { formatDate } from '../../i18n/format.ts';
import { useAppState } from '../../lib/app-state.ts';
import {
  ask,
  Button,
  EmptyState,
  ErrorBox,
  Field,
  LoadGate,
  Modal,
  Notice,
  ServerPicker,
  SettingsSection,
  SettingsStack,
  Spinner,
  Toggle,
  usePoll,
} from '../../components/ui/index.ts';

export type Backup = {
  id: number;
  project_slug: string;
  prefix: string | null;
  status: 'running' | 'ok' | 'error';
  // bucket: only in the bucket (restoring without the registry backup).
  trigger: 'nightly' | 'manual' | 'before-delete' | 'bucket';
  started_at: string;
  finished_at: string | null;
  bytes: number;
  message: string;
};

// What started a backup → its key under backups:trigger.
const TRIGGER = { nightly: 'nightly', manual: 'manual', 'before-delete': 'beforeDelete', bucket: 'bucket' } as const;
const isTrigger = (s: string): s is keyof typeof TRIGGER => Object.hasOwn(TRIGGER, s);

export function ProjectBackups({ p }: { p: Project }) {
  const { t } = useTranslation(['backups', 'common']);
  const { data, error, reload } = usePoll(
    () =>
      api<{ status: { configured: boolean; bucket: string | null }; backups: Backup[] }>(`/projects/${p.slug}/backups`),
    5000,
    [p.slug],
  );
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [restoreFrom, setRestoreFrom] = useState<string | null>(null);
  if (!data) return <LoadGate error={error} onRetry={reload} />;
  const runningNow = data.backups.some((b) => b.status === 'running');

  return (
    <div className="space-y-8">
      {!data.status.configured && <Notice tone="warn">{t('notConfigured')}</Notice>}
      <SettingsStack>
        <SettingsSection
          wide
          title={t('common:kinds.backups')}
          desc={
            data.status.bucket ? (
              <Trans
                t={t}
                i18nKey="list.desc"
                values={{ bucket: data.status.bucket }}
                components={{ code: <code /> }}
              />
            ) : (
              t('list.descNoBucket')
            )
          }
          aside={
            <Button
              variant="primary"
              loading={busy || runningNow}
              disabled={!data.status.configured || p.status !== 'running'}
              onClick={async () => {
                setBusy(true);
                setErr(null);
                try {
                  await api(`/projects/${p.slug}/backups`, { method: 'POST' });
                  setTimeout(reload, 800);
                } catch (e) {
                  setErr(errorText(e));
                } finally {
                  setBusy(false);
                }
              }}
            >
              {runningNow ? t('list.backingUp') : t('list.backUpNow')}
            </Button>
          }
        >
          <ErrorBox error={err} />
          <BackupTable backups={data.backups} onRestore={setRestoreFrom} />
        </SettingsSection>
        {data.status.configured && <PitrSection p={p} />}
      </SettingsStack>
      <RestoreModal source={restoreFrom} sourceProject={p} onClose={() => setRestoreFrom(null)} />
    </div>
  );
}

function BackupTable({ backups, onRestore }: { backups: Backup[]; onRestore: (prefix: string) => void }) {
  const { t } = useTranslation(['backups', 'common']);
  if (!backups.length) return <EmptyState size="compact" icon="backup" title={t('list.empty')} />;
  return (
    <table className="w-full text-sm">
      <thead className="text-left text-xs text-muted">
        <tr className="border-b border-line">
          <th className="py-2 font-medium">{t('table.date')}</th>
          <th className="py-2 font-medium">{t('common:fields.type')}</th>
          <th className="py-2 font-medium">{t('table.size')}</th>
          <th className="py-2 font-medium">{t('common:fields.status')}</th>
          <th className="py-2" />
        </tr>
      </thead>
      <tbody>
        {backups.map((b) => (
          <tr key={b.id} className="border-b border-line last:border-0">
            <td className="py-2">{formatDate(b.finished_at ?? b.started_at)}</td>
            <td className="py-2 text-muted">{isTrigger(b.trigger) ? t(`trigger.${TRIGGER[b.trigger]}`) : b.trigger}</td>
            <td className="py-2 tabular-nums">{b.status === 'ok' ? fmtBytes(b.bytes) : '—'}</td>
            <td className="py-2">
              {b.status === 'ok' ? (
                '✓'
              ) : b.status === 'running' ? (
                <Spinner />
              ) : (
                <span className="text-[var(--bad)]" title={b.message}>
                  {t('table.failed', { message: b.message.slice(0, 80) })}
                </span>
              )}
            </td>
            <td className="py-2 text-right">
              {b.status === 'ok' && b.prefix && (
                <Button variant="ghost" onClick={() => onRestore(b.prefix!)}>
                  {t('table.restore')}
                </Button>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// Restore always creates a NEW project, so the original stays untouched.
export function RestoreModal({
  source,
  sourceProject,
  onClose,
}: {
  source: string | null;
  sourceProject?: Project;
  onClose: () => void;
}) {
  const { t } = useTranslation(['backups', 'common']);
  const { state } = useAppState();
  const navigate = useNavigate();
  const srcSlug = source?.split('/')[0] ?? '';
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [domain, setDomain] = useState('');
  const [keepKeys, setKeepKeys] = useState(true);
  const [identity, setIdentity] = useState('');
  const [server, setServer] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!source) return;
    const base = `${srcSlug}-restore`.slice(0, 32);
    setName(t('restore.defaultName', { name: sourceProject?.name ?? srcSlug }));
    setSlug(base);
    setDomain('');
    setIdentity('');
    // Next to the original by default (main server when it is gone).
    setServer(sourceProject?.serverName ?? '');
    setError(null);
  }, [source, srcSlug, sourceProject?.name, sourceProject?.serverName, t]);
  const suggested = state.domainSuffix && slug ? `${slug}.${state.domainSuffix}` : '';

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ project: Project }>('/restore', {
        method: 'POST',
        body: { source, name, slug, domain: domain || suggested, keepKeys, identity, server },
      });
      setIdentity('');
      onClose();
      navigate(`/projects/${r.project.slug}`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={!!source} onClose={onClose} title={t('restore.title')}>
      <form className="space-y-4" onSubmit={submit}>
        <Notice>
          <Trans
            t={t}
            i18nKey="restore.notice"
            values={{ source }}
            components={{ b: <b />, code: <code className="text-xs" /> }}
          />
        </Notice>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t('restore.name')}>
            <input value={name} onChange={(e) => setName(e.target.value)} required />
          </Field>
          <Field label={t('common:fields.shortName')}>
            <input
              value={slug}
              onChange={(e) => setSlug(e.target.value.toLowerCase())}
              pattern="[a-z][a-z0-9\-]{1,30}[a-z0-9]"
              required
            />
          </Field>
        </div>
        <Field label={t('common:fields.domain')}>
          <input
            value={domain}
            onChange={(e) => setDomain(e.target.value.toLowerCase().trim())}
            placeholder={suggested || 'api.example.com'}
          />
        </Field>
        <ServerPicker value={server} onChange={setServer} hint={t('restore.serverHint')} />
        <Toggle
          checked={keepKeys}
          onChange={setKeepKeys}
          label={t('restore.keepKeys')}
          hint={t('restore.keepKeysHint')}
        />
        <Field label={t('restore.key')} hint={t('restore.keyHint')}>
          <textarea
            value={identity}
            onChange={(e) => setIdentity(e.target.value)}
            rows={3}
            required
            autoComplete="off"
            spellCheck={false}
            className="font-mono text-xs"
            placeholder="AGE-SECRET-KEY-1…"
          />
          <input
            type="file"
            className="mt-2 text-xs"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (f) setIdentity(await f.text());
              e.target.value = '';
            }}
          />
        </Field>
        <ErrorBox error={error} />
        <div className="flex justify-end gap-2">
          <Button type="button" onClick={onClose}>
            {t('common:actions.cancel')}
          </Button>
          <Button variant="primary" type="submit" loading={busy} disabled={!identity.includes('AGE-SECRET-KEY-1')}>
            {t('restore.submit')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

// Projects page: restore from any backup, including deleted projects (admin).
export function RestoreFromBackupButton() {
  const { t } = useTranslation(['backups', 'common']);
  const [open, setOpen] = useState(false);
  const [slug, setSlug] = useState('');
  const [source, setSource] = useState<string | null>(null);
  const sources = usePoll(() => api<{ sources: { slug: string; n: number; last: string }[] }>('/backups/sources'), 0, [
    open,
  ]);
  const backups = usePoll(
    () => (slug ? api<{ backups: Backup[] }>(`/backups/source/${slug}`) : Promise.resolve({ backups: [] as Backup[] })),
    0,
    [slug],
  );
  if (!sources.data?.sources.length) return null;
  return (
    <>
      <Button onClick={() => setOpen(true)}>{t('restore.title')}</Button>
      <Modal open={open} onClose={() => setOpen(false)} title={t('pick.title')}>
        <div className="space-y-4">
          <Field label={t('common:kinds.project')}>
            <select value={slug} onChange={(e) => setSlug(e.target.value)}>
              <option value="">{t('common:actions.select')}</option>
              {sources.data.sources.map((s) => (
                <option key={s.slug} value={s.slug}>
                  {s.slug} ({t('common:counts.backup', { count: s.n })})
                </option>
              ))}
            </select>
          </Field>
          {slug &&
            (backups.data ? (
              <BackupTable
                backups={backups.data.backups}
                onRestore={(prefix) => {
                  setOpen(false);
                  setSource(prefix);
                }}
              />
            ) : (
              <LoadGate error={backups.error} onRetry={backups.reload} variant="rows" count={3} />
            ))}
        </div>
      </Modal>
      <RestoreModal source={source} onClose={() => setSource(null)} />
    </>
  );
}

type PitrIssue = 'storage' | 'list' | 'local' | 'error' | 'backlog' | 'base' | 'marker';
type Pitr = {
  // Older agents send only `enabled`.
  state?: 'enabled' | 'degraded' | 'disabling' | 'disabled';
  enabled: boolean;
  disabling?: boolean;
  issues?: PitrIssue[];
  enabledAt?: string;
  lastBase?: string;
  lastShippedAt?: string;
  lastError?: string;
  listError?: string | null;
  localError?: string | null;
  markerError?: string | null;
  pending: number | null;
  oldestPendingAt?: string | null;
  // `to`: the newest moment the archive in storage is known to reach.
  range: { from: string | null; to: string | null; bases: number };
  // One per archive period. `legacy`: made before Hangar recorded which
  // database and project it belongs to; a restore uses it only when chosen.
  windows?: {
    generation: string;
    from: string | null;
    to: string | null;
    bases: number;
    legacy?: boolean;
    current?: boolean;
  }[];
};

const toLocalInput = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

function PitrSection({ p }: { p: Project }) {
  const { t } = useTranslation(['backups', 'common']);
  const navigate = useNavigate();
  const { state } = useAppState();
  const { data, error, reload } = usePoll(() => api<Pitr>(`/projects/${p.slug}/pitr`), 30_000, [p.slug]);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [when, setWhen] = useState(toLocalInput(new Date(Date.now() - 3600_000)));
  const [latest, setLatest] = useState(false);
  // '' = chosen by Hangar (never a legacy period, and for the newest state only the current one).
  const [period, setPeriod] = useState('');
  const [identity, setIdentity] = useState('');
  const [slug, setSlug] = useState(`${p.slug}-once`.slice(0, 32));
  if (!data) return error ? <ErrorBox error={error} /> : null;
  const issueText = (i: PitrIssue) =>
    t(`pitr.issue.${i}`, {
      error:
        (i === 'list'
          ? data.listError
          : i === 'local'
            ? data.localError
            : i === 'marker'
              ? data.markerError
              : data.lastError) ?? '',
      at: formatDate(i === 'backlog' ? data.oldestPendingAt : data.lastBase),
    });
  const windows = data.windows ?? [];
  const choosePeriod = windows.length > 1 || windows.some((w) => w.legacy);
  const windowText = (w: (typeof windows)[number]) =>
    `${t('pitr.window', { from: formatDate(w.from), to: formatDate(w.to) })}${w.legacy ? ` · ${t('pitr.legacy')}` : ''}`;
  const toggle = async (on: boolean) => {
    if (
      !(await ask(
        on
          ? {
              title: t('pitr.enableTitle'),
              body: t('pitr.enableBody'),
              confirm: t('pitr.enable'),
              danger: false,
            }
          : {
              title: t('pitr.disableTitle'),
              body: t('pitr.disableBody'),
              confirm: t('pitr.disable'),
            },
      ))
    )
      return;
    setBusy('toggle');
    setErr(null);
    try {
      await api(`/projects/${p.slug}/pitr`, { method: 'PUT', body: { enabled: on } });
      reload();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <SettingsSection title={t('pitr.title')} desc={t('pitr.desc')}>
      <Toggle
        checked={data.enabled}
        onChange={toggle}
        label={busy === 'toggle' ? t('pitr.wait') : data.enabled ? t('common:values.on') : t('common:values.off')}
      />
      <div className="space-y-3 text-sm">
        {data.enabled || data.disabling ? (
          <>
            {data.state === 'degraded' && <Notice tone="warn">{t('pitr.stateDegraded')}</Notice>}
            {data.disabling && <Notice>{t('pitr.stateDisabling', { count: data.pending ?? 0 })}</Notice>}
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div>
                <div className="eyebrow">{t('pitr.earliest')}</div>
                {data.listError ? t('pitr.unknown') : formatDate(data.range.from)}
              </div>
              <div>
                <div className="eyebrow">{t('pitr.latest')}</div>
                {data.listError ? t('pitr.unknown') : formatDate(data.range.to)}
              </div>
              <div>
                <div className="eyebrow">{t('pitr.lastUpload')}</div>
                {formatDate(data.lastShippedAt)}
              </div>
              <div>
                <div className="eyebrow">{t('pitr.basesPending')}</div>
                {t('pitr.bases', { count: data.range.bases })} ·{' '}
                {data.pending === null ? t('pitr.unknown') : t('pitr.pending', { count: data.pending })}
              </div>
            </div>
            {(data.issues ?? (data.lastError ? ['error'] : [])).map((i) => (
              <Notice key={i} tone="warn">
                {issueText(i)}
              </Notice>
            ))}
            {choosePeriod && (
              <Notice>
                {windows.length > 1 ? t('pitr.windows') : t('pitr.windowsLegacy')}
                <ul className="mt-1 list-disc pl-5">
                  {windows.map((w) => (
                    <li key={w.generation}>{windowText(w)}</li>
                  ))}
                </ul>
              </Notice>
            )}
            <Button onClick={() => setOpen(true)} disabled={!data.range.from}>
              {t('pitr.createCopy')}
            </Button>
          </>
        ) : (
          <p className="text-muted">{t('pitr.offNote')}</p>
        )}
        <ErrorBox error={err} />
      </div>
      <Modal open={open} onClose={() => setOpen(false)} title={t('pitr.modalTitle', { name: p.name })}>
        <form
          className="space-y-4"
          onSubmit={async (e: FormEvent) => {
            e.preventDefault();
            setBusy('restore');
            setErr(null);
            try {
              await api(`/projects/${p.slug}/pitr/restore`, {
                method: 'POST',
                body: {
                  ...(latest ? { latest: true } : { time: new Date(when).toISOString() }),
                  ...(period ? { generation: period } : {}),
                  identity,
                  name: `${p.name} (${latest ? t('pitr.latestName') : formatDate(new Date(when))})`,
                  slug,
                },
              });
              setIdentity('');
              navigate(`/projects/${slug}`);
            } catch (e2) {
              setErr(errorText(e2));
            } finally {
              setBusy(null);
            }
          }}
        >
          <Toggle
            checked={latest}
            onChange={setLatest}
            label={t('pitr.latestToggle')}
            hint={t('pitr.latestHint', { to: formatDate(data.range.to) })}
          />
          {choosePeriod && (
            <Field label={t('pitr.period')} hint={t('pitr.periodHint')}>
              <select value={period} onChange={(e) => setPeriod(e.target.value)}>
                <option value="">{t('pitr.periodAuto')}</option>
                {windows.map((w) => (
                  <option key={w.generation} value={w.generation}>
                    {windowText(w)}
                  </option>
                ))}
              </select>
            </Field>
          )}
          {!latest && (
            <Field
              label={t('pitr.time')}
              hint={t('pitr.timeHint', { from: formatDate(data.range.from), to: formatDate(data.range.to) })}
            >
              <input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} />
            </Field>
          )}
          <Field label={t('pitr.slug')} hint={state.domainSuffix ? `${slug}.${state.domainSuffix}` : undefined}>
            <input value={slug} onChange={(e) => setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))} />
          </Field>
          <Field label={t('restore.key')} hint={t('pitr.keyHint')}>
            <textarea
              rows={2}
              className="font-mono text-xs"
              value={identity}
              onChange={(e) => setIdentity(e.target.value)}
              placeholder="AGE-SECRET-KEY-1…"
            />
          </Field>
          <Notice>{t('pitr.copyNotice')}</Notice>
          <ErrorBox error={err} />
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={() => setOpen(false)}>
              {t('common:actions.cancel')}
            </Button>
            <Button variant="primary" type="submit" loading={busy === 'restore'} disabled={!identity || !slug}>
              {t('pitr.submit')}
            </Button>
          </div>
        </form>
      </Modal>
    </SettingsSection>
  );
}
