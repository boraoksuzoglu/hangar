import { useEffect, useRef, useState, type FormEvent, type HTMLAttributes, type ReactNode } from 'react';
import { FailoverCard } from '../Failover.tsx';
import { MoveCard } from '../MoveCard.tsx';
import { Link, Navigate, Route, Routes, useNavigate, useParams } from 'react-router';
import { useTranslation } from 'react-i18next';
import { api, ApiError, errorText } from '../api.ts';
import { formatDate, formatDuration, formatList, formatNumber } from '../i18n/format.ts';
import { GroupPicker } from '../Groups.tsx';
import {
  ask,
  Button,
  buttonClass,
  EmptyState,
  ErrorBox,
  Field,
  LoadGate,
  LogBox,
  Modal,
  Notice,
  SaveBar,
  SettingsSection,
  SettingsStack,
  SideNavLayout,
  Spinner,
  Toggle,
  usePoll,
  useSideNavSections,
  type SideNavGroup,
  RunActions,
} from '../ui.tsx';
import { JobsTab } from './Jobs.tsx';
import { SourceTab } from './AppSource.tsx';
import { StatsTab } from './Stats.tsx';
import { AppStatus, BuildTypeOptions, repoLabel, type AppItem } from './Apps.tsx';
import { SecretFilesSection } from './AppExtras.tsx';
import { FoldersTab } from './AppFolders.tsx';
import { LinkedEnv, LinksSection, type EnvSource } from './AppLinks.tsx';
import { cpuHint, useMyQuota } from '../Quota.tsx';
import { AddressesSection } from './Addresses.tsx';
import { ENV_RULES, KeyValueEditor, kvReset, kvRows, kvState, type KvRow } from '../KeyValueEditor.tsx';

// A push that waits for (or was skipped by) its commit's GitHub checks.
type CheckItem = {
  name: string;
  kind: 'check' | 'status';
  state: 'pending' | 'success' | 'failure';
  detail: string;
  url: string | null;
};
type ChecksState = {
  sha: string;
  required: string[];
  items: CheckItem[];
  busySuites: string[];
  checkedAt: number | null;
  note: string;
  error: string;
};
type Deployment = {
  id: number;
  status: 'waiting' | 'queued' | 'building' | 'live' | 'failed' | 'superseded' | 'cancelled' | 'skipped';
  checks?: ChecksState | null;
  trigger: string;
  rollback_of: number | null;
  commit_sha: string;
  commit_message: string;
  image: string | null;
  kind: string;
  error: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
};
type DomainState = { state: string; message: string } | null;
// Deploy only after GitHub checks pass (per app).
type GatedApp = AppItem & { deployAfterChecks?: boolean; requiredChecks?: string[] };
type GithubChecksAccess = {
  connected: boolean;
  checks?: { app: boolean; events: boolean; installations: string[]; settingsUrl: string } | null;
};
type Detail = {
  app: AppItem;
  deployments: Deployment[];
  domainStatus: DomainState;
  redirectStatus?: Record<string, DomainState>;
  catchAllStatus?: DomainState;
};

const fmtDate = (s: string | null) => formatDate(s);
const duration = (d: Deployment) =>
  d.started_at && d.finished_at ? formatDuration(Date.parse(d.finished_at + 'Z') - Date.parse(d.started_at + 'Z')) : '';
const DEPLOY_STATUSES = [
  'waiting',
  'skipped',
  'queued',
  'building',
  'live',
  'failed',
  'superseded',
  'cancelled',
] as const satisfies readonly Deployment['status'][];
const isDeployStatus = (s: string): s is (typeof DEPLOY_STATUSES)[number] =>
  (DEPLOY_STATUSES as readonly string[]).includes(s);
const TRIGGERS = ['create', 'manual', 'push', 'rollback', 'env'] as const;
const isTrigger = (s: string): s is (typeof TRIGGERS)[number] => (TRIGGERS as readonly string[]).includes(s);

/**
 * A section of the app's pages (SettingsSection): title and text on the
 * left, the content in a card on the right; `wide` (lists, logs) puts the
 * title on top and gives the content the full width. `right` (an action)
 * sits under the text, or in the card when the section has no content.
 */
export function Section({
  title,
  desc,
  right,
  badge,
  wide = false,
  children,
  ...rest
}: {
  title: string;
  desc?: ReactNode;
  right?: ReactNode;
  badge?: ReactNode;
  wide?: boolean;
  children?: ReactNode;
} & Omit<HTMLAttributes<HTMLElement>, 'title' | 'children'>) {
  const body = Array.isArray(children) ? children.some(Boolean) : !!children;
  const head = badge ? (
    <span className="inline-flex flex-wrap items-center gap-2">
      {title}
      {badge}
    </span>
  ) : (
    title
  );
  return (
    <SettingsSection title={head} desc={desc} aside={body || wide ? right : undefined} wide={wide} {...rest}>
      {body ? children : wide ? null : right}
    </SettingsSection>
  );
}

