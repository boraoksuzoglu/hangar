// Failover of an app, project or service: its card, turning it on and switching.

import { useState, type FormEvent } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { api, ApiError, errorText } from '../lib/api.ts';
import { useAppState } from '../lib/app-state.ts';
import { formatDate, formatList } from '../i18n/format.ts';
import {
  ask,
  Button,
  ErrorBox,
  Field,
  Modal,
  Notice,
  OptionCards,
  SettingsSection,
  StatusPill,
  usePoll,
} from './ui/index.ts';
import { Segmented } from './Segmented.tsx';
import { BucketFields, BucketKeysModal, bucketReady, NO_BUCKET } from './FailoverBucket.tsx';

type State = 'ready' | 'preparing' | 'switching';
type Problem =
  | 'owner-unreachable'
  | 'standby-unreachable'
  | 'copy-failed'
  | 'data-behind'
  | 'files-behind'
  | 'certificates-missing'
  | 'dns-by-hand';
type WayBack = 'button' | 'night';
type Group = {
  panel: boolean;
  apps: { slug: string; name: string }[];
  services: { slug: string; name: string }[];
  projects: { slug: string; name: string }[];
  data: 'complete' | 'copying' | 'behind' | 'unknown' | null;
  dataError: string | null;
  behind: string[];
  files: 'complete' | 'copying' | null;
  server: string;
  standby: string;
  home: string;
  atHome: boolean;
  wayBack: WayBack;
  state: State;
  problems: Problem[];
  copyError: string | null;
  moves: { at: string; to: string; planned: boolean }[];
};
type PairServer = {
  name: string;
  host: string;
  arch: string | null;
  online: boolean;
  working: boolean;
  linked: boolean;
  bucketChanged: boolean;
  problems: Record<string, string>;
};
type Pair = { id: number; port: number; bucket: string | null; servers: PairServer[]; groups: Group[] };
type AppView = {
  paired: boolean;
  standby: string | null;
  obstacle: { code: string; params?: Record<string, unknown> } | null;
  together: string[];
  filesOnDisk: string[];
  folders: string[];
  group: Group | null;
};

// The API's name for the main server while it has none of its own.
const useServerName = () => {
  const { t } = useTranslation('common');
  return (name: string) => (name === 'Main server' ? t('serverPicker.main') : name);
};
const text = (o: { code: string; params?: Record<string, unknown> }) =>
  errorText(new ApiError(409, o.code, o.code, o.params));

function StateBadge({ g }: { g: Group }) {
  const { t } = useTranslation('failover');
  // Records changed by hand still leave a copy that is ready.
  const bad = g.problems.some((p) => p !== 'dns-by-hand');
  const color = bad ? 'var(--bad)' : g.state === 'ready' ? 'var(--ok)' : 'var(--warn)';
  return (
    <StatusPill color={color} pulse={!bad && g.state !== 'ready'}>
      {t(bad ? 'state.problem' : `state.${g.state}`)}
    </StatusPill>
  );
}

