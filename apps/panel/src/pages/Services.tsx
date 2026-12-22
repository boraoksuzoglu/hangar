import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { FailoverCard } from '../Failover.tsx';
import { MoveCard } from '../MoveCard.tsx';
import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import { api, errorText, fmtBytes, fmtMem } from '../api.ts';
import { formatDate, formatMb, formatNumber } from '../i18n/format.ts';
import { useAppState } from '../App.tsx';
import { DomainCheck, fullDomain } from '../DomainCheck.tsx';
import { BrandLogo, brandGlow } from '../brands.tsx';
import { SizePicker, useServiceTexts, type Sizing } from '../ServiceSize.tsx';
import { cpuHint, useMyQuota } from '../Quota.tsx';
import { AddressesSection } from './Addresses.tsx';
import { GroupFilter, GroupPicker, GroupTag, matchGroup, type GroupRef } from '../Groups.tsx';
import {
  Button,
  CopyField,
  EmptyState,
  ErrorBox,
  Field,
  KindIcon,
  LoadGate,
  LogBox,
  Modal,
  Notice,
  ServerPicker,
  SettingsSection,
  SettingsStack,
  SideNavLayout,
  Spinner,
  StatusBadge,
  Toggle,
  usePoll,
  KIND_COLOR,
  TelemetryCard,
  splitMem,
  isReadyApp,
  readyAppPath,
  servicePath,
  type SideNavGroup,
  RunActions,
} from '../ui.tsx';

// category "app": a ready-made web app (shown under Apps); anything
// else (database, queue, cache, storage…): a service (under Services).
export type Template = Sizing & {
  id: string;
  name: string;
  category: string;
  description: string;
  tcp?: { port: number };
  web?: { port: number };
  memory: string;
  firstRun?: string;
};

export type ServiceItem = {
  group?: GroupRef | null;
  serverName?: string | null;
  slug: string;
  name: string;
  template: string;
  templateName: string;
  category: string;
  domain: string | null;
  url: string | null;
  port: number;
  public: boolean;
  status: string;
  statusMessage: string;
  statusTone?: 'warn' | 'info'; // 'warn': the status text reports a warning or a failed job
  busy: boolean;
  ownerEmail: string | null;
  createdAt: string;
  memBytes: number | null;
  env: string[];
  firstRun: string | null;
  lastBackupAt?: string | null;
  cpus?: number | null; // CPU limit (cores) of each container; null = none
};

type Detail = {
  service: ServiceItem;
  containers: { service: string; state: string; health: string; status: string; memBytes: number | null }[];
  domainStatus: { state: string; message: string } | null;
  linkedApps: { slug: string; name: string }[];
  // size null: made before sizes (its own settings); memory: the main container's limit.
  size?: { size: string | null; mode: string | null; memory: string | null };
  publicHost: string;
  serverLabel: string | null;
};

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

const busyStates = ['creating', 'starting', 'stopping', 'deleting', 'restoring'];

// Title and text on the left, the content in a card on the right; `wide`
// (tables, logs): the title on top, the content at full width. The id is
// what the side navigation scrolls to.
function Section({
  title,
  desc,
  children,
  right,
  wide = false,
  id,
}: {
  title: string;
  desc?: ReactNode;
  children: ReactNode;
  right?: ReactNode;
  wide?: boolean;
  id: string;
}) {
  return (
    <SettingsSection id={id} title={title} desc={desc} aside={right} wide={wide}>
      {children}
    </SettingsSection>
  );
}