/**
 * Marks a section whose actions take effect at once (not through the
 * settings save bar).
 */
export function InstantTag({ children }: { children?: ReactNode }) {
  const { t } = useTranslation('apps');
  return (
    <span
      className="inline-flex items-center gap-1 rounded-pill border border-line px-2 py-0.5 text-[11px] font-normal text-muted"
      title={t('instant.title')}
    >
      <span className="h-1 w-1 rounded-full bg-[var(--cyan)]" />
      {children ?? t('instant.applies')}
    </span>
  );
}

export function AppDetailPage() {
  const { t } = useTranslation(['apps', 'common']);
  const { slug = '' } = useParams();
  const { data, error, reload } = usePoll(() => api<Detail>(`/apps/${slug}`), 3000, [slug]);
  if (!data) return <LoadGate error={error} onRetry={reload} />;
  const a = data.app;
  const base = `/apps/${slug}`;
  // The app's pages, grouped like Settings; the routes are the old tabs.
  const nav: SideNavGroup[] = [
    {
      label: t('nav.app'),
      items: [
        { label: t('nav.deploys'), to: base, end: true },
        ...(!a.repoUrl ? [{ label: t('nav.source'), to: `${base}/source` }] : []),
        { label: t('nav.env'), to: `${base}/env` },
        // A static site runs no process: no folders, jobs, runtime logs or secret files.
        ...(!a.static ? [{ label: t('nav.folders'), to: `${base}/folders` }] : []),
        ...(!a.static ? [{ label: t('nav.jobs'), to: `${base}/jobs` }] : []),
      ],
    },
    {
      label: t('nav.monitoring'),
      items: [
        { label: t('nav.stats'), to: `${base}/stats` },
        ...(!a.static ? [{ label: t('common:fields.logs'), to: `${base}/logs` }] : []),
      ],
    },
    {
      label: t('nav.configuration'),
      items: [
        { label: t('nav.settings'), to: `${base}/settings` },
        { label: t('nav.manage'), to: `${base}/manage` },
      ],
    },
  ];
  return (
    <div className="space-y-6">
      <div>
        <Link to="/apps" className="text-sm text-muted hover:underline">
          {t('detail.back')}
        </Link>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <h1 className="text-4xl font-light tracking-tight">{a.name}</h1>
          <AppStatus status={a.status} />
          <GroupPicker type="app" slug={a.slug} group={a.group} onChange={reload} />
          {a.static && (
            <span
              className="rounded-pill border border-[var(--line)] px-2.5 py-1 text-xs text-muted"
              title={t('detail.staticTitle')}
            >
              {t('detail.static')}
            </span>
          )}
          {a.building && <Spinner />}
          <div className="ml-auto">
            <RunActions
              path={`/apps/${a.slug}/actions`}
              running={a.status === 'live'}
              stopped={a.status === 'stopped'}
              busy={a.building}
              restart={!a.static}
              kind="app"
              stopNote={a.static ? t('detail.stopNoteStatic') : undefined}
              onDone={reload}
            />
          </div>
        </div>
        <div className="text-sm text-muted">
          {a.url ? (
            <a href={a.url} target="_blank" rel="noreferrer" className="hover:underline">
              {a.domain ?? a.url} ↗
            </a>
          ) : (
            '—'
          )}{' '}
          · {a.repoUrl ? `${repoLabel(a.repoUrl)} (${a.branch})` : t('uploadedCode')}
        </div>
      </div>
      <SideNavLayout label={t('detail.navLabel', { name: a.name })} groups={nav}>
        <Routes>
          <Route index element={<Deploys d={data} reload={reload} />} />
          <Route
            path="env"
            element={
              <SettingsStack>
                <EnvEditor a={a} />
                {!a.static && <SecretFilesSection a={a} reload={reload} />}
              </SettingsStack>
            }
          />
          <Route
            path="settings"
            element={
              <Settings
                a={a}
                redirectStatus={data.redirectStatus ?? {}}
                catchAllStatus={data.catchAllStatus ?? null}
                reload={reload}
              />
            }
          />
          <Route path="source" element={<SourceTab slug={slug} onDeployed={reload} />} />
          <Route
            path="folders"
            element={a.static ? <Navigate to={base} replace /> : <FoldersTab a={a} reload={reload} />}
          />
          <Route
            path="jobs"
            element={
              a.static ? (
                <Navigate to={base} replace />
              ) : (
                <JobsTab slug={slug} live={!!a.liveDeploymentId} framework={a.framework} />
              )
            }
          />
          <Route path="stats" element={<StatsTab path={`/apps/${slug}`} sizes={false} />} />
          <Route path="logs" element={a.static ? <Navigate to={base} replace /> : <RuntimeLogs slug={slug} />} />
          <Route path="manage" element={<Manage a={a} reload={reload} />} />
        </Routes>
      </SideNavLayout>
    </div>
  );
}

