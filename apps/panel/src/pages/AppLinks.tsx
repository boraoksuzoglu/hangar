// i18n-pending: apps — strings here are not translated yet; translate them, then delete this line.
// App links ("Bağlantılar", Ayarlar tab): the Supabase project and the
// services (databases, caches, queues…: any template with a connection) an
// app uses. Linking adds their addresses and keys as env vars (build and run
// time); a linked service also takes the app into its private network
// (services are not reachable otherwise). Links also
// drive group suggestions and the group canvas arrows. The Değişkenler tab
// lists the names each link adds (LinkedEnv).

import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api, type Project } from '../api.ts';
import { BrandLogo, hasBrand } from '../brands.tsx';
import {
  ask,
  Button,
  ErrorBox,
  KindIcon,
  KIND_COLOR,
  Modal,
  Notice,
  Spinner,
  Toggle,
  usePoll,
  isReadyApp,
} from '../ui.tsx';
import { InstantTag, Section } from './AppDetail.tsx';

type LinkService = {
  slug: string;
  name: string;
  template: string;
  templateName: string;
  category: string;
  env: string[];
  server?: number | null;
  serverName?: string | null;
};
export type EnvSource = { kind: 'supabase' | 'service'; slug: string; name: string; names: string[] };

// Same names as the core (apps.ts SUPABASE_ENV_NAMES, services.ts serviceEnvSources);
// shown before saving, so computed here.
const SUPABASE_NAMES = [
  'SUPABASE_URL',
  'SUPABASE_ANON_KEY',
  'SUPABASE_PUBLISHABLE_KEY',
  'NEXT_PUBLIC_SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY',
  'VITE_SUPABASE_URL',
  'VITE_SUPABASE_ANON_KEY',
  'VITE_SUPABASE_PUBLISHABLE_KEY',
];
const SUPABASE_SECRET_NAMES = ['SUPABASE_SECRET_KEY', 'SUPABASE_SERVICE_ROLE_KEY'];
const serviceNames = (s: LinkService, linked: LinkService[]) => {
  const own = `${s.slug.toUpperCase().replace(/-/g, '_')}_URL`;
  const alone = linked.filter((x) => x.template === s.template).length === 1;
  return [...new Set([own, ...(alone ? s.env : [])])];
};

export function EnvChips({ names, dim = false }: { names: string[]; dim?: boolean }) {
  return (
    <div className="flex flex-wrap gap-1">
      {names.map((n) => (
        <code
          key={n}
          className={`rounded-code border border-line bg-code px-1.5 py-0.5 font-mono text-[11px] ${dim ? 'text-muted' : 'text-[var(--text)]/85'}`}
        >
          {n}
        </code>
      ))}
    </div>
  );
}

function LinkIcon({ brand, kind }: { brand: string; kind: 'supabase' | 'service' }) {
  return (
    <span
      className="grid h-9 w-9 shrink-0 place-items-center rounded-tile border border-line bg-surface-2"
      style={{ color: KIND_COLOR[kind] }}
    >
      {hasBrand(brand) ? <BrandLogo id={brand} size={17} /> : <KindIcon kind={kind} size={17} />}
    </span>
  );
}

type Value = { supabaseProject: string; supabaseSecret: boolean; services: string[] };
type Candidate = {
  key: string;
  brand: string;
  kind: 'supabase' | 'service';
  slug: string;
  name: string;
  type: string;
  where: string;
  blocked: string | null;
};

/**
 * Bağlantılar: only what is linked, as cards; "+ Bağla" opens a picker. Each
 * change is saved at once (PATCH) and applies on the next deploy.
 */
