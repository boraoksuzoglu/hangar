// i18n-pending: projects — strings here are not translated yet; translate them, then delete this line.
import { useEffect, useState, type FormEvent } from 'react';
import { ComponentsPicker, DEFAULT_COMPONENTS, estimateMb, type Components } from '../SupabaseComponents.tsx';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { api, fmtMem, type Project } from '../api.ts';
import { useAppState } from '../App.tsx';
import { DomainCheck, fullDomain } from '../DomainCheck.tsx';
import { BrandLogo, brandGlow } from '../brands.tsx';
import { RestoreFromBackupButton } from './Backups.tsx';
import { GroupFilter, GroupTag, matchGroup, type GroupRef } from '../Groups.tsx';
import {
  Button,
  EmptyState,
  ErrorBox,
  Field,
  LoadGate,
  Modal,
  Notice,
  ServerPicker,
  StatusBadge,
  usePoll,
  KIND_COLOR,
  TelemetryCard,
  splitMem,
} from '../ui.tsx';

export function ProjectsPage() {
  const { state } = useAppState();
  const [newParams, setNewParams] = useSearchParams();
  const [open, setOpen] = useState(newParams.get('new') === '1');
  useEffect(() => {
    if (newParams.get('new') === '1') {
      setOpen(true);
      setNewParams({}, { replace: true });
    }
  }, [newParams, setNewParams]);
  const { data, error, reload } = usePoll(() => api<{ projects: Project[] }>('/projects'), 5000);
  const [group, setGroup] = useState('');
  const all = (data?.projects ?? []) as (Project & { group?: GroupRef | null })[];
  const projects = all.filter((p) => matchGroup(p, group));
  const total = projects.reduce((s, p) => s + (p.memBytes ?? 0), 0);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-4xl font-light tracking-tight">Supabase projeleri</h1>
          <p className="text-sm text-muted">
            {projects.length} proje{total > 0 && <> · toplam bellek {fmtMem(total)}</>}
          </p>
        </div>
        <div className="flex gap-2">
          {state.user?.role === 'admin' && (
            <Link to="/migrate">
              <Button>supabase.com ⇄ Taşı</Button>
            </Link>
          )}
          <RestoreFromBackupButton />
          <Button variant="primary" onClick={() => setOpen(true)}>
            + Yeni proje
          </Button>
        </div>
      </div>

      {all.length > 0 && <GroupFilter items={all} value={group} onChange={setGroup} onGroupsChange={reload} />}
      {data ? <ErrorBox error={error} /> : <LoadGate error={error} onRetry={reload} variant="cards" />}
      {data && all.length === 0 && (
        <EmptyState
          icon={<BrandLogo id="supabase" size={20} />}
          title="Henüz proje yok"
          description="İlk Supabase projeni oluştur."
          action={{ label: '+ Yeni proje', onClick: () => setOpen(true) }}
          secondary={state.user?.role === 'admin' ? { label: "supabase.com'dan taşı", to: '/migrate' } : undefined}
        />
      )}
      {all.length > 0 && projects.length === 0 && (
        <EmptyState
          size="compact"
          icon="search"
          title="Bu grupta proje yok"
          action={{ label: 'Tümünü göster', onClick: () => setGroup('') }}
        />
      )}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {projects.map((p) => (
          <Link key={p.slug} to={`/projects/${p.slug}`}>
            <TelemetryCard
              color={brandGlow('supabase', KIND_COLOR.supabase)}
              icon={<BrandLogo id="supabase" size={18} />}
              title={p.name}
              subtitle={`${p.domain ?? p.url}${p.serverName ? ` · ${p.serverName}` : ''}`}
              status={<StatusBadge status={p.status} />}
              badge={
                <>
                  <GroupTag group={p.group} />
                  {p.upgradeAvailable && (
                    <span className="rounded-pill bg-[var(--accent)]/15 px-2 py-1 text-[11px] font-medium text-[var(--accent-text)]">
                      güncelleme
                    </span>
                  )}
                </>
              }
              value={splitMem(p.memBytes)[0]}
              unit={splitMem(p.memBytes)[1]}
              label="Bellek"
              meta={
                <>
                  {p.lastBackupAt !== undefined && (
                    <div>
                      yedek{' '}
                      {p.lastBackupAt
                        ? new Date(p.lastBackupAt.replace(' ', 'T') + 'Z').toLocaleDateString('tr-TR')
                        : 'yok'}
                    </div>
                  )}
                  {state.user?.role === 'admin' && p.ownerEmail && <div className="truncate">{p.ownerEmail}</div>}
                </>
              }
            />
          </Link>
        ))}
      </div>

      <NewProjectModal open={open} onClose={() => setOpen(false)} />
    </div>
  );
}

const slugify = (s: string) =>
  s
    .toLowerCase()
    .replaceAll('ı', 'i')
    .replaceAll('ğ', 'g')
    .replaceAll('ü', 'u')
    .replaceAll('ş', 's')
    .replaceAll('ö', 'o')
    .replaceAll('ç', 'c')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .replace(/-+$/, '')
    .slice(0, 32);

function NewProjectModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { state } = useAppState();
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [domain, setDomain] = useState('');
  const [server, setServer] = useState('');
  const [components, setComponents] = useState<Components>(DEFAULT_COMPONENTS);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const effectiveSlug = slugTouched ? slug : slugify(name);
  const suggested = state.domainSuffix && effectiveSlug ? `${effectiveSlug}.${state.domainSuffix}` : '';

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ project: Project }>('/projects', {
        method: 'POST',
        body: { name, slug: effectiveSlug, domain: domain || suggested, server, components },
      });
      onClose();
      navigate(`/projects/${r.project.slug}`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="Yeni proje">
      <form className="space-y-4" onSubmit={submit}>
        <Field label="Proje adı">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Benim uygulamam"
            required
            autoFocus
          />
        </Field>
        <Field label="Kısa ad" hint="Değiştirilemez. Küçük harf, rakam ve tire.">
          <input
            value={effectiveSlug}
            onChange={(e) => {
              setSlugTouched(true);
              setSlug(e.target.value.toLowerCase());
            }}
            pattern="[a-z][a-z0-9-]{1,30}[a-z0-9]"
            required
          />
        </Field>
        <Field
          label="Alan adı"
          hint={
            <>
              API ve Studio bu adreste çalışır.
              {state.domainSuffix ? (
                <> Boş bırakılırsa {suggested || `kisa-ad.${state.domainSuffix}`} kullanılır.</>
              ) : null}
            </>
          }
        >
          <input
            value={domain}
            onChange={(e) => setDomain(e.target.value.toLowerCase().trim())}
            placeholder={suggested || 'api.example.com'}
          />
        </Field>
        <DomainCheck domain={fullDomain(domain, state.domainSuffix, suggested)} server={server} />
        <Field label="Bileşenler" hint="Sonradan değiştirilebilir." group>
          <ComponentsPicker value={components} onChange={setComponents} />
        </Field>
        <ServerPicker value={server} onChange={setServer} hint={`Tahmini bellek: ~${estimateMb(components)} MB`} />
        <Notice>Kurulum 1-2 dakika sürer.</Notice>
        <ErrorBox error={error} />
        <div className="flex justify-end gap-2">
          <Button type="button" onClick={onClose}>
            Vazgeç
          </Button>
          <Button variant="primary" type="submit" loading={busy}>
            Oluştur
          </Button>
        </div>
      </form>
    </Modal>
  );
}