/** Settings → Servers: two servers that stand in for each other. */
export function FailoverSection({ servers }: { servers: { name: string; label: string }[] }) {
  const { t } = useTranslation(['failover', 'common']);
  const { data, reload } = usePoll(() => api<{ defaultPort: number; pairs: Pair[] }>('/failover'), 10_000);
  const nameOf = useServerName();
  const [adding, setAdding] = useState(false);
  const [keysOf, setKeysOf] = useState<Pair | null>(null);
  const [err, setErr] = useState<string | null>(null);
  if (!data || (servers.length < 2 && !data.pairs.length)) return null;
  const paired = new Set(data.pairs.flatMap((p) => p.servers.map((s) => s.name)));
  const free = servers.filter((s) => !paired.has(s.label)).map((s) => ({ ...s, label: nameOf(s.label) }));
  const remove = async (p: Pair) => {
    const ok = await ask({
      title: t('pair.removeTitle', { a: nameOf(p.servers[0].name), b: nameOf(p.servers[1].name) }),
      body: t('pair.removeBody'),
      confirm: t('pair.remove'),
    });
    if (!ok) return;
    setErr(null);
    try {
      await api(`/failover/pairs/${p.id}`, { method: 'DELETE' });
    } catch (e) {
      setErr(errorText(e));
    }
    reload();
  };
  return (
    <SettingsSection
      wide
      plain
      title={t('pair.title')}
      desc={t('pair.desc')}
      aside={free.length > 1 && <Button onClick={() => setAdding(true)}>{t('pair.add')}</Button>}
    >
      <div className="space-y-4">
        <ErrorBox error={err} />
        {data.pairs.map((p) => (
          <div key={p.id} className="glass space-y-4 rounded-card p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="text-[15px] font-semibold tracking-tight">
                {p.servers.map((s) => nameOf(s.name)).join(' ↔ ')}
              </div>
              <Button variant="ghost" onClick={() => remove(p)} disabled={p.groups.length > 0}>
                {t('pair.remove')}
              </Button>
            </div>
            <ul className="space-y-2 text-sm">
              {p.servers.map((s) => (
                <li key={s.name} className="flex flex-wrap items-center justify-between gap-2">
                  <span className="min-w-0 truncate">
                    {nameOf(s.name)}{' '}
                    <span className="text-muted">
                      {s.host}:{p.port}
                    </span>
                  </span>
                  <StatusPill color={s.working && s.linked ? 'var(--ok)' : s.working ? 'var(--warn)' : 'var(--bad)'}>
                    {t(s.working && s.linked ? 'guard.ok' : s.working ? 'guard.alone' : 'guard.down')}
                  </StatusPill>
                </li>
              ))}
            </ul>
            {p.bucket && (
              <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span className="min-w-0 break-words text-muted">{t('bucket.own', { bucket: p.bucket })}</span>
                <Button variant="ghost" onClick={() => setKeysOf(p)}>
                  {t('bucket.keys')}
                </Button>
              </div>
            )}
            {p.servers.some((s) => s.bucketChanged) && <Notice tone="warn">{t('pair.bucketChanged')}</Notice>}
            {p.groups.length ? (
              <ul className="space-y-2 border-t border-line pt-3 text-sm">
                {p.groups.map((g) => (
                  <li
                    key={g.panel ? '' : [...g.projects, ...g.apps, ...g.services][0]?.slug}
                    className="flex flex-wrap items-center justify-between gap-2"
                  >
                    <span className="min-w-0 truncate">
                      {g.panel
                        ? t('panel.name')
                        : formatList([...g.projects, ...g.apps, ...g.services].map((x) => x.name))}{' '}
                      <span className="text-muted">{t('pair.runsOn', { server: nameOf(g.server) })}</span>
                    </span>
                    <StateBadge g={g} />
                  </li>
                ))}
              </ul>
            ) : (
              <p className="border-t border-line pt-3 text-sm text-muted">{t('pair.noApps')}</p>
            )}
          </div>
        ))}
        {keysOf?.bucket && (
          <BucketKeysModal pair={keysOf.id} bucket={keysOf.bucket} onClose={() => (setKeysOf(null), reload())} />
        )}
        {adding && (
          <PairModal
            servers={free}
            port={data.defaultPort}
            onClose={() => setAdding(false)}
            onDone={() => (setAdding(false), reload())}
          />
        )}
      </div>
    </SettingsSection>
  );
}