export function LinksSection({
  slug,
  server,
  value,
  reload,
  id,
}: {
  slug: string;
  server: number | null;
  value: Value;
  reload: () => void;
  id?: string;
}) {
  const projects = usePoll(() => api<{ projects: Project[] }>('/projects'), 0);
  const services = usePoll(() => api<{ services: LinkService[] }>('/services'), 0);
  const choices = usePoll(
    () => api<{ main: string; servers: { name: string }[] }>('/servers/choices').catch(() => null),
    0,
  );
  const [picking, setPicking] = useState(false);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);
  const [deploying, setDeploying] = useState(false);
  const multi = !!choices.data?.servers.length;
  const serverLabel = (id: number | null | undefined, name: string | null | undefined) =>
    id ? (name ?? 'başka sunucu') : (choices.data?.main ?? 'Ana sunucu');
  // Linkable: services with connection variables (not ready-made web apps).
  const dbs = (services.data?.services ?? []).filter((s) => s.env.length > 0 && !isReadyApp(s));
  const linkedDbs = (services.data?.services ?? []).filter((s) => value.services.includes(s.slug));
  const project = projects.data?.projects.find((p) => p.slug === value.supabaseProject) ?? null;
  const loading = !projects.data || !services.data;

  const save = async (key: string, body: Record<string, unknown>) => {
    setBusy(key);
    setErr(null);
    try {
      await api(`/apps/${slug}`, { method: 'PATCH', body });
      setChanged(true);
      reload();
      return true;
    } catch (e) {
      setErr((e as Error).message);
      return false;
    } finally {
      setBusy(null);
    }
  };

  const candidates: Candidate[] = loading
    ? []
    : [
        ...projects
          .data!.projects.filter((p) => p.slug !== value.supabaseProject)
          .map((p) => ({
            key: `project:${p.slug}`,
            brand: 'supabase',
            kind: 'supabase' as const,
            slug: p.slug,
            name: p.name,
            type: 'Supabase projesi',
            where: serverLabel(p.server, p.serverName),
            blocked:
              !p.domain && (p.server ?? null) !== server
                ? 'Alan adı yok; yalnızca kendi sunucusundaki uygulamalara bağlanabilir.'
                : null,
          })),
        ...dbs
          .filter((s) => !value.services.includes(s.slug))
          .map((s) => ({
            key: `service:${s.slug}`,
            brand: s.template,
            kind: 'service' as const,
            slug: s.slug,
            name: s.name,
            type: s.templateName,
            where: serverLabel(s.server, s.serverName),
            blocked:
              (s.server ?? null) !== server
                ? `Başka sunucuda (${serverLabel(s.server, s.serverName)}); uygulamayla aynı sunucuda olmalı.`
                : null,
          })),
      ];
  const needle = q.trim().toLocaleLowerCase('tr');
  const shown = candidates.filter(
    (c) => !needle || `${c.name} ${c.slug} ${c.type}`.toLocaleLowerCase('tr').includes(needle),
  );

  const link = async (c: Candidate) => {
    const ok = await save(
      c.key,
      c.kind === 'supabase' ? { supabaseProject: c.slug } : { services: [...value.services, c.slug] },
    );
    if (ok) {
      setPicking(false);
      setQ('');
    }
  };

  const card = (o: {
    key: string;
    brand: string;
    kind: 'supabase' | 'service';
    name: string;
    type: string;
    where: string;
    to: string;
    names: string[];
    unlink: Record<string, unknown>;
    extra?: ReactNode;
  }) => (
    <div key={o.key} className="rounded-inner border border-line p-3">
      <div className="flex items-center gap-3">
        <LinkIcon brand={o.brand} kind={o.kind} />
        <div className="min-w-0 flex-1">
          <Link to={o.to} className="truncate text-sm font-medium hover:underline">
            {o.name}
          </Link>
          <div className="truncate text-xs text-muted">
            {o.type}
            {multi && <> · {o.where}</>}
          </div>
        </div>
        <Button
          type="button"
          variant="ghost"
          className="!px-2.5 !py-1 text-xs"
          loading={busy === `unlink:${o.key}`}
          onClick={async () =>
            (await ask({ title: `${o.name} bağlantısı kaldırılsın mı?`, confirm: 'Kaldır' })) &&
            save(`unlink:${o.key}`, o.unlink)
          }
        >
          Kaldır
        </Button>
      </div>
      <div className="mt-2.5 space-y-2.5 pl-12">
        <EnvChips names={o.names} />
        {o.extra}
      </div>
    </div>
  );

  const none = !loading && !project && !linkedDbs.length;
  return (
    // data-own-save: it saves on its own, Enter here does not submit the settings form.
    <Section
      id={id}
      data-own-save
      title="Bağlantılar"
      badge={<InstantTag>hemen kaydedilir</InstantTag>}

      desc="Uygulamanın kullandığı servisler (veritabanı, önbellek…) ve Supabase projesi. Adresleri ve anahtarları ortam değişkeni olarak eklenir; servislere yalnızca bağlı uygulamalar erişir."
      right={
        <Button type="button" onClick={() => setPicking(true)} disabled={loading}>
          + Bağla
        </Button>
      }
    >
      {loading ? (
        <Spinner />
      ) : none ? (
        <button
          type="button"
          onClick={() => setPicking(true)}
          className="w-full rounded-inner border border-dashed border-line p-5 text-center text-sm transition hover:border-[var(--line-strong)] hover:bg-surface-0"
        >
          <div className="font-medium">Henüz bağlantı yok</div>
          <div className="mt-0.5 text-xs text-muted">Bir servis ya da Supabase projesi bağla.</div>
        </button>
      ) : (
        <div className="space-y-2">
          {project &&
            card({
              key: `project:${project.slug}`,
              brand: 'supabase',
              kind: 'supabase',
              name: project.name,
              type: 'Supabase projesi',
              where: serverLabel(project.server, project.serverName),
              to: `/projects/${project.slug}`,
              names: [...SUPABASE_NAMES, ...(value.supabaseSecret ? SUPABASE_SECRET_NAMES : [])],
              unlink: { supabaseProject: '' },
              extra: (
                <Toggle
                  checked={value.supabaseSecret}
                  onChange={(v) => save('secret', { supabaseSecret: v })}
                  label="Secret anahtarı da ekle"
                  hint="SUPABASE_SECRET_KEY ve SUPABASE_SERVICE_ROLE_KEY; RLS'i atlar. Yalnızca sunucu tarafı kod için."
                />
              ),
            })}
          {linkedDbs.map((s) =>
            card({
              key: `service:${s.slug}`,
              brand: s.template,
              kind: 'service',
              name: s.name,
              type: s.templateName,
              where: serverLabel(s.server, s.serverName),
              to: `/services/${s.slug}`,
              names: serviceNames(s, linkedDbs),
              unlink: { services: value.services.filter((x) => x !== s.slug) },
            }),
          )}
        </div>
      )}
      <ErrorBox error={err} />
      {changed && (
        <Notice tone="info">
          <span className="flex flex-wrap items-center justify-between gap-2">
            <span>Bağlantılar kaydedildi; bir sonraki deploy'da geçerli olur.</span>
            <Button
              type="button"
              className="!px-2.5 !py-1 text-xs"
              loading={deploying}
              onClick={async () => {
                setDeploying(true);
                try {
                  await api(`/apps/${slug}/deploy`, { method: 'POST' });
                  setChanged(false);
                  reload();
                } catch (e) {
                  setErr((e as Error).message);
                } finally {
                  setDeploying(false);
                }
              }}
            >
              Şimdi deploy et
            </Button>
          </span>
        </Notice>
      )}

      <Modal open={picking} onClose={() => setPicking(false)} title="Bağla">
        <div className="space-y-3">
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()}
            placeholder="Servis ya da Supabase projesi ara"
            autoFocus
          />
          {project && (
            <div className="text-xs text-muted">
              Bir Supabase projesi seçersen “{project.name}” bağlantısının yerini alır.
            </div>
          )}
          {!shown.length ? (
            <p className="py-2 text-sm text-muted">
              {candidates.length ? 'Eşleşen yok.' : 'Bağlanacak başka bir şey yok.'}
            </p>
          ) : (
            <div className="max-h-[50vh] space-y-1.5 overflow-auto">
              {shown.map((c) => (
                <div key={c.key} className="flex items-center gap-3 rounded-row border border-line p-2.5">
                  <LinkIcon brand={c.brand} kind={c.kind} />
                  <div className={`min-w-0 flex-1 ${c.blocked ? 'opacity-60' : ''}`}>
                    <div className="truncate text-sm font-medium">{c.name}</div>
                    <div className="truncate text-xs text-muted">
                      {c.blocked ?? (multi ? `${c.type} · ${c.where}` : c.type)}
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="primary"
                    className="!px-3 !py-1 text-xs"
                    disabled={!!c.blocked}
                    loading={busy === c.key}
                    onClick={() => link(c)}
                  >
                    Bağla
                  </Button>
                </div>
              ))}
            </div>
          )}
          <div className="flex flex-wrap gap-x-4 gap-y-1 border-t border-line pt-3 text-xs text-muted">
            <Link className="hover:text-[var(--text)] hover:underline" to="/services?new=1">
              + Yeni servis
            </Link>
            <Link className="hover:text-[var(--text)] hover:underline" to="/supabase?new=1">
              + Yeni Supabase projesi
            </Link>
          </div>
        </div>
      </Modal>
    </Section>
  );
}

