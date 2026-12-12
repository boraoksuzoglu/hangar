// i18n-pending: apps — strings here are not translated yet; translate them, then delete this line.
import { useEffect, useRef, useState, type FormEvent, type HTMLAttributes, type ReactNode } from 'react';
import { MoveCard } from '../MoveCard.tsx';
import { Link, Navigate, Route, Routes, useNavigate, useParams } from 'react-router';
import { api } from '../api.ts';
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
import { AppStatus, repoLabel, type AppItem } from './Apps.tsx';
import { SecretFilesSection } from './AppExtras.tsx';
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

const fmtDate = (s: string | null) => (s ? new Date(s.replace(' ', 'T') + 'Z').toLocaleString('tr-TR') : '—');
const duration = (d: Deployment) =>
  d.started_at && d.finished_at
    ? `${Math.round((Date.parse(d.finished_at + 'Z') - Date.parse(d.started_at + 'Z')) / 1000)} sn`
    : '';
const DSTATUS: Record<string, string> = {
  waiting: 'kontroller bekleniyor',
  skipped: 'atlandı',
  queued: 'sırada',
  building: 'build ediliyor',
  live: 'yayında',
  failed: 'başarısız',
  superseded: 'önceki',
  cancelled: 'iptal edildi',
};
const TRIGGER: Record<string, string> = {
  create: 'ilk deploy',
  manual: 'elle',
  push: 'push',
  rollback: 'geri dönüş',
  env: 'değişken',
};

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
export function InstantTag({ children = 'hemen uygulanır' }: { children?: ReactNode }) {
  return (
    <span
      className="inline-flex items-center gap-1 rounded-pill border border-line px-2 py-0.5 text-[11px] font-normal text-muted"
      title="Bu bölümdeki işlemler ayrı kaydedilir; Kaydet düğmesini beklemez."
    >
      <span className="h-1 w-1 rounded-full bg-[var(--cyan)]" />
      {children}
    </span>
  );
}

