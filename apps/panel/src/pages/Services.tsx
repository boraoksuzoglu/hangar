// i18n-pending: services — strings here are not translated yet; translate them, then delete this line.
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { MoveCard } from '../MoveCard.tsx';
import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import { api, fmtBytes, fmtMem } from '../api.ts';
import { useAppState } from '../App.tsx';
import { DomainCheck, fullDomain } from '../DomainCheck.tsx';
import { BrandLogo, brandGlow } from '../brands.tsx';
import { SizePicker, fmtMb, type Sizing } from '../ServiceSize.tsx';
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

// category "app": a ready-made web app (shown under Uygulamalar); anything
// else (database, queue, cache, storage…): a service (under Servisler).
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
          <h1 className="text-4xl font-light tracking-tight">Servisler</h1>
          <p className="max-w-2xl text-sm text-muted">
            Uygulamaların arkada kullandığı veritabanları, kuyruklar ve önbellekler.
          </p>
        </div>
        <Button variant="primary" onClick={() => setOpen('1')}>
          + Yeni servis
        </Button>
      </div>
      {all.length > 0 && <GroupFilter items={all} value={group} onChange={setGroup} onGroupsChange={reload} />}
      {data && <ErrorBox error={error} />}
      {!data ? (
        <LoadGate error={error} onRetry={reload} variant="cards" />
      ) : all.length === 0 ? (
        <EmptyState
          icon={<KindIcon kind="service" size={20} />}
          title="Henüz servis yok"
          description="Postgres, MongoDB ya da Redis kur; uygulamalarına tek tıkla bağla."
          action={{ label: '+ Yeni servis', onClick: () => setOpen('1') }}
        />
      ) : shown.length === 0 ? (
        <EmptyState
          size="compact"
          icon="search"
          title="Bu grupta servis yok"
          action={{ label: 'Tümünü göster', onClick: () => setGroup('') }}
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
                        açık port
                      </span>
                    )}
                  </>
                }
                value={splitMem(s.memBytes)[0]}
                unit={splitMem(s.memBytes)[1]}
                label="Bellek"
                meta={
                  <>
                    {s.lastBackupAt !== undefined && (
                      <div>
                        yedek{' '}
                        {s.lastBackupAt
                          ? new Date(s.lastBackupAt.replace(' ', 'T') + 'Z').toLocaleDateString('tr-TR')
                          : 'yok'}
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
      <div className="mt-1 text-xs text-muted">{t.description}</div>
    </button>
  );
}

/** New service: infrastructure templates only (ready-made apps are made from "Yeni uygulama"). */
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
  const { data, error, reload } = useServiceTemplates();
  const [tpl, setTpl] = useState<Template | null>(null);
  useEffect(() => {
    if (!open || !data) return;
    const t = data.templates.find((x) => x.id === open);
    if (t && isReadyApp(t)) {
      onClose();
      onReadyApp(t.id);
    } else setTpl(t ?? null);
  }, [open, data]); // eslint-disable-line react-hooks/exhaustive-deps
  const close = () => {
    setTpl(null);
    onClose();
  };
  return (
    <Modal open={!!open} onClose={close} title={tpl ? `Yeni ${tpl.name}` : 'Yeni servis'}>
      {tpl ? (
        <NewServiceForm key={tpl.id} tpl={tpl} onBack={() => setTpl(null)} onCreated={() => (onCreated(), close())} />
      ) : !data ? (
        <LoadGate error={error} onRetry={reload} variant="section" />
      ) : (
        <div className="grid gap-2 sm:grid-cols-2">
          {data.templates
            .filter((t) => !isReadyApp(t))
            .map((t) => (
              <TemplateCard key={t.id} t={t} onPick={setTpl} />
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
      setErr((e2 as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="space-y-4" onSubmit={submit}>
      <p className="text-sm text-muted">{tpl.description}</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Ad">
          <input value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Kısa ad" hint={linkable ? `Uygulamalar bu adla bağlanır: hangar-svc-${slug || '…'}` : undefined}>
          <input value={slug} onChange={(e) => setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))} />
        </Field>
      </div>
      {tpl.web && (
        <>
          <Field
            label="Alan adı"
            hint={suffix ? `Boş bırakılırsa ${slug || 'kisa-ad'}.${suffix} kullanılır.` : undefined}
          >
            <input
              value={domain}
              onChange={(e) => setDomain(e.target.value.toLowerCase().trim())}
              placeholder={suffix ? `${slug || 'kisa-ad'}.${suffix}` : 'stats.example.com'}
            />
          </Field>
          <DomainCheck domain={fullDomain(domain, suffix, slug && suffix ? `${slug}.${suffix}` : '')} server={server} />
        </>
      )}
      {tpl.sizes && (
        <Field label="Bellek" hint="Depolama sınırlanmaz. Sonradan değiştirilebilir." group>
          <SizePicker t={tpl} size={size} mode={mode} onSize={setSize} onMode={setMode} />
        </Field>
      )}
      <ServerPicker
        value={server}
        onChange={setServer}
        hint={linkable ? 'Bağlanacak uygulamalar aynı sunucuda olmalı.' : undefined}
      />
      {linkable && <Notice>Yalnızca sunucunun içinden erişilir. İstersen sonradan internete açabilirsin.</Notice>}
      {tpl.firstRun && <Notice tone="warn">{tpl.firstRun}</Notice>}
      <ErrorBox error={err} />
      <div className="flex justify-between gap-2">
        <Button type="button" variant="ghost" onClick={onBack}>
          ← Geri
        </Button>
        <Button variant="primary" type="submit" loading={busy}>
          Oluştur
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
      label: ready ? 'Uygulama' : 'Servis',
      items: [
        { label: ready ? 'Giriş' : 'Bağlantı', anchor: 'svc-connection' },
        { label: 'Adresler', anchor: 'svc-addresses' },
        { label: 'Yedekler', anchor: 'svc-backups' },
      ],
    },
    { label: 'İzleme', items: [{ label: "Container'lar", anchor: 'svc-containers' }] },
    {
      label: 'Yapılandırma',
      items: [
        { label: 'Bellek ve CPU', anchor: 'svc-size' },
        { label: 'Alan adı', anchor: 'svc-domain' },
        { label: 'Taşı', anchor: 'svc-move' },
        { label: 'Sil', anchor: 'svc-delete' },
      ],
    },
  ];
  return (
    <div className="space-y-6">
      <div>
        <Link to={ready ? '/apps' : '/services'} className="text-sm text-muted hover:underline">
          ← {ready ? 'Uygulamalar' : 'Servisler'}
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
              noun={ready ? 'Uygulama' : 'Servis'}
              onDone={reload}
            />
          </div>
        </div>
        <div className="text-sm text-muted">
          {s.templateName}
          {ready && ' · hazır uygulama'} · {s.slug}
          {s.serverName && <> · sunucu: {s.serverName}</>}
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

      {s.status === 'error' && <ErrorBox error={`Son işlem başarısız: ${s.statusMessage}`} />}
      {s.status === 'creating' && <Notice>Kuruluyor. İlk kurulum birkaç dakika sürebilir.</Notice>}
      {s.status === 'restoring' && <Notice>Yedekten geri yükleniyor…</Notice>}
      {s.status === 'running' && s.statusMessage && (
        <Notice tone={/Uyarı/.test(s.statusMessage) ? 'warn' : 'ok'}>{s.statusMessage}</Notice>
      )}
      {s.status === 'running' && s.firstRun && s.url && (
        <Notice tone="warn">
          {s.firstRun}{' '}
          <a className="font-medium underline" href={s.url} target="_blank" rel="noreferrer">
            {s.url.replace(/^https?:\/\//, '')} ↗
          </a>
        </Notice>
      )}
      {data.domainStatus?.state === 'error' && (
        <Notice tone="warn">Alan adı sorunu: {data.domainStatus.message}</Notice>
      )}

      <SideNavLayout label={`${s.name} bölümleri`} groups={nav}>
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
  const s = d.service;
  // "bu sunucu" with one server; the service's server by name with several.
  const onServer = d.serverLabel ? `"${d.serverLabel}" sunucusundaki` : 'bu sunucudaki';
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
      setErr((e as Error).message);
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
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (isReadyApp(s)) {
    return (
      <Section id="svc-connection" title="Giriş" desc={s.url ? `Adres: ${s.url}` : undefined}>
        {!c ? (
          <Button onClick={reveal} loading={busy}>
            Giriş bilgilerini göster
          </Button>
        ) : c.login ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Kullanıcı adı">
              <CopyField value={c.login.user} />
            </Field>
            <Field label="İlk şifre" hint="İlk girişten sonra değiştir.">
              <CopyField value={c.login.password} secret />
            </Field>
          </div>
        ) : (
          <p className="text-sm text-muted">Hesabını uygulamanın kendi ekranında oluştur.</p>
        )}
        <ErrorBox error={err} />
      </Section>
    );
  }

  return (
    <Section id="svc-connection" title="Bağlantı" desc="Bağlı uygulamalara ortam değişkeni olarak otomatik eklenir.">
      <div className="text-sm">
        Ortam değişkenleri:{' '}
        <span className="font-mono text-xs">
          {d.service.env.concat(`${s.slug.toUpperCase().replace(/-/g, '_')}_URL`).join(', ')}
        </span>
        {d.linkedApps.length > 0 && (
          <span className="text-muted">
            {' '}
            · bağlı:{' '}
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
          Bağlantı bilgilerini göster
        </Button>
      ) : (
        <div className="space-y-3">
          <Field label="Uygulamalardan">
            <CopyField value={c.internalUrl} secret />
          </Field>
          <Field
            label={
              d.serverLabel ? `"${d.serverLabel}" sunucusundan ya da SSH tüneliyle` : 'Sunucudan ya da SSH tüneliyle'
            }
            hint={`ssh -L ${c.localPort}:127.0.0.1:${c.localPort} sunucun → bilgisayarında 127.0.0.1:${c.localPort}`}
          >
            <CopyField value={c.localUrl} secret />
          </Field>
          {c.public && (
            <Field
              label="İnternetten"
              hint={`${d.serverLabel ? `"${d.serverLabel}" sunucusunun` : 'Sunucunun'} IP adresiyle ya da proxy'siz bir DNS adıyla, ör. ${d.publicHost}.`}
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
          label={`İnternetten erişim (port ${s.port})`}
          hint={
            s.public
              ? 'Port internete açık; erişim yalnızca şifreyle korunuyor.'
              : `Yalnızca ${onServer} uygulamalar ve SSH tüneli erişebilir.`
          }
        />
      </div>
      <ErrorBox error={err} />
      <Modal open={confirmOpen} onClose={() => setConfirmOpen(false)} title={`${s.name} internete açılsın mı?`}>
        <div className="space-y-4 text-sm">
          <Notice tone="warn">
            Port {s.port} tüm internete açılır ve ufw kurallarını atlar. Erişim yalnızca şifreyle korunur. Mümkünse SSH
            tüneli kullan:{' '}
            <span className="font-mono text-xs">
              ssh -L {s.port}:127.0.0.1:{s.port} sunucun
            </span>
          </Notice>
          <div className="flex justify-end gap-2">
            <Button onClick={() => setConfirmOpen(false)}>Vazgeç</Button>
            <Button variant="danger" loading={busy} onClick={() => setPublic(true)}>
              İnternete aç
            </Button>
          </div>
        </div>
      </Modal>
    </Section>
  );
}

function Containers({ slug, d }: { slug: string; d: Detail }) {
  const [logOf, setLogOf] = useState<string | null>(null);
  const logs = usePoll(
    () => (logOf ? api<{ text: string }>(`/services/${slug}/logs/${logOf}?lines=300`) : Promise.resolve({ text: '' })),
    logOf ? 5000 : 0,
    [logOf],
  );
  return (
    <Section id="svc-containers" wide title="Container'lar" desc="Durum, bellek ve loglar.">
      {d.containers.length === 0 && <EmptyState size="compact" icon="layers" title="Container yok" />}
      <table className="w-full text-sm">
        <tbody>
          {d.containers.map((c) => (
            <tr key={c.service} className="border-b border-line last:border-0">
              <td className="py-2 font-medium">{c.service}</td>
              <td className="py-2 text-muted">{c.status}</td>
              <td className="py-2 text-right text-muted">{fmtMem(c.memBytes)}</td>
              <td className="py-2 text-right">
                <Button variant="ghost" onClick={() => setLogOf(logOf === c.service ? null : c.service)}>
                  {logOf === c.service ? 'Logu kapat' : 'Log'}
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {logOf && <LogBox className="max-h-[50vh]">{logs.data?.text || 'Log yok.'}</LogBox>}
    </Section>
  );
}

function SizeSection({ d, reload }: { d: Detail; reload: () => void }) {
  const s = d.service;
  const { data } = usePoll(() => api<{ templates: Template[] }>('/service-templates'), 0);
  const t = data?.templates.find((x) => x.id === s.template);
  const cur = d.size ?? { size: null, mode: null, memory: null };
  const [size, setSize] = useState(cur.size ?? '');
  const [mode, setMode] = useState(cur.mode ?? '');
  const curCpus = s.cpus == null ? '' : String(s.cpus);
  const [cpus, setCpus] = useState(curCpus.replace('.', ','));
  const myQuota = useMyQuota();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    setSize(cur.size ?? '');
    setMode(cur.mode ?? t?.defaultMode ?? '');
  }, [cur.size, cur.mode, t?.defaultMode]);
  useEffect(() => setCpus(curCpus.replace('.', ',')), [curCpus]);
  if (!t?.sizes) return null;
  const preset = t.sizes.find((p) => p.id === cur.size);
  const cpuChanged = cpus.trim().replace(',', '.') !== curCpus;
  const changed = !!size && (size !== cur.size || (!!t.modes && mode !== (cur.mode ?? '')) || cpuChanged);
  const apply = async () => {
    setBusy(true);
    setErr(null);
    try {
      const c = cpus.trim().replace(',', '.');
      await api(`/services/${s.slug}/size`, {
        method: 'PUT',
        body: { size, ...(t.modes ? { mode } : {}), ...(cpuChanged ? { cpus: c ? Number(c) : null } : {}) },
      });
      reload();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section
      id="svc-size"
      title="Bellek ve CPU"
      desc={
        preset ? (
          <>
            Şu an: <b>{preset.label}</b> · {preset.mb ? fmtMb(preset.mb) : 'sınır yok'}
            {cur.mode && t.modes && <> · {t.modes.find((m) => m.id === cur.mode)?.label}</>}
          </>
        ) : (
          `Önceki ayarlarla çalışıyor${cur.memory ? ` (${cur.memory.replace(/m$/, ' MB').replace(/g$/, ' GB')})` : ''}.`
        )
      }
    >
      <SizePicker t={t} size={size} mode={mode} onSize={setSize} onMode={setMode} disabled={busy || s.busy} />
      <Field label="CPU sınırı (çekirdek)" hint={cpuHint(myQuota, 'Her container için, ör. 0,5, 1.')}>
        <input
          className="max-w-40"
          inputMode="decimal"
          value={cpus}
          onChange={(e) => setCpus(e.target.value.replace(/[^\d.,]/g, ''))}
          placeholder="sınır yok"
          disabled={busy || s.busy}
        />
      </Field>
      {t.tuning && t.tuning.length > 0 && (
        <details className="text-xs text-muted">
          <summary className="cursor-pointer select-none">Ayrıntılar</summary>
          <ul className="mt-1.5 list-disc space-y-0.5 pl-5">
            {t.tuning.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        </details>
      )}
      {changed && (
        <Notice tone="warn">
          {s.status === 'running'
            ? 'Birkaç saniyeliğine yeniden başlar; veriler korunur.'
            : 'Bir sonraki başlatmada yeni ayarla açılır.'}
        </Notice>
      )}
      <ErrorBox error={err} />
      <div className="flex justify-end">
        <Button
          variant="primary"
          onClick={apply}
          loading={busy}
          disabled={!changed || s.busy || !['running', 'stopped', 'error'].includes(s.status)}
        >
          Uygula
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

function BackupsSection({ s }: { s: ServiceItem }) {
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
      setErr((e as Error).message);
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
      setErr((e2 as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const label: Record<string, string> = { nightly: 'gece', manual: 'elle', 'before-delete': 'silmeden önce' };
  return (
    <Section
      id="svc-backups"
      wide
      title="Yedekler"
      desc="Her gece otomatik ve şifreli alınır."
      right={
        data?.configured ? (
          <Button onClick={run} loading={busy} disabled={s.status !== 'running'}>
            Şimdi yedek al
          </Button>
        ) : undefined
      }
    >
      <ErrorBox error={data ? (error ?? err) : err} />
      {!data ? (
        <LoadGate error={error} onRetry={reload} variant="rows" count={3} />
      ) : !data.configured ? (
        <Notice tone="warn">Yedekleme ayarlı değil.</Notice>
      ) : data.history.length === 0 ? (
        <EmptyState size="compact" icon="backup" title="Henüz yedek yok" description="İlk yedek bu gece alınır." />
      ) : (
        <table className="w-full text-sm">
          <tbody>
            {data.history.slice(0, 15).map((b) => (
              <tr key={b.id} className="border-b border-line last:border-0">
                <td className="py-1.5">{new Date(b.started_at.replace(' ', 'T') + 'Z').toLocaleString('tr-TR')}</td>
                <td className="py-1.5 text-muted">{label[b.trigger] ?? b.trigger}</td>
                <td className="py-1.5 text-muted">
                  {b.status === 'ok' ? (
                    fmtBytes(b.bytes)
                  ) : b.status === 'running' ? (
                    'alınıyor…'
                  ) : (
                    <span className="text-[var(--bad)]">{b.message.slice(0, 80)}</span>
                  )}
                </td>
                <td className="py-1.5 text-right">
                  {b.status === 'ok' && b.prefix && (
                    <Button variant="ghost" onClick={() => setRestoreOf(b.prefix)}>
                      Geri yükle
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <Modal open={!!restoreOf} onClose={() => setRestoreOf(null)} title="Yedekten geri yüklensin mi?">
        <form className="space-y-4" onSubmit={restore}>
          <Notice tone="warn">
            Mevcut veri silinir ve yerine bu yedek yüklenir. Gerekirse önce güncel halini yedekle.
          </Notice>
          <Field label="Yedek anahtarı" hint="AGE-SECRET-KEY-1… ile başlar. Saklanmaz.">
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
              Vazgeç
            </Button>
            <Button variant="danger" type="submit" loading={busy} disabled={!identity.includes('AGE-SECRET-KEY-1')}>
              Geri yükle
            </Button>
          </div>
        </form>
      </Modal>
    </Section>
  );
}

function ManageSection({ d, reload }: { d: Detail; reload: () => void }) {
  const s = d.service;
  const ready = isReadyApp(s);
  const navigate = useNavigate();
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [domain, setDomain] = useState(s.domain ?? '');
  const [del, setDel] = useState(false);
  const [confirm, setConfirm] = useState('');

  const saveDomain = async (e: FormEvent) => {
    e.preventDefault();
    setBusy('domain');
    setErr(null);
    try {
      await api(`/services/${s.slug}`, { method: 'PATCH', body: { domain } });
      reload();
    } catch (e2) {
      setErr((e2 as Error).message);
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
      {isReadyApp(s) && s.domain !== null && (
        <Section id="svc-domain" title="Alan adı" desc="Uygulamanın yayınlandığı ana adres.">
          <form className="flex flex-wrap items-end gap-2" onSubmit={saveDomain}>
            <Field label="Alan adı">
              <input className="w-72" value={domain} onChange={(e) => setDomain(e.target.value.toLowerCase().trim())} />
            </Field>
            <Button type="submit" loading={busy === 'domain'} disabled={domain === s.domain}>
              Kaydet
            </Button>
          </form>
          <ErrorBox error={err} />
        </Section>
      )}
      <MoveCard id="svc-move" kind="service" slug={s.slug} current={s.serverName ?? null} readyApp={ready} />
      <Section
        id="svc-delete"
        title={ready ? 'Uygulamayı sil' : 'Servisi sil'}
        desc={`${ready ? 'Uygulamanın' : 'Servisin'} tüm verisi kalıcı olarak silinir. Yedekleme açıksa önce son bir yedek alınır.`}
      >
        <div>
          <Button variant="danger" onClick={() => setDel(true)} disabled={s.busy}>
            {ready ? 'Uygulamayı sil' : 'Servisi sil'}
          </Button>
          {d.linkedApps.length > 0 && (
            <span className="ml-3 text-xs text-muted">Silmeden önce bağlı uygulamalardan bağlantıyı kaldır.</span>
          )}
        </div>
        <Modal open={del} onClose={() => setDel(false)} title={`“${s.name}” silinsin mi?`}>
          <form
            className="space-y-4"
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy('delete');
              setErr(null);
              try {
                await api(`/services/${s.slug}`, { method: 'DELETE', body: { confirm } });
                navigate(ready ? '/apps' : '/services');
              } catch (e2) {
                setErr((e2 as Error).message);
              } finally {
                setBusy(null);
              }
            }}
          >
            <Notice tone="warn">
              {ready ? 'Uygulamanın' : 'Servisin'} tüm verisi silinir. Yedekleme açıksa önce son bir yedek alınır;
              yedekler saklama süresi boyunca tutulur.
            </Notice>
            <Field label={`Onaylamak için kısa adı yaz: ${s.slug}`}>
              <input value={confirm} onChange={(e) => setConfirm(e.target.value)} autoFocus />
            </Field>
            <ErrorBox error={err} />
            <div className="flex justify-end gap-2">
              <Button type="button" onClick={() => setDel(false)}>
                Vazgeç
              </Button>
              <Button variant="danger" type="submit" disabled={confirm !== s.slug} loading={busy === 'delete'}>
                Kalıcı olarak sil
              </Button>
            </div>
          </form>
        </Modal>
      </Section>
    </>
  );
}
