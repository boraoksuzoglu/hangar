// The list of apps, and adding one.

import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { Trans, useTranslation } from 'react-i18next';
import { api, errorText, type Project } from '../../lib/api.ts';
import { formatDate, formatNumber, formatPercent } from '../../i18n/format.ts';
import { useAppState } from '../../lib/app-state.ts';
import { DomainCheck, fullDomain } from '../../components/DomainCheck.tsx';
import { type Picked, SourcePicker, sendPicked } from './AppSource.tsx';
import { BrandLogo, brandGlow, hasBrand } from '../../components/brands.tsx';
import { GroupFilter, GroupTag, matchGroup, type GroupRef } from '../../components/groups/index.ts';
import {
  Button,
  Card,
  EmptyState,
  ErrorBox,
  Field,
  LoadGate,
  Modal,
  Notice,
  ServerPicker,
  StatusBadge,
  StatusPill,
  Toggle,
  usePoll,
  KIND_COLOR,
  KindIcon,
  TelemetryCard,
  splitMem,
  ReadyBadge,
  isReadyApp,
  readyAppPath,
} from '../../components/ui/index.ts';
import { NewServiceForm, TemplateCard, useServiceTemplates } from '../services/NewService.tsx';
import { type ServiceItem, type Template } from '../services/shared.tsx';
import { NewVpnForm } from '../vpn/NewVpn.tsx';
import { vpnPath, type VpnItem } from '../vpn/shared.ts';

export type AppItem = {
  server?: number | null;
  serverName?: string | null;
  group?: GroupRef | null;
  slug: string;
  name: string;
  repoUrl: string;
  branch: string;
  rootDir: string;
  outputDir: string;
  buildType: 'auto' | 'dockerfile' | 'node' | 'php' | 'static';
  containerPort: number | null;
  memory: string;
  healthPath: string;
  domain: string | null;
  url: string | null;
  /** Where the live version listens on its server (127.0.0.1:<port>); null before a deploy or for a static site. */
  localAddress?: string | null;
  /** The two addresses its deploys alternate between (null for a static site). */
  localAddresses?: string[] | null;
  status: string;
  liveDeploymentId: number | null;
  supabaseProject: string | null;
  supabaseSecret: boolean;
  autoDeploy: boolean;
  githubRepo: string | null;
  services?: string[];
  framework?: string | null;
  ownerEmail: string | null;
  createdAt: string;
  memBytes: number | null;
  building: boolean;
  // The live version is a static site served by the proxy (no container).
  static?: boolean;
  site?: { spa: boolean; has404: boolean; redirects: number; headers: number; warnings: number } | null;
  cleanUrls?: boolean;
  spa?: 'auto' | 'on' | 'off';
  redirectDomains?: string[];
  // Host names no other site serves on its server go to this app.
  catchAll?: boolean;
  // Push deploys: only with a changed file under these (effective: the default when empty).
  watchPaths?: string[];
  effectiveWatchPaths?: string[];
  // Seconds the proxy waits for data on the app's own domain (null: default).
  proxyTimeout?: number | null;
  deployStrategy?: 'overlap' | 'single';
  releaseCommand?: string;
  // Paths whose content every deploy keeps.
  folders?: string[];
  // On its way to another server (stopped: down meanwhile).
  moving?: { to: string; stopped: boolean } | null;
  // Secret files changed since the live version was deployed.
  secretFilesPending?: boolean;
  // CPU limit in cores (container, workers, cron jobs); null = none.
  cpus?: number | null;
};

// restoring: brought back by disaster recovery and not built yet (held in rehearsal mode).
type KnownStatus = 'new' | 'building' | 'live' | 'failed' | 'stopped' | 'restoring';
const STATUS: Record<KnownStatus, { color: string; pulse?: boolean }> = {
  new: { color: 'var(--idle)' },
  building: { color: 'var(--warn)', pulse: true },
  live: { color: 'var(--ok)' },
  failed: { color: 'var(--bad)' },
  stopped: { color: 'var(--idle)' },
  restoring: { color: 'var(--warn)' },
};
const isKnownStatus = (s: string): s is KnownStatus => Object.hasOwn(STATUS, s);
export function AppStatus({ status }: { status: string }) {
  const { t } = useTranslation('apps');
  if (!isKnownStatus(status)) return <StatusPill color="var(--idle)">{status}</StatusPill>;
  const s = STATUS[status];
  return (
    <StatusPill color={s.color} pulse={s.pulse}>
      {t(`status.${status}`)}
    </StatusPill>
  );
}