export function ServicesPage() {
  const { t } = useTranslation(['services', 'common']);
  const { state } = useAppState();
  const { data, error, reload } = usePoll(() => api<{ services: ServiceItem[] }>('/services'), 5000);
  const [newParams, setNewParams] = useSearchParams();
  const navigate = useNavigate();
  // ?new=1 opens the picker, ?new=<template> that template's form.
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    const v = newParams.get('new');
    if (!v) return;
    setOpen(v);
    setNewParams({}, { replace: true });
  }, [newParams, setNewParams]);
  const [group, setGroup] = useState('');
  // Ready-made web apps are listed with the apps.
  const all = (data?.services ?? []).filter((s) => !isReadyApp(s));
  const shown = all.filter((s) => matchGroup(s, group));
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-4xl font-light tracking-tight">{t('list.title')}</h1>
          <p className="max-w-2xl text-sm text-muted">{t('list.desc')}</p>
        </div>
        <Button variant="primary" onClick={() => setOpen('1')}>
          {t('list.new')}
        </Button>
      </div>
      {all.length > 0 && <GroupFilter items={all} value={group} onChange={setGroup} onGroupsChange={reload} />}
      {data && <ErrorBox error={error} />}
      {!data ? (
        <LoadGate error={error} onRetry={reload} variant="cards" />
      ) : all.length === 0 ? (
        <EmptyState
          icon={<KindIcon kind="service" size={20} />}
          title={t('list.empty')}
          description={t('list.emptyHint')}
          action={{ label: t('list.new'), onClick: () => setOpen('1') }}
        />
      ) : shown.length === 0 ? (
        <EmptyState
          size="compact"
          icon="search"
          title={t('list.emptyGroup')}
          action={{ label: t('common:actions.showAll'), onClick: () => setGroup('') }}
        />
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {shown.map((s) => (
            <Link key={s.slug} to={`/services/${s.slug}`}>
              <TelemetryCard
                color={brandGlow(s.template, KIND_COLOR.service)}
                icon={<BrandLogo id={s.template} size={18} />}
                title={s.name}
                subtitle={`${s.domain ?? `${s.templateName} · ${s.slug}`}${s.serverName ? ` · ${s.serverName}` : ''}`}
                status={<StatusBadge status={s.status} />}
                badge={
                  <>
                    <GroupTag group={s.group} />
                    {s.public && (
                      <span className="rounded-pill bg-[var(--warn)]/15 px-2 py-1 text-[11px] text-[var(--warn)]">
                        {t('list.publicPort')}
                      </span>
                    )}
                  </>
                }
                value={splitMem(s.memBytes)[0]}
                unit={splitMem(s.memBytes)[1]}
                label={t('common:fields.memory')}
                meta={
                  <>
                    {s.lastBackupAt !== undefined && (
                      <div>
                        {s.lastBackupAt
                          ? t('list.lastBackup', { date: formatDate(s.lastBackupAt, 'date') })
                          : t('list.noBackup')}
                      </div>
                    )}
                    {state.user?.role === 'admin' && s.ownerEmail && <div className="truncate">{s.ownerEmail}</div>}
                  </>
                }
              />
            </Link>
          ))}
        </div>
      )}
      <NewService
        open={open}
        onClose={() => setOpen(null)}
        onCreated={reload}
        onReadyApp={(id) => navigate(`/apps?new=${encodeURIComponent(id)}`, { replace: true })}
      />
    </div>
  );
}

export function useServiceTemplates() {
  return usePoll(() => api<{ templates: Template[] }>('/service-templates'), 0);
}

/** A template to pick: brand logo, name, one line. */
export function TemplateCard({ t, onPick }: { t: Template; onPick: (t: Template) => void }) {
  const texts = useServiceTexts();
  return (
    <button
      type="button"
      onClick={() => onPick(t)}
      className="group flex h-full flex-col items-stretch justify-start rounded-inner border border-[var(--line)] bg-surface-0 p-3.5 text-left text-sm transition hover:border-[var(--line-strong)] hover:bg-surface-2"
    >
      <div className="flex items-center gap-2.5 font-medium">
        <span className="grid h-8 w-8 place-items-center rounded-tile bg-surface-2 transition group-hover:scale-105">
          <BrandLogo id={t.id} size={18} />
        </span>
        {t.name}
      </div>
      <div className="mt-1 text-xs text-muted">{texts.description(t.id, t.description)}</div>
    </button>
  );
}

/** New service: infrastructure templates only (ready-made apps are made from "New app"). */
function NewService({
  open,
  onClose,
  onCreated,
  onReadyApp,
}: {
  open: string | null;
  onClose: () => void;
  onCreated: () => void;
  onReadyApp: (id: string) => void;
}) {
  const { t } = useTranslation('services');
  const { data, error, reload } = useServiceTemplates();
  const [tpl, setTpl] = useState<Template | null>(null);
  useEffect(() => {
    if (!open || !data) return;
    const picked = data.templates.find((x) => x.id === open);
    if (picked && isReadyApp(picked)) {
      onClose();
      onReadyApp(picked.id);
    } else setTpl(picked ?? null);
  }, [open, data]); // eslint-disable-line react-hooks/exhaustive-deps
  const close = () => {
    setTpl(null);
    onClose();
  };
  return (
    <Modal open={!!open} onClose={close} title={tpl ? t('new.titleTemplate', { name: tpl.name }) : t('new.title')}>
      {tpl ? (
        <NewServiceForm key={tpl.id} tpl={tpl} onBack={() => setTpl(null)} onCreated={() => (onCreated(), close())} />
      ) : !data ? (
        <LoadGate error={error} onRetry={reload} variant="section" />
      ) : (
        <div className="grid gap-2 sm:grid-cols-2">
          {data.templates
            .filter((x) => !isReadyApp(x))
            .map((x) => (
              <TemplateCard key={x.id} t={x} onPick={setTpl} />
            ))}
        </div>
      )}
    </Modal>
  );
}