function Deploys({ d, reload }: { d: Detail; reload: () => void }) {
  const { t } = useTranslation(['apps', 'common']);
  const a = d.app;
  const [logFor, setLogFor] = useState<number | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const act = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    setErr(null);
    try {
      await fn();
      reload();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const running = d.deployments.find((x) => x.status === 'building' || x.status === 'queued');
  const upd = usePoll(() => api<{ apps: Record<string, { image: string }[]> }>('/app-updates'), 0);
  const outdated = upd.data?.apps[a.slug] ?? [];
  useEffect(() => {
    if (running && logFor === null) setLogFor(running.id);
  }, [running?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="space-y-6">
      {a.moving && (
        <Notice tone="warn">
          {t(a.moving.stopped ? 'deploys.movingStopped' : 'deploys.moving', { server: a.moving.to })}
        </Notice>
      )}
      {d.domainStatus && d.domainStatus.state !== 'ok' && (
        <Notice tone="warn">
          {d.domainStatus.state === 'pending'
            ? t('deploys.domainPending', { message: d.domainStatus.message })
            : t('deploys.domainProblem', { message: d.domainStatus.message })}
        </Notice>
      )}
      {a.secretFilesPending && !running && (
        <Notice tone="warn">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>{t('deploys.secretFilesChanged')}</span>
            <Button
              loading={busy === 'files'}
              onClick={() => act('files', () => api(`/apps/${a.slug}/deploy`, { method: 'POST' }))}
            >
              {t('redeploy')}
            </Button>
          </div>
        </Notice>
      )}
      {outdated.length > 0 && !running && (
        <Notice tone="warn">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>{t('deploys.baseImageUpdated')}</span>
            <Button
              loading={busy === 'upd'}
              onClick={() => act('upd', () => api(`/apps/${a.slug}/deploy`, { method: 'POST' }))}
            >
              {t('redeploy')}
            </Button>
          </div>
        </Notice>
      )}
      <SettingsStack>
        <AddressesSection
          kind="app"
          slug={a.slug}
          localAddress={a.localAddress}
          localAddresses={a.localAddresses}
          serverName={a.serverName}
        />
      </SettingsStack>
      <Section
        wide
        title={t('deploys.title')}
        desc={t('deploys.desc')}
        right={
          <Button
            variant="primary"
            loading={busy === 'deploy'}
            onClick={() => act('deploy', () => api(`/apps/${a.slug}/deploy`, { method: 'POST' }))}
          >
            {t('deployNow')}
          </Button>
        }
      >
        <ErrorBox error={err} />
        {!d.deployments.length ? (
          <EmptyState size="compact" icon="layers" title={t('deploys.empty')} description={t('deploys.emptyHint')} />
        ) : (
          <div className="-mx-1 overflow-x-auto px-1">
            <table className="w-full min-w-[30rem] text-sm">
              <tbody>
                {d.deployments.map((x) => (
                  <tr
                    key={x.id}
                    className={`border-b border-line last:border-0 ${x.id === a.liveDeploymentId ? 'bg-brand-500/5' : ''}`}
                  >
                    <td className="py-2 pr-3 align-top whitespace-nowrap">
                      #{x.id} {isDeployStatus(x.status) ? t(`deploys.status.${x.status}`) : x.status}
                    </td>
                    <td className="py-2 pr-3 align-top">
                      <div className="truncate">
                        {x.commit_sha ? <code className="text-xs">{x.commit_sha.slice(0, 7)}</code> : null}{' '}
                        {x.commit_message || <span className="text-muted">—</span>}
                      </div>
                      <div className="text-xs text-muted">
                        {isTrigger(x.trigger) ? t(`deploys.trigger.${x.trigger}`) : x.trigger} · {fmtDate(x.created_at)}{' '}
                        {duration(x) && `· ${duration(x)}`} {x.kind && `· ${x.kind}`}
                      </div>
                      {(x.status === 'failed' || x.status === 'skipped') && x.error && (
                        <div className="mt-1 text-xs text-[var(--bad)]">{x.error}</div>
                      )}
                      {x.status === 'cancelled' && x.error && <div className="mt-1 text-xs text-muted">{x.error}</div>}
                      {x.checks && <ChecksList c={x.checks} waiting={x.status === 'waiting'} />}
                    </td>
                    <td className="py-2 text-right align-top whitespace-nowrap">
                      {x.status !== 'waiting' && x.status !== 'skipped' && (
                        <Button variant="ghost" onClick={() => setLogFor(x.id)}>
                          {t('deploys.log')}
                        </Button>
                      )}
                      {x.status === 'superseded' && x.image && (
                        <Button
                          variant="ghost"
                          loading={busy === `rb-${x.id}`}
                          onClick={async () =>
                            (await ask({
                              title: t('deploys.rollbackTitle', { id: x.id }),
                              body: t('deploys.rollbackBody'),
                              confirm: t('deploys.rollback'),
                              danger: false,
                            })) && act(`rb-${x.id}`, () => api(`/apps/${a.slug}/rollback/${x.id}`, { method: 'POST' }))
                          }
                        >
                          {t('deploys.rollback')}
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>
      <BuildLog slug={a.slug} id={logFor} live={!!running && running.id === logFor} onClose={() => setLogFor(null)} />
    </div>
  );
}

const CHECK_COLOR: Record<CheckItem['state'], string> = {
  pending: 'var(--warn)',
  success: 'var(--ok)',
  failure: 'var(--bad)',
};
// Same rule as the server: "test" also matches matrix jobs like "test (20)".
const matchesCheck = (name: string, req: string) =>
  name.toLowerCase() === req.toLowerCase() || name.toLowerCase().startsWith(`${req.toLowerCase()} (`);

function ChecksList({ c, waiting }: { c: ChecksState; waiting: boolean }) {
  const { t } = useTranslation('apps');
  if (!waiting) return c.note ? <div className="mt-1 text-xs text-muted">{c.note}</div> : null;
  const shown = c.required.length ? c.items.filter((i) => c.required.some((r) => matchesCheck(i.name, r))) : c.items;
  const missing = c.required.filter((r) => !c.items.some((i) => matchesCheck(i.name, r)));
  return (
    <div className="mt-1.5 space-y-0.5 text-xs">
      {!shown.length && !missing.length && (
        <div className="text-muted">
          {c.busySuites.length ? t('checks.running', { names: c.busySuites.join(', ') }) : t('checks.noneYet')}
        </div>
      )}
      {shown.map((i) => (
        <div key={`${i.kind}:${i.name}`} className="flex items-center gap-2">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: CHECK_COLOR[i.state] }} />
          {i.url ? (
            <a href={i.url} target="_blank" rel="noreferrer" className="hover:underline">
              {i.name}
            </a>
          ) : (
            <span>{i.name}</span>
          )}
          <span className="text-muted">{t(`checks.state.${i.state}`)}</span>
        </div>
      ))}
      {missing.map((r) => (
        <div key={`missing:${r}`} className="flex items-center gap-2 text-muted">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--text)]/30" />
          {r} <span>{t('checks.notStarted')}</span>
        </div>
      ))}
      {c.error && <div className="text-[var(--warn)]">{t('checks.unreachable', { error: c.error })}</div>}
    </div>
  );
}

function BuildLog({
  slug,
  id,
  live,
  onClose,
}: {
  slug: string;
  id: number | null;
  live: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation(['apps', 'common']);
  const [text, setText] = useState('');
  const offset = useRef(0);
  const box = useRef<HTMLPreElement>(null);
  useEffect(() => {
    setText('');
    offset.current = 0;
    if (id === null) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        const r = await api<{ text: string; offset: number }>(
          `/apps/${slug}/deployments/${id}/log?offset=${offset.current}`,
        );
        if (!alive) return;
        if (r.text) {
          offset.current = r.offset;
          setText((prev) => (prev + r.text).slice(-400_000));
          requestAnimationFrame(() => box.current && (box.current.scrollTop = box.current.scrollHeight));
        }
      } catch {
        /* keep polling */
      }
      if (alive) timer = setTimeout(tick, 1500);
    };
    tick();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [slug, id]);
  if (id === null) return null;
  return (
    <Section
      wide
      title={t('buildLog.title', { id })}
      desc={live ? t('buildLog.live') : undefined}
      right={<Button onClick={onClose}>{t('common:actions.close')}</Button>}
    >
      <LogBox ref={box} className="max-h-[55vh]">
        {text || t('buildLog.waiting')}
      </LogBox>
    </Section>
  );
}

function EnvEditor({ a }: { a: AppItem }) {
  const { t } = useTranslation('apps');
  const [rows, setRows] = useState<KvRow[] | null>(null);
  const [sources, setSources] = useState<EnvSource[]>([]);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    api<{ values: Record<string, string>; sources: EnvSource[] }>(`/apps/${a.slug}/env`)
      .then((r) => {
        setRows(kvRows(r.values));
        setSources(r.sources ?? []);
        setLoadErr(null);
      })
      .catch((e) => setLoadErr(errorText(e)));
  }, [a.slug, attempt]);
  if (!rows) return <LoadGate error={loadErr} onRetry={() => setAttempt((n) => n + 1)} variant="rows" count={3} card />;
  const st = kvState(rows, ENV_RULES);
  const save = async (redeploy: boolean) => {
    if (!st.valid) return;
    setBusy(true);
    setErr(null);
    try {
      await api(`/apps/${a.slug}/env`, { method: 'PUT', body: { values: st.values, redeploy } });
      setRows(kvRows(st.values));
      setSaved(redeploy ? t('env.savedDeploy') : t('env.saved'));
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title={t('env.title')} desc={t('env.desc')}>
      <LinkedEnv slug={a.slug} sources={sources} />
      <KeyValueEditor
        rows={rows}
        onChange={(r) => {
          setSaved(null);
          setErr(null);
          setRows(r);
        }}
        rules={ENV_RULES}
        disabled={busy}
        emptyHint={t('env.emptyHint')}
      />
      <SaveBar
        dirty={st.dirty}
        busy={busy}
        error={err ?? (st.valid ? null : t('env.invalid'))}
        saved={saved}
        changed={st.changed}
        onSave={() => save(true)}
        saveLabel={t('env.saveDeploy')}
        saveDisabled={!st.valid}
        alt={{ label: t('env.saveOnly'), onClick: () => save(false) }}
        onReset={() => {
          setErr(null);
          setRows(kvReset(rows));
        }}
      />
    </Section>
  );
}

// The settings form: every field below saves together through the save bar.
const formOf = (a: GatedApp) => ({
  name: a.name,
  repoUrl: a.repoUrl,
  branch: a.branch,
  rootDir: a.rootDir,
  outputDir: a.outputDir,
  buildType: a.buildType,
  containerPort: a.containerPort ? String(a.containerPort) : '',
  memory: a.memory,
  healthPath: a.healthPath,
  autoDeploy: a.autoDeploy,
  cleanUrls: a.cleanUrls ?? true,
  spa: a.spa ?? 'auto',
  catchAll: a.catchAll ?? false,
  watchPaths: (a.watchPaths ?? []).join('\n'),
  proxyTimeout: a.proxyTimeout ? String(a.proxyTimeout) : '',
  deployStrategy: a.deployStrategy ?? 'overlap',
  releaseCommand: a.releaseCommand ?? '',
  deployAfterChecks: a.deployAfterChecks ?? false,
  requiredChecks: (a.requiredChecks ?? []).join('\n'),
  // In the language's own decimal form ("0.5" · "0,5"); either separator is read back.
  cpus: a.cpus == null ? '' : formatNumber(a.cpus, { useGrouping: false, maximumFractionDigits: 3 }),
});
type SettingsForm = ReturnType<typeof formOf>;

// Which part of the page a field is in (the save bar and the side list say what changed).
type FieldGroup = 'source' | 'build' | 'static' | 'advanced';
const FIELD_GROUP: Record<keyof SettingsForm, FieldGroup> = {
  name: 'source',
  repoUrl: 'source',
  branch: 'source',
  rootDir: 'source',
  autoDeploy: 'source',
  watchPaths: 'source',
  deployAfterChecks: 'source',
  requiredChecks: 'source',
  buildType: 'build',
  outputDir: 'build',
  containerPort: 'build',
  memory: 'build',
  cleanUrls: 'static',
  spa: 'static',
  healthPath: 'advanced',
  deployStrategy: 'advanced',
  releaseCommand: 'advanced',
  proxyTimeout: 'advanced',
  cpus: 'advanced',
  catchAll: 'advanced',
};
type NavId = 'sourceAndBuild' | 'domains' | 'links' | 'advanced';
const NAV: { id: string; key: NavId; groups: FieldGroup[] }[] = [
  { id: 'set-source', key: 'sourceAndBuild', groups: ['source', 'build', 'static'] },
  { id: 'set-domains', key: 'domains', groups: [] },
  { id: 'set-links', key: 'links', groups: [] },
  { id: 'set-advanced', key: 'advanced', groups: ['advanced'] },
];
const FORM_ID = 'app-settings';
const RELEASE_EXAMPLE = { laravel: 'php artisan migrate --force', other: 'npx prisma migrate deploy' };

function Settings({
  a,
  redirectStatus,
  catchAllStatus,
  reload,
}: {
  a: GatedApp;
  redirectStatus: Record<string, DomainState>;
  catchAllStatus: DomainState;
  reload: () => void;
}) {
  const { t } = useTranslation(['apps', 'common']);
  const gh = usePoll(
    () => (a.githubRepo ? api<GithubChecksAccess>('/github/status').catch(() => null) : Promise.resolve(null)),
    0,
    [a.githubRepo],
  );
  const base = formOf(a);
  const baseKey = JSON.stringify(base);
  const [f, setF] = useState<SettingsForm>(base);
  // The saved values the form last matched: when the app changes on the
  // server (poll, another tab) the form follows it, unless it is being edited.
  const synced = useRef(baseKey);
  useEffect(() => {
    if (JSON.stringify(f) === synced.current) setF(JSON.parse(baseKey));
    synced.current = baseKey;
  }, [baseKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const myQuota = useMyQuota();
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const changed = [
    ...new Set((Object.keys(f) as (keyof SettingsForm)[]).filter((k) => f[k] !== base[k]).map((k) => FIELD_GROUP[k])),
  ];
  const dirty = changed.length > 0;
  const set = (k: keyof SettingsForm, v: string | boolean) => {
    setSaved(null);
    setErr(null);
    setF({ ...f, [k]: v });
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!dirty) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ app: GatedApp }>(`/apps/${a.slug}`, {
        method: 'PATCH',
        body: {
          ...f,
          containerPort: f.containerPort ? Number(f.containerPort) : null,
          proxyTimeout: f.proxyTimeout ? Number(f.proxyTimeout) : null,
          deployStrategy: f.deployStrategy,
          releaseCommand: f.releaseCommand,
          // Only when changed (a member's quota checks every change).
          cpus: undefined,
          ...(f.cpus.trim().replace(',', '.') !== (a.cpus == null ? '' : String(a.cpus))
            ? { cpus: f.cpus.trim() ? Number(f.cpus.trim().replace(',', '.')) : null }
            : {}),
          requiredChecks: f.requiredChecks
            .split(/[\n,]+/)
            .map((x) => x.trim())
            .filter(Boolean),
          watchPaths: f.watchPaths
            .split(/[\n,]+/)
            .map((x) => x.trim())
            .filter(Boolean),
        },
      });
      // The server's form of the values (trimmed, lower-cased…) is the new saved state.
      const next = formOf(r.app);
      synced.current = JSON.stringify(next);
      setF(next);
      setSaved(t('settings.saved'));
      reload();
    } catch (e2) {
      setErr(errorText(e2));
    } finally {
      setBusy(false);
    }
  };
  const reset = () => {
    setF(base);
    setErr(null);
  };
  // The page's sections are listed under "Settings" in the side navigation
  // (wide screens), marked while they have unsaved changes.
  useSideNavSections(
    NAV.map((n) => ({
      label: t(`settings.nav.${n.key}`),
      anchor: n.id,
      dot: n.groups.some((g) => changed.includes(g)),
    })),
  );
  return (
    <div>
      {/* The form element holds no fields: sections that save on their own sit between
          the form's sections, and their buttons must not submit it. Fields reach it
          through the save bar's Save (form attribute) and Enter (below). */}
      <form id={FORM_ID} onSubmit={submit} hidden />
      <div
        className="min-w-0"
        onKeyDown={(e) => {
          const el = e.target as HTMLElement;
          // Enter in a form field saves, as in a form; not in a modal (portal) or a section that saves on its own.
          if (
            e.key !== 'Enter' ||
            el.tagName !== 'INPUT' ||
            !e.currentTarget.contains(el) ||
            el.closest('[data-own-save]')
          )
            return;
          e.preventDefault();
          if (dirty && !busy) (document.getElementById(FORM_ID) as HTMLFormElement | null)?.requestSubmit();
        }}
      >
        <SettingsStack>
          <Section id="set-source" title={t('settings.source.title')} desc={t('settings.source.desc')}>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t('common:fields.name')}>
                <input value={f.name} onChange={(e) => set('name', e.target.value)} />
              </Field>
              <Field label={t('build.gitRepo')} hint={t('settings.source.gitRepoHint')}>
                <input
                  value={f.repoUrl}
                  onChange={(e) => set('repoUrl', e.target.value)}
                  placeholder={t('uploadedCode')}
                />
              </Field>
              <Field label={t('build.branch')}>
                <input value={f.branch} onChange={(e) => set('branch', e.target.value)} />
              </Field>
              <Field label={t('build.rootDir')}>
                <input
                  value={f.rootDir}
                  onChange={(e) => set('rootDir', e.target.value)}
                  placeholder={t('settings.source.rootDirPlaceholder')}
                />
              </Field>
            </div>
            {a.githubRepo && (
              <Toggle
                checked={f.autoDeploy}
                onChange={(v) => set('autoDeploy', v)}
                label={t('settings.source.autoDeploy')}
                hint={`github.com/${a.githubRepo} · ${f.branch}`}
              />
            )}
            {a.repoUrl && (
              <Field
                label={t('settings.source.watchPaths')}
                hint={t('settings.source.watchPathsHint', {
                  fallback: f.rootDir.trim()
                    ? t('settings.source.watchPathsRoot', { dir: f.rootDir.trim().replace(/^\/+|\/+$/g, '') })
                    : t('settings.source.watchPathsAll'),
                })}
              >
                <textarea
                  rows={2}
                  value={f.watchPaths}
                  onChange={(e) => set('watchPaths', e.target.value)}
                  placeholder={f.rootDir.trim() || 'backend'}
                />
              </Field>
            )}
            {a.githubRepo && f.autoDeploy && (
              <Toggle
                checked={f.deployAfterChecks}
                onChange={(v) => set('deployAfterChecks', v)}
                label={t('settings.source.deployAfterChecks')}
                hint={t('settings.source.deployAfterChecksHint')}
              />
            )}
            {a.githubRepo && f.autoDeploy && f.deployAfterChecks && (
              <>
                <Field label={t('settings.source.requiredChecks')} hint={t('settings.source.requiredChecksHint')}>
                  <textarea
                    rows={2}
                    value={f.requiredChecks}
                    onChange={(e) => set('requiredChecks', e.target.value)}
                    placeholder={t('settings.source.requiredChecksPlaceholder')}
                  />
                </Field>
                {gh.data?.checks &&
                  (!gh.data.checks.app || !gh.data.checks.events || gh.data.checks.installations.length > 0) && (
                    <Notice tone="warn">
                      {t('settings.checksAccess.cannotRead')}{' '}
                      {(!gh.data.checks.app || !gh.data.checks.events) && `${t('settings.checksAccess.permissions')} `}
                      {gh.data.checks.installations.length > 0 &&
                        `${t('settings.checksAccess.approve', { accounts: gh.data.checks.installations.join(', ') })} `}
                      <a href={gh.data.checks.settingsUrl} target="_blank" rel="noreferrer" className="underline">
                        {t('settings.checksAccess.open')}
                      </a>
                    </Notice>
                  )}
              </>
            )}
          </Section>
          <Section title={t('settings.build.title')} desc={t('settings.build.desc')}>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t('build.buildType')}>
                <select value={f.buildType} onChange={(e) => set('buildType', e.target.value)}>
                  <BuildTypeOptions />
                </select>
              </Field>
              <Field label={t('settings.build.outputDir')} hint={t('settings.build.outputDirHint')}>
                <input value={f.outputDir} onChange={(e) => set('outputDir', e.target.value)} />
              </Field>
              {!a.static && (
                <>
                  <Field label={t('build.port')} hint={t('build.portHint')}>
                    <input
                      value={f.containerPort}
                      onChange={(e) => set('containerPort', e.target.value.replace(/\D/g, ''))}
                    />
                  </Field>
                  <Field label={t('settings.build.memory')} hint={t('settings.build.memoryHint')}>
                    <input value={f.memory} onChange={(e) => set('memory', e.target.value)} />
                  </Field>
                </>
              )}
            </div>
            {a.static && <p className="text-sm text-muted">{t('settings.build.staticNote')}</p>}
          </Section>
          {(a.static || f.buildType === 'static') && (
            <Section
              title={t('settings.static.title')}
              desc={
                a.site
                  ? t('settings.static.rules', {
                      list: formatList([
                        t('settings.static.redirects', { count: a.site.redirects }),
                        t('settings.static.headers', { count: a.site.headers }),
                        ...(a.site.has404 ? ['404.html'] : []),
                      ]),
                    })
                  : t('settings.static.rulesHint')
              }
            >
              <Toggle
                checked={f.cleanUrls}
                onChange={(v) => set('cleanUrls', v)}
                label={t('settings.static.cleanUrls')}
                hint={t('settings.static.cleanUrlsHint')}
              />
              <Field label={t('settings.static.spa')} hint={t('settings.static.spaHint')}>
                <select value={f.spa} onChange={(e) => set('spa', e.target.value)}>
                  <option value="auto">
                    {!a.site
                      ? t('build.types.auto')
                      : a.site.spa
                        ? t('settings.static.spaAutoOn')
                        : t('settings.static.spaAutoOff')}
                  </option>
                  <option value="on">{t('common:values.on')}</option>
                  <option value="off">{t('common:values.off')}</option>
                </select>
              </Field>
            </Section>
          )}
          <Section
            id="set-domains"
            title={t('settings.domains.title')}
            desc={t('settings.domains.desc')}
            right={
              <Link to={`/domains?resource=app:${a.slug}`} className={buttonClass('secondary')}>
                {t('settings.domains.manage')}
              </Link>
            }
          >
            {Object.entries(redirectStatus).some(([, st]) => st && st.state !== 'ok') &&
              Object.entries(redirectStatus)
                .filter(([, st]) => st && st.state !== 'ok')
                .map(([d, st]) => (
                  <Notice key={d} tone="warn">
                    {st!.state === 'pending'
                      ? t('settings.domains.pending', { domain: d, message: st!.message })
                      : t('settings.domains.problem', { domain: d, message: st!.message })}
                  </Notice>
                ))}
          </Section>
          <LinksSection
            id="set-links"
            slug={a.slug}
            server={a.server ?? null}
            value={{
              supabaseProject: a.supabaseProject ?? '',
              supabaseSecret: a.supabaseSecret,
              services: a.services ?? [],
            }}
            reload={reload}
          />
          <Section id="set-advanced" title={t('common:fields.advanced')} desc={t('settings.advanced.desc')}>
            {!a.static && (
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label={t('settings.advanced.healthPath')} hint={t('settings.advanced.healthPathHint')}>
                  <input value={f.healthPath} onChange={(e) => set('healthPath', e.target.value)} />
                </Field>
                <Field label={t('settings.advanced.strategy')} hint={t('settings.advanced.strategyHint')}>
                  <select value={f.deployStrategy} onChange={(e) => set('deployStrategy', e.target.value)}>
                    <option value="overlap">{t('settings.advanced.overlap')}</option>
                    <option value="single">{t('settings.advanced.single')}</option>
                  </select>
                </Field>
                <div className="sm:col-span-2">
                  <Field label={t('settings.advanced.releaseCommand')} hint={t('settings.advanced.releaseCommandHint')}>
                    <input
                      className="font-mono"
                      value={f.releaseCommand}
                      onChange={(e) => set('releaseCommand', e.target.value)}
                      placeholder={RELEASE_EXAMPLE[a.framework === 'laravel' ? 'laravel' : 'other']}
                    />
                  </Field>
                </div>
                <Field label={t('settings.advanced.proxyTimeout')} hint={t('settings.advanced.proxyTimeoutHint')}>
                  <input
                    value={f.proxyTimeout}
                    onChange={(e) => set('proxyTimeout', e.target.value.replace(/\D/g, ''))}
                    placeholder={t('settings.advanced.proxyTimeoutPlaceholder')}
                  />
                </Field>
                <Field label={t('settings.advanced.cpus')} hint={cpuHint(myQuota, t('settings.advanced.cpusHint'))}>
                  <input
                    inputMode="decimal"
                    value={f.cpus}
                    onChange={(e) => set('cpus', e.target.value.replace(/[^\d.,]/g, ''))}
                    placeholder={t('settings.advanced.cpusPlaceholder')}
                  />
                </Field>
              </div>
            )}
            <Toggle
              checked={f.catchAll}
              onChange={(v) => set('catchAll', v)}
              label={t('settings.advanced.catchAll')}
              hint={t('settings.advanced.catchAllHint')}
            />
            {a.catchAll && catchAllStatus && catchAllStatus.state !== 'ok' && (
              <Notice tone="warn">
                {catchAllStatus.state === 'pending'
                  ? t('settings.advanced.catchAllPending', { message: catchAllStatus.message })
                  : t('settings.advanced.catchAllProblem', { message: catchAllStatus.message })}
              </Notice>
            )}
          </Section>
        </SettingsStack>
      </div>
      <SaveBar
        dirty={dirty}
        busy={busy}
        error={err}
        saved={saved}
        changed={changed.map((g) => t(`settings.groups.${g}`))}
        formId={FORM_ID}
        onReset={reset}
      />
    </div>
  );
}

function RuntimeLogs({ slug }: { slug: string }) {
  const { t } = useTranslation(['apps', 'common']);
  const { data, error, reload } = usePoll(() => api<{ text: string }>(`/apps/${slug}/logs?lines=300`), 5000, [slug]);
  return (
    <Section
      wide
      title={t('logs.title')}
      desc={t('logs.desc')}
      right={<Button onClick={reload}>{t('common:actions.refresh')}</Button>}
    >
      <ErrorBox error={error} />
      <LogBox>{data?.text || t('logs.empty')}</LogBox>
    </Section>
  );
}

function Manage({ a, reload }: { a: AppItem; reload: () => void }) {
  const { t } = useTranslation(['apps', 'common']);
  const navigate = useNavigate();
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [del, setDel] = useState(false);
  const [confirmText, setConfirmText] = useState('');
  const [skipBackup, setSkipBackup] = useState(false);
  // Only offered when the last backup of its folders failed.
  const [backupFailed, setBackupFailed] = useState(false);
  const keeps = (a.folders ?? []).length > 0;

  return (
    <SettingsStack>
      <FailoverCard slug={a.slug} onChange={reload} />
      <MoveCard kind="app" slug={a.slug} current={a.serverName ?? null} folders={keeps} />
      <Section title={t('manage.delete.title')} desc={t('manage.delete.desc')}>
        <Button variant="danger" onClick={() => setDel(true)} disabled={a.building}>
          {t('manage.delete.title')}
        </Button>
      </Section>
      <Modal open={del} onClose={() => setDel(false)} title={t('common:confirm.delete', { name: a.name })}>
        <form
          className="space-y-4"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy('delete');
            try {
              await api(`/apps/${a.slug}`, {
                method: 'DELETE',
                body: { confirm: confirmText, ...(skipBackup ? { skipBackup: true } : {}) },
              });
              navigate('/apps');
            } catch (e2) {
              setErr(errorText(e2));
              if (e2 instanceof ApiError && e2.code === 'APP_LAST_BACKUP_FAILED') setBackupFailed(true);
            } finally {
              setBusy(null);
            }
          }}
        >
          {keeps && <Notice tone="warn">{t('manage.delete.folders')}</Notice>}
          <Field label={t('manage.delete.confirmLabel', { slug: a.slug })}>
            <input value={confirmText} onChange={(e) => setConfirmText(e.target.value)} autoFocus />
          </Field>
          {backupFailed && (
            <Toggle
              checked={skipBackup}
              onChange={setSkipBackup}
              label={t('manage.delete.skipBackup')}
              hint={t('manage.delete.skipBackupHint')}
            />
          )}
          <ErrorBox error={err} />
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={() => setDel(false)}>
              {t('common:actions.cancel')}
            </Button>
            <Button variant="danger" type="submit" disabled={confirmText !== a.slug} loading={busy === 'delete'}>
              {t('manage.delete.submit')}
            </Button>
          </div>
        </form>
      </Modal>
    </SettingsStack>
  );
}