type GithubStatus =
  | { connected: false }
  | {
      connected: true;
      app: { name: string; slug: string; owner: string; url: string };
      installUrl: string;
      installations: { id: number; account: string }[];
      error: string;
    };
type Repo = { fullName: string; private: boolean; defaultBranch: string; installationId: number };

function GithubCard() {
  const { t } = useTranslation('apps');
  const { state } = useAppState();
  const [params, setParams] = useSearchParams();
  const { data, reload } = usePoll(() => api<GithubStatus>('/github/status'), 0);
  const [org, setOrg] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(params.get('github_error'));
  useEffect(() => {
    if (params.get('github') || params.get('github_error')) {
      setParams({}, { replace: true });
      reload();
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (!data) return null;
  const isAdmin = state.user?.role === 'admin';
  if (!data.connected) {
    if (!isAdmin) return null;
    const connect = async () => {
      setBusy(true);
      setErr(null);
      try {
        const m = await api<{ action: string; manifest: string }>('/github/manifest', {
          method: 'POST',
          body: { org },
        });
        // GitHub's manifest flow needs a top-level form POST.
        const form = document.createElement('form');
        form.method = 'post';
        form.action = m.action;
        const input = document.createElement('input');
        input.type = 'hidden';
        input.name = 'manifest';
        input.value = m.manifest;
        form.appendChild(input);
        document.body.appendChild(form);
        form.submit();
      } catch (e) {
        setErr(errorText(e));
        setBusy(false);
      }
    };
    return (
      <Card className="space-y-3 p-5">
        <div>
          <div className="font-medium">{t('github.connect')}</div>
          <div className="text-sm text-muted">{t('github.connectDesc')}</div>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <div className="w-64">
            <Field label={t('github.org')}>
              <input
                value={org}
                onChange={(e) => setOrg(e.target.value.trim())}
                placeholder={t('github.orgPlaceholder')}
              />
            </Field>
          </div>
          <Button variant="primary" onClick={connect} loading={busy}>
            {t('github.connect')}
          </Button>
        </div>
        <ErrorBox error={err} />
      </Card>
    );
  }
  return (
    <Card className="flex flex-wrap items-center justify-between gap-3 p-4">
      <div className="text-sm">
        <span className="font-medium">{t('github.connected')}</span>{' '}
        <span className="text-muted">
          · {data.app.name}
          {data.installations.length
            ? ` · ${data.installations.map((i) => i.account).join(', ')}`
            : ` · ${t('github.notInstalled')}`}
        </span>
        {data.error && <div className="text-xs text-[var(--bad)]">{data.error}</div>}
      </div>
      <a href={data.installUrl} className="text-sm text-[var(--accent-text)] hover:underline">
        {data.installations.length ? t('github.editAccess') : t('github.install')}
      </a>
    </Card>
  );
}

export const repoLabel = (url: string) => url.replace(/^https:\/\/(www\.)?github\.com\//, '').replace(/\.git$/, '');

export function AppsPage() {
  const { t } = useTranslation(['apps', 'common', 'vpn']);
  const admin = useAppState().state.user?.role === 'admin';
  const [newParams, setNewParams] = useSearchParams();
  // ?new=1: the chooser; ?new=own: own code; ?new=<template>: that ready-made app.
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    const v = newParams.get('new');
    if (!v) return;
    setOpen(v);
    setNewParams({}, { replace: true });
  }, [newParams, setNewParams]);
  const { data, error, reload } = usePoll(() => api<{ apps: AppItem[] }>('/apps'), 5000);
  // Ready-made web apps (Umami, Plausible, Uptime Kuma…) are template services.
  const svc = usePoll(() => api<{ services: ServiceItem[] }>('/services'), 5000);
  const upd = usePoll(() => api<{ apps: Record<string, { image: string }[]> }>('/app-updates'), 0);
  // WireGuard is for admins, and in no group.
  const vpn = usePoll(async () => (admin ? (await api<{ vpns: VpnItem[] }>('/vpns')).vpns : []), 5000, [admin]);
  const vpns = vpn.data ?? [];
  const [group, setGroup] = useState('');
  const own = data?.apps ?? [];
  const ready = (svc.data?.services ?? []).filter(isReadyApp);
  const all: { group?: GroupRef | null }[] = [...own, ...ready];
  const apps = own.filter((a) => matchGroup(a, group));
  const readyShown = ready.filter((s) => matchGroup(s, group));
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-4xl font-light tracking-tight">{t('list.title')}</h1>
          <p className="text-sm text-muted">{t('list.desc')}</p>
        </div>
        <Button variant="primary" onClick={() => setOpen('1')}>
          {t('list.new')}
        </Button>
      </div>
      <GithubCard />
      {all.length > 0 && (
        <GroupFilter items={all} value={group} onChange={setGroup} onGroupsChange={() => (reload(), svc.reload())} />
      )}
      {data && svc.data ? (
        <ErrorBox error={error ?? svc.error} />
      ) : (
        <LoadGate error={error ?? svc.error} onRetry={() => (reload(), svc.reload())} variant="cards" />
      )}
      {data && svc.data && vpn.data && all.length + vpns.length === 0 && (
        <EmptyState
          icon={<KindIcon kind="app" size={20} />}
          title={t('list.empty')}
          description={t('list.emptyHint')}
          action={{ label: t('list.new'), onClick: () => setOpen('1') }}
        />
      )}
      {group && all.length > 0 && apps.length + readyShown.length === 0 && (
        <EmptyState
          size="compact"
          icon="search"
          title={t('list.emptyGroup')}
          action={{ label: t('common:actions.showAll'), onClick: () => setGroup('') }}
        />
      )}
      {/* Own apps first, then ready-made ones. */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {apps.map((a) => (
          <Link key={a.slug} to={`/apps/${a.slug}`}>
            <TelemetryCard
              color={brandGlow(a.framework, KIND_COLOR.app)}
              icon={hasBrand(a.framework) ? <BrandLogo id={a.framework} size={18} /> : <KindIcon kind="app" />}
              title={a.name}
              subtitle={a.domain ?? a.url ?? '—'}
              status={<AppStatus status={a.building ? 'building' : a.status} />}
              badge={<GroupTag group={a.group} />}
              value={a.static ? '0' : splitMem(a.memBytes)[0]}
              unit={a.static ? t('common:units.mb') : splitMem(a.memBytes)[1]}
              label={a.static ? t('card.memoryStatic') : t('common:fields.memory')}
              meta={
                <>
                  <div className="truncate">{a.repoUrl ? repoLabel(a.repoUrl) : t('uploadedCode')}</div>
                  {a.repoUrl && (
                    <div>
                      {a.branch}
                      {a.githubRepo && a.autoDeploy ? ` · ${t('card.onPush')}` : ''}
                    </div>
                  )}
                  {a.serverName && <div>{t('card.server', { name: a.serverName })}</div>}
                  {upd.data?.apps[a.slug] && (
                    <div className="text-[var(--warn-text)]">{t('card.baseImageUpdated')}</div>
                  )}
                </>
              }
            />
          </Link>
        ))}
        {readyShown.map((s) => (
          <Link key={s.slug} to={readyAppPath(s.slug)}>
            <TelemetryCard
              color={brandGlow(s.template, KIND_COLOR.app)}
              icon={<BrandLogo id={s.template} size={18} />}
              title={s.name}
              subtitle={s.domain ?? s.url ?? '—'}
              status={<StatusBadge status={s.status} />}
              badge={
                <>
                  <ReadyBadge />
                  <GroupTag group={s.group} />
                </>
              }
              value={splitMem(s.memBytes)[0]}
              unit={splitMem(s.memBytes)[1]}
              label={t('common:fields.memory')}
              meta={
                <>
                  <div className="truncate">{s.templateName}</div>
                  {s.serverName && <div>{t('card.server', { name: s.serverName })}</div>}
                  {s.lastBackupAt !== undefined && (
                    <div>
                      {s.lastBackupAt
                        ? t('card.backup', { date: formatDate(s.lastBackupAt, 'date') })
                        : t('card.noBackup')}
                    </div>
                  )}
                </>
              }
            />
          </Link>
        ))}
        {!group &&
          vpns.map((v) => (
            <Link key={v.id} to={vpnPath(v.id)}>
              <TelemetryCard
                color={brandGlow('wireguard', KIND_COLOR.app)}
                icon={<BrandLogo id="wireguard" size={18} />}
                title="WireGuard"
                subtitle="VPN"
                status={
                  <StatusBadge status={v.state === 'ready' ? 'stopped' : v.state === 'stopped' ? 'error' : 'running'} />
                }
                badge={<ReadyBadge />}
                value={formatNumber(v.online)}
                label={t('vpn:card.online')}
                meta={
                  <>
                    <div>{t('vpn:card.devices', { count: v.devices })}</div>
                    {v.serverName && <div>{t('card.server', { name: v.serverName })}</div>}
                  </>
                }
              />
            </Link>
          ))}
      </div>
      <NewAppModal open={open} onClose={() => setOpen(null)} />
    </div>
  );
}

// Accents are dropped (NFD, then the combining marks removed); the dotted
// capital I lower-cases to i plus a combining dot, and the dotless i (U+0131)
// is read as i.
const slugify = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0131/g, 'i')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .replace(/-+$/, '')
    .slice(0, 32);

/**
 * "New app": first own code (Git repo or upload) or a ready-made app
 * (a web-app template: Umami, Plausible, Uptime Kuma…), then that form.
 * open: '1' the chooser, 'own' own code, 'wireguard' the VPN, a template id that template.
 */
function NewAppModal({ open, onClose }: { open: string | null; onClose: () => void }) {
  const { t } = useTranslation(['apps', 'vpn']);
  const admin = useAppState().state.user?.role === 'admin';
  const tpls = useServiceTemplates();
  const readyTemplates = (tpls.data?.templates ?? []).filter(isReadyApp);
  const [step, setStep] = useState<'choose' | 'own' | 'vpn' | Template>('choose');
  useEffect(() => {
    if (!open) return;
    if (open === 'own' || open === 'git' || open === 'upload') setStep('own');
    else if (open === '1') setStep('choose');
    else if (open === 'wireguard' && admin) setStep('vpn');
    else if (tpls.data) setStep(readyTemplates.find((tpl) => tpl.id === open) ?? 'choose');
  }, [open, tpls.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const close = () => {
    setStep('choose');
    onClose();
  };
  const back = () => setStep('choose');
  const title =
    step === 'choose'
      ? t('newApp.title')
      : step === 'own'
        ? t('newApp.ownTitle')
        : t('newApp.templateTitle', { name: step === 'vpn' ? 'WireGuard' : step.name });
  return (
    <Modal open={!!open} onClose={close} title={title}>
      {step === 'own' ? (
        <OwnCodeForm initialMode={open === 'upload' ? 'upload' : 'git'} onClose={close} onBack={back} />
      ) : step === 'vpn' ? (
        <NewVpnForm onBack={back} onClose={close} />
      ) : step !== 'choose' ? (
        <NewServiceForm key={step.id} tpl={step} onBack={back} onCreated={close} />
      ) : (
        <div className="space-y-5">
          <button
            type="button"
            onClick={() => setStep('own')}
            className="group flex w-full items-center gap-3.5 rounded-inner border border-[var(--line)] bg-surface-0 p-4 text-left transition hover:border-[var(--line-strong)] hover:bg-surface-2"
          >
            <span
              className="grid h-10 w-10 shrink-0 place-items-center rounded-tile bg-surface-2 transition group-hover:scale-105"
              style={{ color: KIND_COLOR.app }}
            >
              <KindIcon kind="app" size={20} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block font-medium">{t('newApp.own')}</span>
              <span className="block text-xs text-muted">{t('newApp.ownDesc')}</span>
            </span>
            <span className="text-muted transition group-hover:translate-x-0.5 group-hover:text-strong">→</span>
          </button>
          <div className="space-y-2">
            <div className="text-xs font-medium text-muted">{t('newApp.readyHeading')}</div>
            {!tpls.data ? (
              <LoadGate error={tpls.error} onRetry={tpls.reload} variant="section" />
            ) : (
              <div className="grid gap-2 sm:grid-cols-2">
                {readyTemplates.map((tpl) => (
                  <TemplateCard key={tpl.id} t={tpl} onPick={setStep} />
                ))}
                {admin && (
                  <TemplateCard
                    t={{ id: 'wireguard', name: 'WireGuard', description: t('vpn:description') }}
                    onPick={() => setStep('vpn')}
                  />
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}

/** Own code: a Git repo or uploaded files; creates the app, sends the code and opens its page. */
// The host and the path of an address field ("example.com/api" -> "example.com", "/api/").
const hostOf = (v: string) =>
  v
    .replace(/^https?:\/\//i, '')
    .split('/')[0]
    .toLowerCase();
const pathOf = (v: string) => {
  const rest = v
    .replace(/^https?:\/\//i, '')
    .split('/')
    .slice(1)
    .join('/')
    .replace(/\/+$/, '');
  return rest ? `/${rest}/` : '';
};

function OwnCodeForm({
  initialMode,
  onClose,
  onBack,
}: {
  initialMode: 'git' | 'upload';
  onClose: () => void;
  onBack: () => void;
}) {
  const { t } = useTranslation(['apps', 'common']);
  const { state } = useAppState();
  const navigate = useNavigate();
  const projects = usePoll(() => api<{ projects: Project[] }>('/projects'), 0);
  const gh = usePoll(() => api<{ repos: Repo[] }>('/github/repos').catch(() => ({ repos: [] as Repo[] })), 0);
  const [manual, setManual] = useState(false);
  const [mode, setMode] = useState<'git' | 'upload'>(initialMode);
  const [picked, setPicked] = useState<Picked>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [branches, setBranches] = useState<string[]>([]);
  const [repoUrl, setRepoUrl] = useState('');
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [branch, setBranch] = useState('main');
  const [rootDir, setRootDir] = useState('');
  const [domain, setDomain] = useState('');
  const [supabaseProject, setSupabaseProject] = useState('');
  const [server, setServer] = useState('');
  const [advanced, setAdvanced] = useState(false);
  const [buildType, setBuildType] = useState('auto');
  const [containerPort, setContainerPort] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fromRepo =
    mode === 'upload'
      ? picked?.kind === 'folder'
        ? picked.name
        : picked?.kind === 'archive'
          ? picked.file.name.replace(/\.(zip|tgz|tar\.gz)$/, '')
          : ''
      : repoUrl
        ? (repoLabel(repoUrl).split('/').pop() ?? '')
        : '';
  const effectiveName = name || fromRepo;
  const effectiveSlug = slugTouched ? slug : slugify(effectiveName);
  const suggested = state.domainSuffix && effectiveSlug ? `${effectiveSlug}.${state.domainSuffix}` : '';

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ app: AppItem }>('/apps', {
        method: 'POST',
        body: {
          name: effectiveName,
          slug: effectiveSlug,
          repoUrl: mode === 'git' ? repoUrl : '',
          branch,
          rootDir,
          domain: domain || suggested,
          supabaseProject,
          server,
          buildType,
          containerPort: containerPort ? Number(containerPort) : null,
        },
      });
      if (mode === 'upload' && picked) {
        setProgress(0);
        await sendPicked(r.app.slug, picked, true, setProgress);
      }
      onClose();
      navigate(`/apps/${r.app.slug}`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="space-y-4" onSubmit={submit}>
      <div className="flex gap-1 rounded-control border border-line p-1 text-sm">
        {(['git', 'upload'] as const).map((m) => (
          <button
            key={m}
            type="button"
            onClick={() => setMode(m)}
            className={`flex-1 rounded-control-sm px-3 py-1.5 ${mode === m ? 'bg-tab text-tab-ink' : 'text-muted hover:text-strong'}`}
          >
            {m === 'git' ? t('form.fromGit') : t('form.upload')}
          </button>
        ))}
      </div>
      {mode === 'upload' ? (
        <div className="space-y-3">
          <Field label={t('form.source')} hint={t('form.sourceHint')}>
            <SourcePicker value={picked} onChange={setPicked} />
          </Field>
        </div>
      ) : gh.data && gh.data.repos.length > 0 && !manual ? (
        <Field
          label={t('form.githubRepo')}
          hint={
            <button type="button" className="underline" onClick={() => setManual(true)}>
              {t('form.notListed')}
            </button>
          }
        >
          <select
            value={repoLabel(repoUrl)}
            required
            onChange={async (e) => {
              const r = gh.data!.repos.find((x) => x.fullName === e.target.value);
              setRepoUrl(r ? `https://github.com/${r.fullName}` : '');
              setBranch(r?.defaultBranch ?? 'main');
              setBranches([]);
              if (r) {
                const b = await api<{ branches: string[] }>(
                  `/github/branches?installation=${r.installationId}&repo=${encodeURIComponent(r.fullName)}`,
                ).catch(() => ({ branches: [] }));
                setBranches(b.branches);
              }
            }}
          >
            <option value="">{t('common:actions.select')}</option>
            {gh.data.repos.map((r) => (
              <option key={r.fullName} value={r.fullName}>
                {r.fullName}
                {r.private ? ` · ${t('form.private')}` : ''}
              </option>
            ))}
          </select>
        </Field>
      ) : (
        <Field label={t('build.gitRepo')} hint={t('form.gitRepoHint')}>
          <input
            value={repoUrl}
            onChange={(e) => setRepoUrl(e.target.value.trim())}
            placeholder={t('form.gitRepoPlaceholder')}
            required
            autoFocus
          />
        </Field>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t('common:fields.name')}>
          <input value={effectiveName} onChange={(e) => setName(e.target.value)} required />
        </Field>
        <Field label={t('common:fields.shortName')}>
          <input
            value={effectiveSlug}
            onChange={(e) => {
              setSlugTouched(true);
              setSlug(e.target.value.toLowerCase());
            }}
            pattern="[a-z][a-z0-9\-]{1,30}[a-z0-9]"
            required
          />
        </Field>
        {mode === 'git' && (
          <Field label={t('build.branch')} hint={repoUrl.includes('github.com') ? t('form.branchHint') : undefined}>
            {branches.length ? (
              <select value={branch} onChange={(e) => setBranch(e.target.value)}>
                {branches.map((b) => (
                  <option key={b}>{b}</option>
                ))}
              </select>
            ) : (
              <input value={branch} onChange={(e) => setBranch(e.target.value.trim())} required />
            )}
          </Field>
        )}
        <Field label={t('build.rootDir')} hint={t('form.rootDirHint')}>
          <input value={rootDir} onChange={(e) => setRootDir(e.target.value.trim())} placeholder="apps/web" />
        </Field>
      </div>
      <Field label={t('common:fields.address')} hint={t('form.addressHint')}>
        <input
          value={domain}
          onChange={(e) => setDomain(e.target.value.trim())}
          placeholder={suggested || 'app.example.com'}
        />
      </Field>
      {/* With a path the app gets no main domain: it serves that path of the host (a path route). */}
      {pathOf(domain) && (
        <Notice>
          <Trans
            t={t}
            i18nKey="form.pathNotice"
            values={{ path: `${fullDomain(hostOf(domain), state.domainSuffix)}${pathOf(domain)}` }}
            components={{ code: <code /> }}
          />
        </Notice>
      )}
      <DomainCheck domain={fullDomain(hostOf(domain), state.domainSuffix, suggested)} server={server} />
      <ServerPicker value={server} onChange={setServer} hint={t('form.serverHint')} />
      <Field label={t('form.supabase')} hint={t('form.supabaseHint')}>
        <select value={supabaseProject} onChange={(e) => setSupabaseProject(e.target.value)}>
          <option value="">{t('form.supabaseNone')}</option>
          {projects.data?.projects.map((p) => (
            <option key={p.slug} value={p.slug}>
              {p.name} ({p.slug})
            </option>
          ))}
        </select>
      </Field>
      <Toggle checked={advanced} onChange={setAdvanced} label={t('form.advanced')} />
      {advanced && (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t('build.buildType')}>
            <select value={buildType} onChange={(e) => setBuildType(e.target.value)}>
              <BuildTypeOptions />
            </select>
          </Field>
          <Field label={t('build.port')} hint={t('build.portHint')}>
            <input
              value={containerPort}
              onChange={(e) => setContainerPort(e.target.value.replace(/\D/g, ''))}
              placeholder="3000"
            />
          </Field>
        </div>
      )}
      <Notice>
        <Trans t={t} i18nKey="form.buildNotice" components={{ code: <code /> }} />
      </Notice>
      <ErrorBox error={error} />
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" className="mr-auto" onClick={onBack}>
          {t('form.back')}
        </Button>
        <Button type="button" onClick={onClose}>
          {t('common:actions.cancel')}
        </Button>
        {progress !== null && (
          <span className="self-center text-xs text-muted">
            {t('uploading', { percent: formatPercent(progress / 100) })}
          </span>
        )}
        <Button variant="primary" type="submit" loading={busy}>
          {t('form.submit')}
        </Button>
      </div>
    </form>
  );
}

/** The build types, as <option>s (the new-app form and the app's settings). */
export function BuildTypeOptions() {
  const { t } = useTranslation('apps');
  return (
    <>
      <option value="auto">{t('build.types.auto')}</option>
      <option value="dockerfile">{t('build.types.dockerfile')}</option>
      <option value="node">{t('build.types.node')}</option>
      <option value="php">{t('build.types.php')}</option>
      <option value="static">{t('build.types.static')}</option>
    </>
  );
}