export function AppDetailPage() {
  const { slug = '' } = useParams();
  const { data, error, reload } = usePoll(() => api<Detail>(`/apps/${slug}`), 3000, [slug]);
  if (!data) return <LoadGate error={error} onRetry={reload} />;
  const a = data.app;
  const base = `/apps/${slug}`;
  // The app's pages, grouped like Ayarlar; the routes are the old tabs.
  const nav: SideNavGroup[] = [
    {
      label: 'Uygulama',
      items: [
        { label: "Deploy'lar", to: base, end: true },
        ...(!a.repoUrl ? [{ label: 'Kaynak', to: `${base}/source` }] : []),
        { label: 'Değişkenler', to: `${base}/env` },
        // A static site runs no process: no jobs, no runtime logs, no secret files.
        ...(!a.static ? [{ label: 'İşler', to: `${base}/jobs` }] : []),
      ],
    },
    {
      label: 'İzleme',
      items: [
        { label: 'İstatistik', to: `${base}/stats` },
        ...(!a.static ? [{ label: 'Loglar', to: `${base}/logs` }] : []),
      ],
    },
    {
      label: 'Yapılandırma',
      items: [
        { label: 'Ayarlar', to: `${base}/settings` },
        { label: 'Yönetim', to: `${base}/manage` },
      ],
    },
  ];
  return (
    <div className="space-y-6">
      <div>
        <Link to="/apps" className="text-sm text-muted hover:underline">
          ← Uygulamalar
        </Link>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <h1 className="text-4xl font-light tracking-tight">{a.name}</h1>
          <AppStatus status={a.status} />
          <GroupPicker type="app" slug={a.slug} group={a.group} onChange={reload} />
          {a.static && (
            <span
              className="rounded-pill border border-[var(--line)] px-2.5 py-1 text-xs text-muted"
              title="Container çalışmaz; dosyaları doğrudan proxy sunar."
            >
              Statik · sunucusuz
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
              noun="Uygulama"
              stopNote={a.static ? 'Durunca site 503 döner. İstediğin zaman yeniden başlatabilirsin.' : undefined}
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
          · {a.repoUrl ? `${repoLabel(a.repoUrl)} (${a.branch})` : 'yüklenen kod'}
        </div>
      </div>
      <SideNavLayout label={`${a.name} bölümleri`} groups={nav}>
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
            path="jobs"
            element={a.static ? <Navigate to={base} replace /> : <JobsTab slug={slug} live={!!a.liveDeploymentId} />}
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
      setErr((e as Error).message);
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
      {d.domainStatus && d.domainStatus.state !== 'ok' && (
        <Notice tone="warn">
          {d.domainStatus.state === 'pending' ? 'Alan adı için sertifika bekleniyor' : 'Alan adı sorunu'}:{' '}
          {d.domainStatus.message}
        </Notice>
      )}
      {a.secretFilesPending && !running && (
        <Notice tone="warn">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>Gizli dosyalar değişti; yayındaki sürümde henüz yoklar. Uygulamak için yeniden deploy et.</span>
            <Button
              loading={busy === 'files'}
              onClick={() => act('files', () => api(`/apps/${a.slug}/deploy`, { method: 'POST' }))}
            >
              Yeniden deploy et
            </Button>
          </div>
        </Notice>
      )}
      {outdated.length > 0 && !running && (
        <Notice tone="warn">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>
              Temel imajın yeni sürümü çıktı, genellikle güvenlik yaması içerir. Almak için yeniden deploy et.
            </span>
            <Button
              loading={busy === 'upd'}
              onClick={() => act('upd', () => api(`/apps/${a.slug}/deploy`, { method: 'POST' }))}
            >
              Yeniden deploy et
            </Button>
          </div>
        </Notice>
      )}
      <SettingsStack>
        <AddressesSection kind="app" slug={a.slug} />
      </SettingsStack>
      <Section
        wide
        title="Deploy'lar"
        desc="Yeni sürüm sağlıklıysa yayına alınır; başarısız deploy yayındakini etkilemez."
        right={
          <Button
            variant="primary"
            loading={busy === 'deploy'}
            onClick={() => act('deploy', () => api(`/apps/${a.slug}/deploy`, { method: 'POST' }))}
          >
            Şimdi deploy et
          </Button>
        }
      >
        <ErrorBox error={err} />
        {!d.deployments.length ? (
          <EmptyState
            size="compact"
            icon="layers"
            title="Henüz deploy yok"
            description="İlk sürümü yayına almak için şimdi deploy et."
          />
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
                      #{x.id} {DSTATUS[x.status] ?? x.status}
                    </td>
                    <td className="py-2 pr-3 align-top">
                      <div className="truncate">
                        {x.commit_sha ? <code className="text-xs">{x.commit_sha.slice(0, 7)}</code> : null}{' '}
                        {x.commit_message || <span className="text-muted">—</span>}
                      </div>
                      <div className="text-xs text-muted">
                        {TRIGGER[x.trigger] ?? x.trigger} · {fmtDate(x.created_at)} {duration(x) && `· ${duration(x)}`}{' '}
                        {x.kind && `· ${x.kind}`}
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
                          Log
                        </Button>
                      )}
                      {x.status === 'superseded' && x.image && (
                        <Button
                          variant="ghost"
                          loading={busy === `rb-${x.id}`}
                          onClick={async () =>
                            (await ask({
                              title: `#${x.id} sürümüne geri dönülsün mü?`,
                              body: 'Yayındaki sürüm bu sürümle değiştirilir.',
                              confirm: 'Geri dön',
                              danger: false,
                            })) && act(`rb-${x.id}`, () => api(`/apps/${a.slug}/rollback/${x.id}`, { method: 'POST' }))
                          }
                        >
                          Geri dön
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

const CHECK_STATE: Record<CheckItem['state'], { label: string; color: string }> = {
  pending: { label: 'sürüyor', color: 'var(--warn)' },
  success: { label: 'geçti', color: 'var(--ok)' },
  failure: { label: 'geçmedi', color: 'var(--bad)' },
};
// Same rule as the server: "test" also matches matrix jobs like "test (20)".
const matchesCheck = (name: string, req: string) =>
  name.toLowerCase() === req.toLowerCase() || name.toLowerCase().startsWith(`${req.toLowerCase()} (`);

function ChecksList({ c, waiting }: { c: ChecksState; waiting: boolean }) {
  if (!waiting) return c.note ? <div className="mt-1 text-xs text-muted">{c.note}</div> : null;
  const shown = c.required.length ? c.items.filter((i) => c.required.some((r) => matchesCheck(i.name, r))) : c.items;
  const missing = c.required.filter((r) => !c.items.some((i) => matchesCheck(i.name, r)));
  return (
    <div className="mt-1.5 space-y-0.5 text-xs">
      {!shown.length && !missing.length && (
        <div className="text-muted">
          {c.busySuites.length
            ? `Çalışan kontroller: ${c.busySuites.join(', ')}`
            : "Commit'te henüz kontrol yok; CI geç başlayabilir diye kısa süre beklenir."}
        </div>
      )}
      {shown.map((i) => (
        <div key={`${i.kind}:${i.name}`} className="flex items-center gap-2">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: CHECK_STATE[i.state].color }} />
          {i.url ? (
            <a href={i.url} target="_blank" rel="noreferrer" className="hover:underline">
              {i.name}
            </a>
          ) : (
            <span>{i.name}</span>
          )}
          <span className="text-muted">{CHECK_STATE[i.state].label}</span>
        </div>
      ))}
      {missing.map((r) => (
        <div key={`missing:${r}`} className="flex items-center gap-2 text-muted">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--text)]/30" />
          {r} <span>henüz başlamadı</span>
        </div>
      ))}
      {c.error && <div className="text-[var(--warn)]">GitHub'a ulaşılamadı, tekrar denenecek: {c.error}</div>}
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
          setText((t) => (t + r.text).slice(-400_000));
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
      title={`Build logu #${id}`}
      desc={live ? 'Canlı' : undefined}
      right={<Button onClick={onClose}>Kapat</Button>}
    >
      <LogBox ref={box} className="max-h-[55vh]">
        {text || 'Log bekleniyor…'}
      </LogBox>
    </Section>
  );
}

function EnvEditor({ a }: { a: AppItem }) {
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
      .catch((e) => setLoadErr(e.message));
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
      setSaved(redeploy ? 'Kaydedildi, deploy sıraya alındı.' : "Kaydedildi. Bir sonraki deploy'da geçerli olur.");
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section
      title="Ortam değişkenleri"
      desc="Build ve çalışma sırasında verilir. Değişiklikler bir sonraki deploy'da geçerli olur."
    >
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
        emptyHint="Tek tek ekle ya da bir .env dosyasının içeriğini yapıştır."
      />
      <SaveBar
        dirty={st.dirty}
        busy={busy}
        error={err ?? (st.valid ? null : 'Kaydetmeden önce işaretli satırları düzelt.')}
        saved={saved}
        changed={st.changed}
        onSave={() => save(true)}
        saveLabel="Kaydet ve deploy et"
        saveDisabled={!st.valid}
        alt={{ label: 'Yalnızca kaydet', onClick: () => save(false) }}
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
  deployAfterChecks: a.deployAfterChecks ?? false,
  requiredChecks: (a.requiredChecks ?? []).join('\n'),
  cpus: a.cpus == null ? '' : String(a.cpus).replace('.', ','),
});
type SettingsForm = ReturnType<typeof formOf>;

// Which part of the page a field is in (the save bar and the side list say what changed).
const FIELD_GROUP: Record<keyof SettingsForm, string> = {
  name: 'Kaynak',
  repoUrl: 'Kaynak',
  branch: 'Kaynak',
  rootDir: 'Kaynak',
  autoDeploy: 'Kaynak',
  watchPaths: 'Kaynak',
  deployAfterChecks: 'Kaynak',
  requiredChecks: 'Kaynak',
  buildType: 'Build ve çalıştırma',
  outputDir: 'Build ve çalıştırma',
  containerPort: 'Build ve çalıştırma',
  memory: 'Build ve çalıştırma',
  cleanUrls: 'Statik site',
  spa: 'Statik site',
  healthPath: 'Gelişmiş',
  deployStrategy: 'Gelişmiş',
  proxyTimeout: 'Gelişmiş',
  cpus: 'Gelişmiş',
  catchAll: 'Gelişmiş',
};
const NAV: { id: string; label: string; groups: string[] }[] = [
  { id: 'set-source', label: 'Kaynak ve build', groups: ['Kaynak', 'Build ve çalıştırma', 'Statik site'] },
  { id: 'set-domains', label: 'Alan adları', groups: [] },
  { id: 'set-links', label: 'Bağlantılar', groups: [] },
  { id: 'set-advanced', label: 'Gelişmiş', groups: ['Gelişmiş'] },
];
const FORM_ID = 'app-settings';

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
      setSaved("Kaydedildi. Build ayarları bir sonraki deploy'da geçerli olur.");
      reload();
    } catch (e2) {
      setErr((e2 as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const reset = () => {
    setF(base);
    setErr(null);
  };
  // The page's sections are listed under "Ayarlar" in the side navigation
  // (wide screens), marked while they have unsaved changes.
  useSideNavSections(
    NAV.map((n) => ({ label: n.label, anchor: n.id, dot: n.groups.some((g) => changed.includes(g)) })),
  );
  return (
    <div>
      {/* The form element holds no fields: sections that save on their own sit between
          the form's sections, and their buttons must not submit it. Fields reach it
          through the save bar's Kaydet (form attribute) and Enter (below). */}
      <form id={FORM_ID} onSubmit={submit} hidden />
      <div
        className="min-w-0"
        onKeyDown={(e) => {
          const t = e.target as HTMLElement;
          // Enter in a form field saves, as in a form; not in a modal (portal) or a section that saves on its own.
          if (
            e.key !== 'Enter' ||
            t.tagName !== 'INPUT' ||
            !e.currentTarget.contains(t) ||
            t.closest('[data-own-save]')
          )
            return;
          e.preventDefault();
          if (dirty && !busy) (document.getElementById(FORM_ID) as HTMLFormElement | null)?.requestSubmit();
        }}
      >
        <SettingsStack>
          <Section id="set-source" title="Kaynak" desc="Kodun nereden geldiği ve ne zaman deploy edildiği.">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Ad">
                <input value={f.name} onChange={(e) => set('name', e.target.value)} />
              </Field>
              <Field label="Git reposu" hint="Boş bırakırsan kodu Kaynak sekmesinden yüklersin.">
                <input value={f.repoUrl} onChange={(e) => set('repoUrl', e.target.value)} placeholder="yüklenen kod" />
              </Field>
              <Field label="Branch">
                <input value={f.branch} onChange={(e) => set('branch', e.target.value)} />
              </Field>
              <Field label="Kök klasör">
                <input value={f.rootDir} onChange={(e) => set('rootDir', e.target.value)} placeholder="Repo kökü" />
              </Field>
            </div>
            {a.githubRepo && (
              <Toggle
                checked={f.autoDeploy}
                onChange={(v) => set('autoDeploy', v)}
                label="Push'ta otomatik deploy"
                hint={`github.com/${a.githubRepo} · ${f.branch}`}
              />
            )}
            {a.repoUrl && (
              <Field
                label="İzlenen yollar"
                hint={`Push yalnızca bu klasör ya da dosyalarda değişiklik varsa deploy eder (her satıra bir yol, repo köküne göre; ör. backend, packages/shared). Boşsa: ${f.rootDir.trim() ? `kök klasör (${f.rootDir.trim().replace(/^\/+|\/+$/g, '')})` : 'reponun tamamı, her push deploy eder'}. Elle deploy her zaman build eder.`}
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
                label="GitHub kontrolleri geçince deploy et"
                hint="Push hemen deploy edilmez; commit'in kontrolleri (GitHub Actions testleri vb.) geçince deploy edilir, biri geçmezse atlanır. En fazla 60 dakika beklenir; commit'te hiç kontrol yoksa 2 dakika sonra deploy edilir. Elle deploy beklemez."
              />
            )}
            {a.githubRepo && f.autoDeploy && f.deployAfterChecks && (
              <>
                <Field
                  label="Gerekli kontroller"
                  hint="Her satıra bir iş (job) ya da kontrol adı, ör. test, lint; “test”, “test (20)” gibi matris işlerini de kapsar. Boşsa commit'teki bütün kontroller."
                >
                  <textarea
                    rows={2}
                    value={f.requiredChecks}
                    onChange={(e) => set('requiredChecks', e.target.value)}
                    placeholder="Bütün kontroller"
                  />
                </Field>
                {gh.data?.checks &&
                  (!gh.data.checks.app || !gh.data.checks.events || gh.data.checks.installations.length > 0) && (
                    <Notice tone="warn">
                      GitHub App kontrolleri henüz okuyamıyor.{' '}
                      {(!gh.data.checks.app || !gh.data.checks.events) &&
                        "GitHub'da uygulamanın izinlerine “Checks: Read” ve “Commit statuses: Read” ekle, “Check run”, “Check suite” ve “Status” olaylarını seç. "}
                      {gh.data.checks.installations.length > 0 &&
                        `Kurulumun yeni izinleri onaylaması gerekiyor (${gh.data.checks.installations.join(', ')}). `}
                      <a href={gh.data.checks.settingsUrl} target="_blank" rel="noreferrer" className="underline">
                        İzinleri aç ↗
                      </a>
                    </Notice>
                  )}
              </>
            )}
          </Section>
          <Section title="Build ve çalıştırma" desc="Build ayarları bir sonraki deploy'da geçerli olur.">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Build türü">
                <select value={f.buildType} onChange={(e) => set('buildType', e.target.value)}>
                  <option value="auto">Otomatik</option>
                  <option value="dockerfile">Dockerfile</option>
                  <option value="node">Node sunucusu</option>
                  <option value="static">Statik site</option>
                </select>
              </Field>
              <Field label="Statik çıktı klasörü" hint="Boşsa dist, build, out, public aranır.">
                <input value={f.outputDir} onChange={(e) => set('outputDir', e.target.value)} />
              </Field>
              {!a.static && (
                <>
                  <Field label="Uygulama portu" hint="Boşsa EXPOSE ya da 3000.">
                    <input
                      value={f.containerPort}
                      onChange={(e) => set('containerPort', e.target.value.replace(/\D/g, ''))}
                    />
                  </Field>
                  <Field label="Bellek sınırı" hint="ör. 256m, 512m, 1g">
                    <input value={f.memory} onChange={(e) => set('memory', e.target.value)} />
                  </Field>
                </>
              )}
            </div>
            {a.static && (
              <p className="text-sm text-muted">Statik site container olmadan çalışır; port ve bellek kullanılmaz.</p>
            )}
          </Section>
          {(a.static || f.buildType === 'static') && (
            <Section
              title="Statik site"
              desc={
                a.site
                  ? `Siteden okunan kurallar: ${a.site.redirects} yönlendirme, ${a.site.headers} başlık kuralı${a.site.has404 ? ', 404.html' : ''}.`
                  : 'Kurallar build çıktısındaki _redirects ve _headers dosyalarından okunur.'
              }
            >
              <Toggle
                checked={f.cleanUrls}
                onChange={(v) => set('cleanUrls', v)}
                label="Temiz adresler"
                hint="/hakkinda adresi hakkinda.html dosyasını açar; .html ile gelen istek uzantısız adrese yönlenir."
              />
              <Field
                label="SPA modu"
                hint="Açıkken bilinmeyen adresler index.html'i açar (React, Vite gibi tek sayfalı uygulamalar)."
              >
                <select value={f.spa} onChange={(e) => set('spa', e.target.value)}>
                  <option value="auto">Otomatik{a.site ? ` (şu an ${a.site.spa ? 'açık' : 'kapalı'})` : ''}</option>
                  <option value="on">Açık</option>
                  <option value="off">Kapalı</option>
                </select>
              </Field>
            </Section>
          )}
          <Section
            id="set-domains"
            title="Alan adları"
            desc="Adresler Deploy'lar sayfasında listelenir. Adres eklemek, yönlendirmek ya da başka bir alan adının altında (ör. example.com/api) yayınlamak Alan adları sayfasından yapılır."
            right={
              <Link to={`/domains?resource=app:${a.slug}`} className={buttonClass('secondary')}>
                Alan adlarında yönet →
              </Link>
            }
          >
            {Object.entries(redirectStatus).some(([, st]) => st && st.state !== 'ok') &&
              Object.entries(redirectStatus)
                .filter(([, st]) => st && st.state !== 'ok')
                .map(([d, st]) => (
                  <Notice key={d} tone="warn">
                    {d}: {st!.state === 'pending' ? 'sertifika bekleniyor' : 'sorun var'} ({st!.message})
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
          <Section id="set-advanced" title="Gelişmiş" desc="Çoğu uygulamada değiştirmek gerekmez.">
            {!a.static && (
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Sağlık kontrolü yolu" hint="Bu yol yanıt verince yeni sürüm yayına alınır.">
                  <input value={f.healthPath} onChange={(e) => set('healthPath', e.target.value)} />
                </Field>
                <Field
                  label="Dağıtım"
                  hint="Tek kopya: önce eski sürüm durur, birkaç saniye kesinti olur. Uygulama içinde zamanlanmış işler çalışıyorsa seç."
                >
                  <select value={f.deployStrategy} onChange={(e) => set('deployStrategy', e.target.value)}>
                    <option value="overlap">Kesintisiz</option>
                    <option value="single">Tek kopya</option>
                  </select>
                </Field>
                <Field
                  label="Bağlantı zaman aşımı (sn)"
                  hint="Hiç veri geçmeyen bir bağlantı (ör. WebSocket) bu süre sonunda kapanır. Boşsa varsayılan (nginx'te 1 saat)."
                >
                  <input
                    value={f.proxyTimeout}
                    onChange={(e) => set('proxyTimeout', e.target.value.replace(/\D/g, ''))}
                    placeholder="varsayılan"
                  />
                </Field>
                <Field
                  label="CPU sınırı (çekirdek)"
                  hint={cpuHint(
                    myQuota,
                    "ör. 0,5, 1, 2. Uygulama, işçiler ve zamanlanmış işler için; bir sonraki deploy'da geçerli olur.",
                  )}
                >
                  <input
                    inputMode="decimal"
                    value={f.cpus}
                    onChange={(e) => set('cpus', e.target.value.replace(/[^\d.,]/g, ''))}
                    placeholder="sınır yok"
                  />
                </Field>
              </div>
            )}
            <Toggle
              checked={f.catchAll}
              onChange={(v) => set('catchAll', v)}
              label="Tanımsız alan adlarını bu uygulamaya yönlendir"
              hint="Bu sunucuda hiçbir siteye ait olmayan adlar bu uygulamaya gelir (Cloudflare for SaaS, wildcard DNS); ana alan adının sertifikası kullanılır. Sunucu başına bir uygulama."
            />
            {a.catchAll && catchAllStatus && catchAllStatus.state !== 'ok' && (
              <Notice tone="warn">
                Tanımsız alan adları: {catchAllStatus.state === 'pending' ? 'bekleniyor' : 'sorun var'} (
                {catchAllStatus.message})
              </Notice>
            )}
          </Section>
        </SettingsStack>
      </div>
      <SaveBar dirty={dirty} busy={busy} error={err} saved={saved} changed={changed} formId={FORM_ID} onReset={reset} />
    </div>
  );
}

function RuntimeLogs({ slug }: { slug: string }) {
  const { data, error, reload } = usePoll(() => api<{ text: string }>(`/apps/${slug}/logs?lines=300`), 5000, [slug]);
  return (
    <Section
      wide
      title="Uygulama logları"
      desc="Son 300 satır, 5 saniyede bir yenilenir."
      right={<Button onClick={reload}>Yenile</Button>}
    >
      <ErrorBox error={error} />
      <LogBox>{data?.text || 'Log yok.'}</LogBox>
    </Section>
  );
}

function Manage({ a }: { a: AppItem; reload: () => void }) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [del, setDel] = useState(false);
  const [confirmText, setConfirmText] = useState('');

  return (
    <SettingsStack>
      <MoveCard kind="app" slug={a.slug} current={a.serverName ?? null} />
      <Section title="Uygulamayı sil" desc="Uygulama, değişkenleri ve deploy geçmişi silinir. Git reposu etkilenmez.">
        <Button variant="danger" onClick={() => setDel(true)} disabled={a.building}>
          Uygulamayı sil
        </Button>
      </Section>
      <Modal open={del} onClose={() => setDel(false)} title={`“${a.name}” silinsin mi?`}>
        <form
          className="space-y-4"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy('delete');
            try {
              await api(`/apps/${a.slug}`, { method: 'DELETE', body: { confirm: confirmText } });
              navigate('/apps');
            } catch (e2) {
              setErr((e2 as Error).message);
            } finally {
              setBusy(null);
            }
          }}
        >
          <Field label={`Onaylamak için kısa adı yaz: ${a.slug}`}>
            <input value={confirmText} onChange={(e) => setConfirmText(e.target.value)} autoFocus />
          </Field>
          <ErrorBox error={err} />
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={() => setDel(false)}>
              Vazgeç
            </Button>
            <Button variant="danger" type="submit" disabled={confirmText !== a.slug} loading={busy === 'delete'}>
              Kalıcı olarak sil
            </Button>
          </div>
        </form>
      </Modal>
    </SettingsStack>
  );
}