const defaultSlug = (t: Template) => (t.id === 'uptime-kuma' ? 'uptime' : t.id === 'postgres' ? 'db' : t.id);

/** Name, short name, domain (web templates), size, server; creates the service and opens its page. */
export function NewServiceForm({
  tpl,
  onBack,
  onCreated,
}: {
  tpl: Template;
  onBack: () => void;
  onCreated?: () => void;
}) {
  const { t } = useTranslation(['services', 'common']);
  const texts = useServiceTexts();
  const navigate = useNavigate();
  const { state } = useAppState();
  const [name, setName] = useState(tpl.name);
  const [slug, setSlug] = useState(defaultSlug(tpl));
  const [domain, setDomain] = useState('');
  const [server, setServer] = useState('');
  const [size, setSize] = useState(tpl.defaultSize ?? '');
  const [mode, setMode] = useState(tpl.defaultMode ?? '');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const suffix = state.domainSuffix;
  // Services with a connection are linked to apps by their short name.
  const linkable = !isReadyApp(tpl) && !!tpl.tcp;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api('/services', {
        method: 'POST',
        body: {
          template: tpl.id,
          name,
          slug,
          domain,
          server,
          ...(tpl.sizes ? { size } : {}),
          ...(tpl.modes ? { mode } : {}),
        },
      });
      onCreated?.();
      navigate(servicePath({ slug, category: tpl.category }));
    } catch (e2) {
      setErr(errorText(e2));
    } finally {
      setBusy(false);
    }
  };
  const example = `${slug || t('new.slugExample')}.${suffix}`;
  return (
    <form className="space-y-4" onSubmit={submit}>
      <p className="text-sm text-muted">{texts.description(tpl.id, tpl.description)}</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t('common:fields.name')}>
          <input value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field
          label={t('common:fields.shortName')}
          hint={linkable ? t('new.slugHint', { name: `hangar-svc-${slug || '…'}` }) : undefined}
        >
          <input value={slug} onChange={(e) => setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))} />
        </Field>
      </div>
      {tpl.web && (
        <>
          <Field label={t('common:fields.domain')} hint={suffix ? t('new.domainHint', { domain: example }) : undefined}>
            <input
              value={domain}
              onChange={(e) => setDomain(e.target.value.toLowerCase().trim())}
              placeholder={suffix ? example : 'stats.example.com'}
            />
          </Field>
          <DomainCheck domain={fullDomain(domain, suffix, slug && suffix ? `${slug}.${suffix}` : '')} server={server} />
        </>
      )}
      {tpl.sizes && (
        <Field label={t('common:fields.memory')} hint={t('new.memoryHint')} group>
          <SizePicker t={tpl} size={size} mode={mode} onSize={setSize} onMode={setMode} />
        </Field>
      )}
      <ServerPicker value={server} onChange={setServer} hint={linkable ? t('new.serverHint') : undefined} />
      {linkable && <Notice>{t('new.privateNotice')}</Notice>}
      {tpl.firstRun && <Notice tone="warn">{texts.firstRun(tpl.id, tpl.firstRun)}</Notice>}
      <ErrorBox error={err} />
      <div className="flex justify-between gap-2">
        <Button type="button" variant="ghost" onClick={onBack}>
          ← {t('common:actions.back')}
        </Button>
        <Button variant="primary" type="submit" loading={busy}>
          {t('common:actions.create')}
        </Button>
      </div>
    </form>
  );
}

/**
 * A service's page. A ready-made web app (Umami…) uses the same page under
 * /apps/ready/<slug>, worded as an app; each kind's old address redirects to
 * its own one.
 */