/** Değişkenler tab: names (never values) the links add, per link. */
export function LinkedEnv({ slug, sources }: { slug: string; sources: EnvSource[] }) {
  if (!sources.length) return null;
  return (
    <div className="space-y-2 rounded-inner border border-line p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="text-[13px] font-medium">Bağlantılardan gelen değişkenler</div>
        <Link to={`/apps/${slug}/settings`} className="text-xs text-muted hover:text-[var(--text)] hover:underline">
          Bağlantıları düzenle
        </Link>
      </div>
      {sources.map((s) => (
        <div key={`${s.kind}:${s.slug}`} className="flex flex-col gap-1.5 sm:flex-row sm:items-start sm:gap-3">
          <Link
            to={s.kind === 'supabase' ? `/projects/${s.slug}` : `/services/${s.slug}`}
            className="flex w-44 shrink-0 items-center gap-1.5 truncate text-xs hover:underline"
          >
            <span style={{ color: KIND_COLOR[s.kind] }} className="inline-flex">
              <KindIcon kind={s.kind} size={12} />
            </span>
            <span className="truncate">{s.name}</span>
          </Link>
          <EnvChips names={s.names} dim />
        </div>
      ))}
      <div className="text-xs text-muted">Salt okunur; aynı adla burada tanımladığın değer önceliklidir.</div>
    </div>
  );
}
