// Details of the chosen resource.

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { api, errorText, fmtMem } from '../../lib/api.ts';
import { formatDate, formatNumber, formatRelativeTime, toDate } from '../../i18n/format.ts';
import { Button, Dot, ErrorBox, usePoll, readyAppPath } from '../../components/ui/index.ts';
import { type GNode, isReady, type Graph, isJob } from './model.ts';
import { NodeIcon, StatusLine, VolumeIcon } from './Card.tsx';

// pathOf: the API path (and the page of most kinds); pageOf: the panel page.
const pathOf = (n: GNode) =>
  n.type === 'app'
    ? `/apps/${n.slug}`
    : n.type === 'service'
      ? `/services/${n.slug}`
      : n.type === 'project'
        ? `/projects/${n.slug}`
        : `/apps/${n.app}/jobs`;

const pageOf = (n: GNode) => (isReady(n) ? readyAppPath(n.slug) : pathOf(n));

// "just now", "5 minutes ago", "3 hours ago"; older: the day and time.
function useWhen() {
  const { t } = useTranslation('common');
  return (s: string | null | undefined) => {
    const d = toDate(s);
    if (!d) return '—';
    const sec = Math.round((Date.now() - d.getTime()) / 1000);
    if (sec < 60) return t('values.justNow');
    if (sec < 86400) return formatRelativeTime(d, { style: 'short' });
    return formatDate(d, 'dayTime');
  };
}

// ---------------- side panel ----------------

type AppDetail = {
  app: { redirectDomains?: string[] };
  deployments: {
    id: number;
    status: string;
    trigger: string;
    commit_sha: string;
    commit_message: string;
    created_at: string;
    finished_at: string | null;
    error: string;
  }[];
};

type ContainerState = { service: string; state: string; health?: string; status: string; memBytes: number | null };

type ServiceDetail = { containers: ContainerState[] };

type ProjectDetail = { services: ContainerState[] };

type JobsDetail = {
  jobs: { id: number; next: string[] }[];
  workers: { name: string; state: string; status: string }[];
};

// A deploy's state: groups:deploy.<state>; an unknown one is shown as it is.
const DEPLOY_STATES = [
  'live',
  'failed',
  'building',
  'queued',
  'waiting',
  'superseded',
  'cancelled',
  'skipped',
] as const;

type DeployState = (typeof DEPLOY_STATES)[number];

const isDeployState = (s: string): s is DeployState => (DEPLOY_STATES as readonly string[]).includes(s);