export function ServiceDetailPage() {
  const { t } = useTranslation(['services', 'common', 'failover']);
  const texts = useServiceTexts();
  const { slug = '' } = useParams();
  const { pathname } = useLocation();
  const { data, error, reload } = usePoll(() => api<Detail>(`/services/${slug}`), 4000, [slug]);
  if (!data || data.service.slug !== slug) return <LoadGate error={error} onRetry={reload} />;
  const s = data.service;
  const ready = isReadyApp(s);
  const home = ready ? readyAppPath(s.slug) : `/services/${s.slug}`;
  if (pathname !== home) return <Navigate to={home} replace />;
  // One page: the side navigation scrolls to its sections (listed once they are on the page).
  const nav: SideNavGroup[] = [
    {
      label: t(ready ? 'common:kinds.app' : 'common:kinds.service'),
      items: [
        { label: t(ready ? 'login.title' : 'connection.title'), anchor: 'svc-connection' },
        { label: t('nav.addresses'), anchor: 'svc-addresses' },
        { label: t('common:kinds.backups'), anchor: 'svc-backups' },
      ],
    },
    { label: t('nav.monitoring'), items: [{ label: t('containers.title'), anchor: 'svc-containers' }] },
    {
      label: t('nav.configuration'),
      items: [
        { label: t('size.title'), anchor: 'svc-size' },
        { label: t('common:fields.domain'), anchor: 'svc-domain' },
        { label: t('failover:app.title'), anchor: 'svc-failover' },
        { label: t('nav.move'), anchor: 'svc-move' },
        { label: t('common:actions.delete'), anchor: 'svc-delete' },
      ],
    },
  ];
  return (
    <div className="space-y-6">
      <div>
        <Link to={ready ? '/apps' : '/services'} className="text-sm text-muted hover:underline">
          ← {t(ready ? 'common:kinds.apps' : 'common:kinds.services')}
        </Link>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <span className="grid h-12 w-12 place-items-center rounded-tile border border-[var(--line)] bg-surface-2">
            <BrandLogo id={s.template} size={26} />
          </span>
          <h1 className="text-4xl font-light tracking-tight">{s.name}</h1>
          <StatusBadge status={s.status} />
          <GroupPicker type="service" slug={s.slug} group={s.group} onChange={reload} />
          {busyStates.includes(s.status) && <Spinner />}
          <div className="ml-auto">
            <RunActions
              path={`/services/${s.slug}/actions`}
              running={s.status === 'running'}
              stopped={s.status === 'stopped'}
              busy={s.busy}
              kind={ready ? 'app' : 'service'}
              onDone={reload}
            />
          </div>
        </div>
        <div className="text-sm text-muted">
          {s.templateName}
          {ready && <> · {t('detail.readyApp')}</>} · {s.slug}
          {s.serverName && <> · {t('detail.server', { name: s.serverName })}</>}
          {s.url && (
            <>
              {' · '}
              <a className="underline" href={s.url} target="_blank" rel="noreferrer">
                {s.url.replace(/^https?:\/\//, '')}
              </a>
            </>
          )}
        </div>
      </div>

      {s.status === 'error' && <ErrorBox error={t('detail.lastFailed', { message: s.statusMessage })} />}
      {s.status === 'creating' && <Notice>{t('detail.creating')}</Notice>}
      {s.status === 'restoring' && <Notice>{t('detail.restoring')}</Notice>}
      {s.status === 'running' && s.statusMessage && (
        <Notice tone={s.statusTone === 'warn' ? 'warn' : 'ok'}>{s.statusMessage}</Notice>
      )}
      {s.status === 'running' && s.firstRun && s.url && (
        <Notice tone="warn">
          {texts.firstRun(s.template, s.firstRun)}{' '}
          <a className="font-medium underline" href={s.url} target="_blank" rel="noreferrer">
            {s.url.replace(/^https?:\/\//, '')} ↗
          </a>
        </Notice>
      )}
      {data.domainStatus?.state === 'error' && (
        <Notice tone="warn">{t('detail.domainProblem', { message: data.domainStatus.message })}</Notice>
      )}

      <SideNavLayout label={t('common:sideNav.sections', { label: s.name })} groups={nav}>
        <SettingsStack>
          {s.status === 'running' && <ConnectionSection d={data} reload={reload} />}
          {s.domain && <AddressesSection id="svc-addresses" kind="service" slug={s.slug} hideEmpty />}
          <BackupsSection s={s} />
          <Containers slug={s.slug} d={data} />
          <SizeSection d={data} reload={reload} />
          <ManageSection d={data} reload={reload} />
        </SettingsStack>
      </SideNavLayout>
    </div>
  );
}

function ConnectionSection({ d, reload }: { d: Detail; reload: () => void }) {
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

function Containers({ slug, d }: { slug: string; d: Detail }) {
  const { t } = useTranslation('services');
  const [logOf, setLogOf] = useState<string | null>(null);
  const logs = usePoll(
    () => (logOf ? api<{ text: string }>(`/services/${slug}/logs/${logOf}?lines=300`) : Promise.resolve({ text: '' })),
    logOf ? 5000 : 0,
    [logOf],
  );
  return (
    <Section id="svc-containers" wide title={t('containers.title')} desc={t('containers.desc')}>
      {d.containers.length === 0 && <EmptyState size="compact" icon="layers" title={t('containers.empty')} />}
      <table className="w-full text-sm">
        <tbody>
          {d.containers.map((c) => (
            <tr key={c.service} className="border-b border-line last:border-0">
              <td className="py-2 font-medium">{c.service}</td>
              <td className="py-2 text-muted">{c.status}</td>
              <td className="py-2 text-right text-muted">{fmtMem(c.memBytes)}</td>
              <td className="py-2 text-right">
                <Button variant="ghost" onClick={() => setLogOf(logOf === c.service ? null : c.service)}>
                  {logOf === c.service ? t('containers.hideLog') : t('containers.log')}
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {logOf && <LogBox className="max-h-[50vh]">{logs.data?.text || t('containers.noLog')}</LogBox>}
    </Section>
  );
}

// A Docker memory limit ("512m", "2g") as a size; the raw value if it has another form.
const dockerMem = (v: string) => {
  const m = /^(\d+(?:\.\d+)?)([mg])$/i.exec(v);
  return m ? formatMb(Number(m[1]) * (m[2].toLowerCase() === 'g' ? 1024 : 1)) : v;
};

function SizeSection({ d, reload }: { d: Detail; reload: () => void }) {
  const { t } = useTranslation(['services', 'common']);
  const texts = useServiceTexts();
  const s = d.service;
  const { data } = usePoll(() => api<{ templates: Template[] }>('/service-templates'), 0);
  const tpl = data?.templates.find((x) => x.id === s.template);
  const cur = d.size ?? { size: null, mode: null, memory: null };
  const [size, setSize] = useState(cur.size ?? '');
  const [mode, setMode] = useState(cur.mode ?? '');
  const curCpus = s.cpus == null ? '' : String(s.cpus);
  // The CPU field shows the decimal separator of the language in use ("0.5" · "0,5").
  const sep = formatNumber(1.5).replace(/\d/g, '');
  const [cpus, setCpus] = useState(curCpus.replace('.', sep));
  const myQuota = useMyQuota();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    setSize(cur.size ?? '');
    setMode(cur.mode ?? tpl?.defaultMode ?? '');
  }, [cur.size, cur.mode, tpl?.defaultMode]);
  useEffect(() => setCpus(curCpus.replace('.', sep)), [curCpus, sep]);
  if (!tpl?.sizes) return null;
  const preset = tpl.sizes.find((p) => p.id === cur.size);
  const curMode = tpl.modes?.find((m) => m.id === cur.mode);
  const cpuChanged = cpus.trim().replace(',', '.') !== curCpus;
  const changed = !!size && (size !== cur.size || (!!tpl.modes && mode !== (cur.mode ?? '')) || cpuChanged);
  const apply = async () => {
    setBusy(true);
    setErr(null);
    try {
      const c = cpus.trim().replace(',', '.');
      await api(`/services/${s.slug}/size`, {
        method: 'PUT',
        body: { size, ...(tpl.modes ? { mode } : {}), ...(cpuChanged ? { cpus: c ? Number(c) : null } : {}) },
      });
      reload();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section
      id="svc-size"
      title={t('size.title')}
      desc={
        preset ? (
          <>
            <Trans
              t={t}
              i18nKey="size.current"
              values={{ size: texts.sizeLabel(preset), memory: preset.mb ? formatMb(preset.mb) : t('size.noLimit') }}
              components={{ b: <b /> }}
            />
            {curMode && <> · {texts.modeLabel(tpl.id, curMode)}</>}
          </>
        ) : cur.memory ? (
          t('size.legacyMemory', { memory: dockerMem(cur.memory) })
        ) : (
          t('size.legacy')
        )
      }
    >
      <SizePicker t={tpl} size={size} mode={mode} onSize={setSize} onMode={setMode} disabled={busy || s.busy} />
      <Field
        label={t('size.cpu')}
        hint={cpuHint(myQuota, t('size.cpuHint', { a: formatNumber(0.5), b: formatNumber(1) }))}
      >
        <input
          className="max-w-40"
          inputMode="decimal"
          value={cpus}
          onChange={(e) => setCpus(e.target.value.replace(/[^\d.,]/g, ''))}
          placeholder={t('size.noLimit')}
          disabled={busy || s.busy}
        />
      </Field>
      {tpl.tuning && tpl.tuning.length > 0 && (
        <details className="text-xs text-muted">
          <summary className="cursor-pointer select-none">{t('size.details')}</summary>
          <ul className="mt-1.5 list-disc space-y-0.5 pl-5">
            {texts.tuning(tpl.id, tpl.tuning).map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        </details>
      )}
      {changed && (
        <Notice tone="warn">{s.status === 'running' ? t('size.restartNote') : t('size.nextStartNote')}</Notice>
      )}
      <ErrorBox error={err} />
      <div className="flex justify-end">
        <Button
          variant="primary"
          onClick={apply}
          loading={busy}
          disabled={!changed || s.busy || !['running', 'stopped', 'error'].includes(s.status)}
        >
          {t('common:actions.apply')}
        </Button>
      </div>
    </Section>
  );
}

type BackupRow = {
  id: number;
  prefix: string | null;
  status: string;
  trigger: string;
  started_at: string;
  finished_at: string | null;
  bytes: number;
  message: string;
};

const TRIGGERS = ['nightly', 'manual', 'before-delete'] as const;
type Trigger = (typeof TRIGGERS)[number];
const isTrigger = (v: string): v is Trigger => (TRIGGERS as readonly string[]).includes(v);

function BackupsSection({ s }: { s: ServiceItem }) {
  const { t } = useTranslation(['services', 'common']);
  const { data, error, reload } = usePoll(
    () => api<{ configured: boolean; history: BackupRow[] }>(`/services/${s.slug}/backups`),
    0,
    [s.slug],
  );
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [restoreOf, setRestoreOf] = useState<string | null>(null);
  const [identity, setIdentity] = useState('');
  const run = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ backup: BackupRow }>(`/services/${s.slug}/backups`, { method: 'POST' });
      if (r.backup.status !== 'ok') setErr(r.backup.message);
      reload();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const restore = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api(`/services/${s.slug}/restore`, { method: 'POST', body: { source: restoreOf, identity } });
      setIdentity('');
      setRestoreOf(null);
    } catch (e2) {
      setErr(errorText(e2));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section
      id="svc-backups"
      wide
      title={t('common:kinds.backups')}
      desc={t('backups.desc')}
      right={
        data?.configured ? (
          <Button onClick={run} loading={busy} disabled={s.status !== 'running'}>
            {t('backups.now')}
          </Button>
        ) : undefined
      }
    >
      <ErrorBox error={data ? (error ?? err) : err} />
      {!data ? (
        <LoadGate error={error} onRetry={reload} variant="rows" count={3} />
      ) : !data.configured ? (
        <Notice tone="warn">{t('backups.notConfigured')}</Notice>
      ) : data.history.length === 0 ? (
        <EmptyState size="compact" icon="backup" title={t('backups.empty')} description={t('backups.emptyHint')} />
      ) : (
        <table className="w-full text-sm">
          <tbody>
            {data.history.slice(0, 15).map((b) => (
              <tr key={b.id} className="border-b border-line last:border-0">
                <td className="py-1.5">{formatDate(b.started_at)}</td>
                <td className="py-1.5 text-muted">
                  {isTrigger(b.trigger) ? t(`backups.trigger.${b.trigger}`) : b.trigger}
                </td>
                <td className="py-1.5 text-muted">
                  {b.status === 'ok' ? (
                    fmtBytes(b.bytes)
                  ) : b.status === 'running' ? (
                    t('backups.running')
                  ) : (
                    <span className="text-[var(--bad)]">{b.message.slice(0, 80)}</span>
                  )}
                </td>
                <td className="py-1.5 text-right">
                  {b.status === 'ok' && b.prefix && (
                    <Button variant="ghost" onClick={() => setRestoreOf(b.prefix)}>
                      {t('backups.restore')}
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <Modal open={!!restoreOf} onClose={() => setRestoreOf(null)} title={t('backups.restoreTitle')}>
        <form className="space-y-4" onSubmit={restore}>
          <Notice tone="warn">{t('backups.restoreNotice')}</Notice>
          <Field label={t('backups.key')} hint={t('backups.keyHint')}>
            <textarea
              className="h-20 w-full font-mono text-xs"
              value={identity}
              onChange={(e) => setIdentity(e.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          <ErrorBox error={err} />
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={() => setRestoreOf(null)}>
              {t('common:actions.cancel')}
            </Button>
            <Button variant="danger" type="submit" loading={busy} disabled={!identity.includes('AGE-SECRET-KEY-1')}>
              {t('backups.restore')}
            </Button>
          </div>
        </form>
      </Modal>
    </Section>
  );
}

function ManageSection({ d, reload }: { d: Detail; reload: () => void }) {
  const { t } = useTranslation(['services', 'common']);
  const s = d.service;
  const ready = isReadyApp(s);
  const navigate = useNavigate();
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [domain, setDomain] = useState(s.domain ?? '');
  const [del, setDel] = useState(false);
  const [confirm, setConfirm] = useState('');
  // Only offered when the last delete stopped (its last backup failed).
  const [skipBackup, setSkipBackup] = useState(false);

  const saveDomain = async (e: FormEvent) => {
    e.preventDefault();
    setBusy('domain');
    setErr(null);
    try {
      await api(`/services/${s.slug}`, { method: 'PATCH', body: { domain } });
      reload();
    } catch (e2) {
      setErr(errorText(e2));
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
      {isReadyApp(s) && s.domain !== null && (
        <Section id="svc-domain" title={t('common:fields.domain')} desc={t('domain.desc')}>
          <form className="flex flex-wrap items-end gap-2" onSubmit={saveDomain}>
            <Field label={t('common:fields.domain')}>
              <input className="w-72" value={domain} onChange={(e) => setDomain(e.target.value.toLowerCase().trim())} />
            </Field>
            <Button type="submit" loading={busy === 'domain'} disabled={domain === s.domain}>
              {t('common:actions.save')}
            </Button>
          </form>
          <ErrorBox error={err} />
        </Section>
      )}
      <FailoverCard id="svc-failover" kind="service" slug={s.slug} onChange={reload} />
      <MoveCard id="svc-move" kind="service" slug={s.slug} current={s.serverName ?? null} readyApp={ready} />
      <Section
        id="svc-delete"
        title={t(ready ? 'delete.titleApp' : 'delete.title')}
        desc={t(ready ? 'delete.descApp' : 'delete.desc')}
      >
        <div>
          <Button variant="danger" onClick={() => setDel(true)} disabled={s.busy}>
            {t(ready ? 'delete.titleApp' : 'delete.title')}
          </Button>
          {d.linkedApps.length > 0 && <span className="ml-3 text-xs text-muted">{t('delete.linked')}</span>}
        </div>
        <Modal open={del} onClose={() => setDel(false)} title={t('common:confirm.delete', { name: s.name })}>
          <form
            className="space-y-4"
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy('delete');
              setErr(null);
              try {
                await api(`/services/${s.slug}`, {
                  method: 'DELETE',
                  body: { confirm, ...(skipBackup ? { skipBackup: true } : {}) },
                });
                navigate(ready ? '/apps' : '/services');
              } catch (e2) {
                setErr(errorText(e2));
              } finally {
                setBusy(null);
              }
            }}
          >
            <Notice tone="warn">{t(ready ? 'delete.noticeApp' : 'delete.notice')}</Notice>
            <Field label={t('delete.confirmLabel', { slug: s.slug })}>
              <input value={confirm} onChange={(e) => setConfirm(e.target.value)} autoFocus />
            </Field>
            {s.status === 'error' && (
              <Toggle
                checked={skipBackup}
                onChange={setSkipBackup}
                label={t('delete.skipBackup')}
                hint={t('delete.skipBackupHint')}
              />
            )}
            <ErrorBox error={err} />
            <div className="flex justify-end gap-2">
              <Button type="button" onClick={() => setDel(false)}>
                {t('common:actions.cancel')}
              </Button>
              <Button variant="danger" type="submit" disabled={confirm !== s.slug} loading={busy === 'delete'}>
                {t('delete.submit')}
              </Button>
            </div>
          </form>
        </Modal>
      </Section>
    </>
  );
}