function PairModal({
  servers,
  port: defaultPort,
  onClose,
  onDone,
}: {
  servers: { name: string; label: string }[];
  port: number;
  onClose: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation(['failover', 'common']);
  const [a, setA] = useState(servers[0].name);
  const [b, setB] = useState(servers[1].name);
  const [hostA, setHostA] = useState('');
  const [hostB, setHostB] = useState('');
  const [port, setPort] = useState(String(defaultPort));
  const [where, setWhere] = useState<'backups' | 'own'>('backups');
  const [bucket, setBucket] = useState(NO_BUCKET);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api('/failover/pairs', {
        method: 'POST',
        body: { a, b, hostA, hostB, port: Number(port), ...(where === 'own' ? { bucket } : {}) },
      });
      onDone();
    } catch (e2) {
      setErr(errorText(e2));
      setBusy(false);
    }
  };
  const side = (value: string, set: (v: string) => void, host: string, setHost: (v: string) => void, label: string) => (
    <div className="grid gap-3 sm:grid-cols-2">
      <Field label={label}>
        <select value={value} onChange={(e) => set(e.target.value)}>
          {servers.map((s) => (
            <option key={s.name} value={s.name}>
              {s.label}
            </option>
          ))}
        </select>
      </Field>
      <Field label={t('add.host')}>
        <input value={host} onChange={(e) => setHost(e.target.value)} placeholder={t('add.hostAuto')} />
      </Field>
    </div>
  );
  return (
    <Modal open onClose={onClose} title={t('add.title')}>
      <form onSubmit={submit} className="space-y-4">
        {side(a, setA, hostA, setHostA, t('add.first'))}
        {side(b, setB, hostB, setHostB, t('add.second'))}
        <Field label={t('add.port')} hint={t('add.portHint')}>
          <input inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))} />
        </Field>
        <Field label={t('bucket.where')} hint={t('bucket.whereHint')} group>
          <Segmented
            label={t('bucket.where')}
            options={[
              { id: 'backups', label: t('bucket.backups') },
              { id: 'own', label: t('bucket.separate') },
            ]}
            value={where}
            onChange={setWhere}
          />
        </Field>
        {where === 'own' && <BucketFields value={bucket} onChange={setBucket} />}
        <Notice>{t('add.needs')}</Notice>
        <ErrorBox error={err} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            {t('common:actions.cancel')}
          </Button>
          <Button
            type="submit"
            variant="primary"
            loading={busy}
            disabled={a === b || !port || (where === 'own' && !bucketReady(bucket))}
          >
            {t('add.submit')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

const WORDS = {
  panel: {
    title: 'panel.title',
    desc: 'panel.desc',
    what: 'panel.what',
    alone: 'panel.alone',
    away: 'panel.away',
    offTitle: 'panel.offTitle',
    switchTitle: 'panel.switchTitle',
    switchBody: 'panel.switchBody',
  },
  service: {
    title: 'app.title',
    desc: 'service.desc',
    what: 'service.what',
    alone: 'service.alone',
    away: 'service.away',
    offTitle: 'service.offTitle',
    switchTitle: 'service.switchTitle',
    switchBody: 'app.switchBody',
  },
  app: {
    title: 'app.title',
    desc: 'app.desc',
    what: 'app.what',
    alone: null,
    away: 'app.away',
    offTitle: 'app.offTitle',
    switchTitle: 'app.switchTitle',
    switchBody: 'app.switchBody',
  },
  project: {
    title: 'app.title',
    desc: 'project.desc',
    what: 'project.what',
    alone: 'project.alone',
    away: 'project.away',
    offTitle: 'project.offTitle',
    switchTitle: 'project.switchTitle',
    switchBody: 'app.switchBody',
  },
} as const;

/** App, service or project → Manage, and the panel itself in Settings → Servers: its ready copy on the standby server. Nothing without a pair. */
export function FailoverCard({
  id,
  kind = 'app',
  slug,
  onChange,
}: {
  id?: string;
  kind?: 'app' | 'service' | 'project' | 'panel';
  slug: string;
  onChange?: () => void;
}) {
  const { t } = useTranslation(['failover', 'common']);
  const { state } = useAppState();
  const admin = state.user?.role === 'admin';
  const url = kind === 'panel' ? '/failover/panel' : `/${kind}s/${slug}/failover`;
  const { data, reload } = usePoll(() => api<AppView>(url), 5_000, [url]);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const nameOf = useServerName();
  const words = WORDS[kind];
  if (!data?.paired || (!admin && !data.group)) return null;
  const g = data.group && {
    ...data.group,
    server: nameOf(data.group.server),
    standby: nameOf(data.group.standby),
    home: nameOf(data.group.home),
  };
  const along = g
    ? [
        ...g.projects.filter((x) => kind !== 'project' || x.slug !== slug),
        ...g.services.filter((x) => kind !== 'service' || x.slug !== slug),
        ...g.apps.filter((x) => kind !== 'app' || x.slug !== slug),
      ].map((x) => x.name)
    : [];
  const act = async (what: string, method: 'PUT' | 'POST' | 'DELETE', path = '', body?: object) => {
    setBusy(what);
    setErr(null);
    try {
      await api(`${url}${path}`, { method, body });
    } catch (e) {
      // The panel that would answer has just been stopped: it moves.
      if (kind !== 'panel' || what !== 'switch' || e instanceof ApiError) setErr(errorText(e));
    } finally {
      setBusy(null);
      reload();
      onChange?.();
    }
  };
  const change = async () => {
    const ok = await ask({
      title: t(words.switchTitle, { server: g!.standby }),
      body: t(words.switchBody),
      confirm: t('app.switchConfirm'),
    });
    if (ok) await act('switch', 'POST', '/switch', {});
  };
  const off = async () => {
    const ok = await ask({
      title: t(words.offTitle),
      body: t('app.offBody', { server: g!.server, standby: g!.standby }),
      confirm: t('app.off'),
    });
    if (ok) await act('off', 'DELETE');
  };
  return (
    <SettingsSection
      id={id}
      title={t(words.title)}
      desc={
        g ? (
          <Trans
            t={t}
            i18nKey="app.runsOn"
            values={{ server: g.server, standby: g.standby }}
            components={{ b: <b /> }}
          />
        ) : (
          t(words.desc, { standby: nameOf(data.standby ?? '') })
        )
      }
      aside={g && <StateBadge g={g} />}
    >
      {!g ? (
        <>
          {data.obstacle ? (
            <Notice>{text(data.obstacle)}</Notice>
          ) : (
            <>
              <p className="text-sm">{t(words.what)}</p>
              {data.together.length > 0 ? (
                <Notice>
                  {t('app.together', { names: formatList(data.together), standby: nameOf(data.standby ?? '') })}
                </Notice>
              ) : (
                words.alone && <Notice>{t(words.alone, { standby: nameOf(data.standby ?? '') })}</Notice>
              )}
            </>
          )}
          {data.filesOnDisk.length > 0 && (
            <Notice tone="warn">
              {t('files.disk', { names: formatList(data.filesOnDisk), standby: nameOf(data.standby ?? '') })}
            </Notice>
          )}
          {data.folders.length > 0 && (
            <Notice tone="warn">
              {t('files.folders', { names: formatList(data.folders), standby: nameOf(data.standby ?? '') })}
            </Notice>
          )}
          <ErrorBox error={err} />
          <Button
            variant="primary"
            loading={busy === 'on'}
            disabled={!!data.obstacle}
            onClick={() => act('on', 'PUT', '', {})}
          >
            {t('app.on')}
          </Button>
        </>
      ) : (
        <>
          {!g.atHome && <Notice tone="warn">{t(words.away, { home: g.home, server: g.server })}</Notice>}
          {(along.length > 0 || g.data) && (
            <p className="text-sm">
              {along.length > 0 && t('app.along', { names: formatList(along) })}
              {(g.data === 'complete' || g.data === 'copying') && (
                <> {t(`data.${g.data}`, { server: g.server, standby: g.standby })}</>
              )}
            </p>
          )}
          {g.behind.length > 0 && <p className="text-sm">{t('data.behind', { names: formatList(g.behind) })}</p>}
          {g.files === 'copying' && <p className="text-sm">{t('files.copying', { standby: g.standby })}</p>}
          {g.dataError && <p className="text-xs break-words text-muted">{g.dataError}</p>}
          {g.problems.map((p) => (
            <Notice key={p} tone={p === 'dns-by-hand' ? 'info' : 'warn'}>
              {t(`problem.${p}`, { server: g.server, standby: g.standby })}
              {p === 'copy-failed' && g.copyError && (
                <span className="mt-1 block text-xs break-words">{g.copyError}</span>
              )}
            </Notice>
          ))}
          {admin && (
            <Field label={t('app.wayBack')} group>
              <OptionCards<WayBack>
                label={t('app.wayBack')}
                columns={2}
                value={g.wayBack}
                disabled={!!busy}
                onChange={(wayBack) => act('way', 'PUT', '', { wayBack })}
                options={[
                  { id: 'button', label: t('wayBack.button'), hint: t('wayBack.buttonHint') },
                  { id: 'night', label: t('wayBack.night'), hint: t('wayBack.nightHint') },
                ]}
              />
            </Field>
          )}
          {g.moves.length > 0 && (
            <ul className="space-y-1 text-xs text-muted">
              {g.moves.slice(0, 5).map((m) => (
                <li key={m.at}>
                  {formatDate(m.at)} · {t(m.planned ? 'app.movePlanned' : 'app.moveTakeover', { server: nameOf(m.to) })}
                </li>
              ))}
            </ul>
          )}
          <ErrorBox error={err} />
          {admin && (
            <div className="flex flex-wrap gap-2">
              <Button
                variant="primary"
                loading={busy === 'switch' || g.state === 'switching'}
                disabled={!!busy || g.state !== 'ready'}
                onClick={change}
              >
                {t(g.atHome ? 'app.switch' : 'app.back', { server: g.standby })}
              </Button>
              {/* The panel only at home: ./hangar there looks after its container. */}
              {(kind !== 'panel' || g.atHome) && (
                <Button variant="ghost" loading={busy === 'off'} disabled={!!busy} onClick={off}>
                  {t('app.off')}
                </Button>
              )}
            </div>
          )}
        </>
      )}
    </SettingsSection>
  );
}