export function Inspector({
  n,
  graph,
  reload,
  onSelect,
  onClose,
}: {
  n: GNode;
  graph: Graph;
  reload: () => void;
  onSelect: (id: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation(['groups', 'common']);
  const when = useWhen();
  const deployLabel = (s: string) => (isDeployState(s) ? t(`deploy.${s}`) : s);
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => close.current?.focus(), []);
  const path =
    n.type === 'app'
      ? `/apps/${n.slug}`
      : n.type === 'service'
        ? `/services/${n.slug}`
        : n.type === 'project'
          ? `/projects/${n.slug}`
          : `/apps/${n.app}/jobs`;
  const { data, reload: again } = usePoll(
    () => api<AppDetail & ServiceDetail & ProjectDetail & JobsDetail>(path),
    15_000,
    [path],
  );
  const byId = new Map(graph.nodes.map((x) => [x.id, x]));
  const out = graph.edges.filter((e) => e.from === n.id);
  const inc = graph.edges.filter((e) => e.to === n.id);
  const routesIn = inc
    .filter((e) => e.kind === 'route')
    .flatMap((e) => e.label.split(', ').map((p) => `${byId.get(e.from)?.domain ?? byId.get(e.from)?.name}${p}`));
  const domains = [...(n.domain ? [n.domain] : []), ...((n.type === 'app' && data?.app?.redirectDomains) || [])];
  const refresh = () => {
    reload();
    again();
  };
  const containers: { name: string; state?: string; memBytes: number | null }[] =
    n.type === 'service' && data?.containers
      ? data.containers.map((c) => ({ name: c.service, state: c.state, memBytes: c.memBytes }))
      : n.type === 'project' && data?.services
        ? data.services.map((c) => ({ name: c.service, state: c.state, memBytes: c.memBytes }))
        : n.containers.map((c) => ({ name: c.name, state: 'running', memBytes: c.memBytes }));
  const deploy = n.type === 'app' ? data?.deployments?.[0] : undefined;
  const worker = n.type === 'worker' ? data?.workers?.find((w) => w.name === n.name) : undefined;
  const next = n.type === 'cron' ? (data?.jobs?.find((j) => j.id === n.jobId)?.next ?? []) : [];

  return (
    <aside
      role="dialog"
      aria-label={t('inspector.label', { name: n.name })}
      className="glass-strong rise absolute top-3 right-3 bottom-3 z-20 flex w-[min(380px,calc(100%-24px))] flex-col overflow-hidden rounded-panel"
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="flex items-start gap-3 border-b border-[var(--line)] p-4">
        <span
          className="grid h-10 w-10 shrink-0 place-items-center rounded-tile border border-[var(--line)]"
          style={{ background: 'var(--panel-2)' }}
        >
          <NodeIcon n={n} size={20} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="eyebrow">
            {n.type === 'service'
              ? isReady(n)
                ? t('inspector.readyEyebrow', { name: n.templateName })
                : n.templateName
              : t(`type.${n.type}`)}
          </div>
          <div className="truncate text-[19px] leading-tight font-semibold tracking-tight">{n.name}</div>
          {n.serverName && (
            <div className="truncate text-[12px] text-[var(--muted)]">
              {t('inspector.server', { name: n.serverName })}
            </div>
          )}
        </div>
        <button
          ref={close}
          onClick={onClose}
          className="grid h-8 w-8 shrink-0 place-items-center rounded-control-sm text-[var(--muted)] hover:bg-[var(--panel-2)] hover:text-[var(--text)]"
          aria-label={t('inspector.close')}
        >
          ✕
        </button>
      </div>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4 text-[13px]">
        <div className="flex items-center justify-between gap-3">
          <span className="text-[14px]">
            <StatusLine status={n.status} size={8} />
          </span>
          {isJob(n) && worker && <span className="truncate text-[12px] text-[var(--muted)]">{worker.status}</span>}
        </div>

        {!isJob(n) && (
          <div className="grid grid-cols-2 gap-2">
            <Stat
              label={t('common:fields.memory')}
              value={n.type === 'app' && n.static ? t('card.static') : fmtMem(n.memBytes)}
              hint={n.memoryLimit ? t('inspector.memoryLimit', { limit: n.memoryLimit }) : undefined}
            />
            <Stat
              label="CPU"
              value={formatNumber(n.cpu != null ? n.cpu / 100 : null, {
                style: 'percent',
                minimumFractionDigits: 1,
                maximumFractionDigits: 1,
              })}
            />
          </div>
        )}

        {isJob(n) && (
          <Section title={t(n.type === 'cron' ? 'inspector.schedule' : 'inspector.command')}>
            {n.type === 'cron' && (
              <div className="font-mono text-[12.5px]">
                {n.schedule} <span className="text-[var(--muted)]">({n.tz})</span>
              </div>
            )}
            <div
              className="rounded-row border border-[var(--line)] px-2.5 py-1.5 font-mono text-[12px] break-all"
              style={{ background: 'var(--panel-2)' }}
            >
              {n.command}
            </div>
            {n.type === 'cron' && (
              <div className="text-[12px] text-[var(--muted)]">
                {[
                  t('inspector.lastRun', { when: when(n.lastRun) }),
                  ...(n.lastStatus ? [n.lastStatus] : []),
                  ...(next[0] ? [t('inspector.nextRun', { when: formatDate(next[0], 'dayTime') })] : []),
                ].join(' · ')}
              </div>
            )}
          </Section>
        )}

        {(domains.length > 0 || routesIn.length > 0 || n.type === 'app') && !isJob(n) && (
          <Section title={t('inspector.domains')}>
            {domains.length === 0 && routesIn.length === 0 && (
              <div className="text-[var(--muted)]">{t('inspector.noDomain')}</div>
            )}
            {domains.map((d) => (
              <a
                key={d}
                href={`https://${d}`}
                target="_blank"
                rel="noreferrer"
                className="flex items-center gap-1.5 truncate hover:text-[var(--accent-text)]"
              >
                <span className="truncate">{d}</span>
                <span className="text-[var(--cyan)]">↗</span>
              </a>
            ))}
            {routesIn.map((r) => (
              <div
                key={r}
                className="truncate font-mono text-[12px] text-[var(--muted)]"
                title={t('inspector.routeTitle')}
              >
                {r}
              </div>
            ))}
          </Section>
        )}

        {n.type === 'app' && (
          <Section title={t('inspector.lastDeploy')}>
            {deploy ? (
              <div className="space-y-0.5">
                <div className="flex items-center gap-2">
                  <span className="font-medium">#{deploy.id}</span>
                  <span className="text-[var(--muted)]">{deployLabel(deploy.status)}</span>
                  <span className="ml-auto text-[12px] text-[var(--muted)]">
                    {when(deploy.finished_at ?? deploy.created_at)}
                  </span>
                </div>
                {deploy.commit_message && (
                  <div className="truncate text-[12px] text-[var(--muted)]">
                    {deploy.commit_sha.slice(0, 7)} · {deploy.commit_message.split('\n')[0]}
                  </div>
                )}
                {deploy.status === 'failed' && deploy.error && (
                  <div className="line-clamp-2 text-[12px] text-[var(--bad)]">{deploy.error}</div>
                )}
              </div>
            ) : n.lastDeploy ? (
              <div className="text-[var(--muted)]">
                #{n.lastDeploy.id} · {deployLabel(n.lastDeploy.status)} ·{' '}
                {when(n.lastDeploy.finishedAt ?? n.lastDeploy.createdAt)}
              </div>
            ) : (
              <div className="text-[var(--muted)]">{t('inspector.noDeploys')}</div>
            )}
          </Section>
        )}

        {!isJob(n) && !(n.type === 'app' && n.static) && (
          <Section title={t('inspector.containers')}>
            {containers.length === 0 ? (
              <div className="text-[var(--muted)]">{t('inspector.noContainers')}</div>
            ) : (
              containers.map((c) => (
                <div key={c.name} className="flex items-center gap-2">
                  <Dot
                    color={
                      c.state === 'running' ? 'var(--ok)' : c.state === 'restarting' ? 'var(--warn)' : 'var(--muted)'
                    }
                    size={6}
                  />
                  <span className="truncate">{c.name}</span>
                  <span className="ml-auto shrink-0 text-[12px] text-[var(--muted)] tabular-nums">
                    {c.memBytes != null ? fmtMem(c.memBytes) : c.state}
                  </span>
                </div>
              ))
            )}
          </Section>
        )}

        {(n.volumes?.length ?? 0) > 0 && (
          <Section title={t('inspector.data')}>
            {n.volumes!.map((v) => (
              <div key={v.name} className="flex items-center gap-2 text-[var(--muted)]">
                <VolumeIcon />
                <span className="truncate text-[var(--text)]">{v.name}</span>
                <span className="ml-auto truncate font-mono text-[11.5px]">{v.path}</span>
              </div>
            ))}
          </Section>
        )}

        {(out.length > 0 || inc.length > 0) && (
          <Section title={t('inspector.links')}>
            {[
              ...out.map((e) => ({ e, other: e.to, dir: '→' })),
              ...inc.map((e) => ({ e, other: e.from, dir: '←' })),
            ].map(({ e, other, dir }) => {
              const o = byId.get(other);
              if (!o) return null;
              const what =
                e.kind === 'route'
                  ? t('link.route', { path: e.label })
                  : e.kind === 'job'
                    ? dir === '→'
                      ? t('link.jobApp')
                      : o.type === 'cron'
                        ? t('link.cron')
                        : t('link.worker')
                    : e.kind === 'supabase'
                      ? t('link.supabase')
                      : dir === '→'
                        ? t('link.uses')
                        : t('link.usedBy');
              return (
                <button
                  key={`${e.id}:${dir}`}
                  onClick={() => onSelect(other)}
                  className="flex w-full items-center gap-2 rounded-row px-1 py-0.5 text-left hover:bg-[var(--panel-2)]"
                >
                  <span className="w-3 text-[var(--muted)]">{dir}</span>
                  <NodeIcon n={o} size={13} />
                  <span className="truncate">{o.name}</span>
                  <span
                    className={`ml-auto shrink-0 text-[11.5px] text-[var(--muted)] ${e.kind === 'route' ? 'font-mono' : ''}`}
                  >
                    {what}
                  </span>
                </button>
              );
            })}
          </Section>
        )}
      </div>
      <Actions n={n} path={pathOf(n)} page={pageOf(n)} onDone={refresh} onRemoved={() => (onClose(), reload())} />
    </aside>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-inner border border-[var(--line)] px-3 py-2">
      <div className="eyebrow">{label}</div>
      <div className="num text-[22px] leading-tight">{value}</div>
      {hint && <div className="text-[11px] text-[var(--muted)]">{hint}</div>}
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <div className="eyebrow">{title}</div>
      {children}
    </div>
  );
}

// Open the resource; restart / redeploy / run now / remove from the group, each with a second click to confirm.
function Actions({
  n,
  path,
  page,
  onDone,
  onRemoved,
}: {
  n: GNode;
  path: string;
  page: string;
  onDone: () => void;
  onRemoved: () => void;
}) {
  const { t } = useTranslation(['groups', 'common']);
  const [armed, setArmed] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // What the last action did: a key of groups:actions.done (shown in the language of the moment).
  type Done = 'restarted' | 'restarting' | 'deployQueued' | 'ran' | 'ungrouped';
  const [ok, setOk] = useState<Done | null>(null);
  const acts: { id: string; label: string; done: Done; run: () => Promise<unknown> }[] = [];
  if (n.type === 'app') {
    if (!n.static && n.status !== 'new')
      acts.push({
        id: 'restart',
        label: t('common:actions.restart'),
        done: 'restarted',
        run: () => api(`/apps/${n.slug}/actions/restart`, { method: 'POST' }),
      });
    acts.push({
      id: 'deploy',
      label: t('actions.redeploy'),
      done: 'deployQueued',
      run: () => api(`/apps/${n.slug}/deploy`, { method: 'POST' }),
    });
  }
  if (n.type === 'service')
    acts.push({
      id: 'restart',
      label: t('common:actions.restart'),
      done: 'restarting',
      run: () => api(`/services/${n.slug}/actions/restart`, { method: 'POST' }),
    });
  if (n.type === 'project')
    acts.push({
      id: 'restart',
      label: t('common:actions.restart'),
      done: 'restarting',
      run: () => api(`/projects/${n.slug}/actions/restart`, { method: 'POST' }),
    });
  if (n.type === 'cron' && n.jobId)
    acts.push({
      id: 'run',
      label: t('actions.runNow'),
      done: 'ran',
      run: () => api(`/apps/${n.app}/jobs/${n.jobId}/run`, { method: 'POST' }),
    });
  // The resource stays as it is; only its group label goes.
  if (n.type === 'app' || n.type === 'service' || n.type === 'project')
    acts.push({
      id: 'ungroup',
      label: t('actions.ungroup'),
      done: 'ungrouped',
      run: () => api(`${path}/group`, { method: 'PUT', body: { group: null } }),
    });
  const go = async (a: (typeof acts)[number]) => {
    if (armed !== a.id) return setArmed(a.id);
    setArmed(null);
    setBusy(a.id);
    setErr(null);
    setOk(null);
    try {
      await a.run();
      if (a.id === 'ungroup') return onRemoved();
      setOk(a.done);
      onDone();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="space-y-2 border-t border-[var(--line)] p-4">
      <ErrorBox error={err} />
      {ok && <div className="text-[12.5px] text-[var(--ok)]">{t(`actions.done.${ok}`)}</div>}
      <div className="flex flex-wrap gap-2">
        <Link
          to={page}
          className="inline-flex items-center gap-1.5 rounded-control bg-[var(--accent)] px-4 py-1.5 text-sm font-semibold text-[var(--accent-ink)] hover:brightness-110"
        >
          {t(isJob(n) ? 'actions.openJobs' : 'actions.openPage')} <span aria-hidden>↗</span>
        </Link>
        {acts.map((a) => (
          <Button
            key={a.id}
            loading={busy === a.id}
            disabled={!!busy}
            onClick={() => go(a)}
            onBlur={() => setArmed((x) => (x === a.id ? null : x))}
            className={armed === a.id ? '!border-[var(--warn)] !text-[var(--warn)]' : ''}
          >
            {armed === a.id ? t('areYouSure') : a.label}
          </Button>
        ))}
      </div>
    </div>
  );
}
