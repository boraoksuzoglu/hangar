// The list of Supabase projects, and creating one.

import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ComponentsPicker, DEFAULT_COMPONENTS, estimateMb, type Components } from './SupabaseComponents.tsx';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { api, errorText, fmtMem, type Project } from '../../lib/api.ts';
import { formatDate, formatMb } from '../../i18n/format.ts';
import { useAppState } from '../../lib/app-state.ts';
import { DomainCheck, fullDomain } from '../../components/DomainCheck.tsx';
import { BrandLogo, brandGlow } from '../../components/brands.tsx';
import { RestoreFromBackupButton } from '../backups/Backups.tsx';
import { GroupFilter, GroupTag, matchGroup, type GroupRef } from '../../components/groups/index.ts';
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
} from '../../components/ui/index.ts';

export function ProjectsPage() {
  const { t } = useTranslation(['projects', 'common']);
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
          <h1 className="text-4xl font-light tracking-tight">{t('list.title')}</h1>
          <p className="text-sm text-muted">
            {t('common:counts.project', { count: projects.length })}
            {total > 0 && <> · {t('list.totalMemory', { size: fmtMem(total) })}</>}
          </p>
        </div>
        <div className="flex gap-2">
          {state.user?.role === 'admin' && (
            <Link to="/migrate">
              <Button>{t('list.migrate')}</Button>
            </Link>
          )}
          <RestoreFromBackupButton />
          <Button variant="primary" onClick={() => setOpen(true)}>
            {t('list.new')}
          </Button>
        </div>
      </div>

      {all.length > 0 && <GroupFilter items={all} value={group} onChange={setGroup} onGroupsChange={reload} />}
      {data ? <ErrorBox error={error} /> : <LoadGate error={error} onRetry={reload} variant="cards" />}
      {data && all.length === 0 && (
        <EmptyState
          icon={<BrandLogo id="supabase" size={20} />}
          title={t('list.empty.title')}
          description={t('list.empty.desc')}
          action={{ label: t('list.new'), onClick: () => setOpen(true) }}
          secondary={state.user?.role === 'admin' ? { label: t('list.empty.migrate'), to: '/migrate' } : undefined}
        />
      )}
      {all.length > 0 && projects.length === 0 && (
        <EmptyState
          size="compact"
          icon="search"
          title={t('list.emptyGroup')}
          action={{ label: t('common:actions.showAll'), onClick: () => setGroup('') }}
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
                      {t('list.updateBadge')}
                    </span>
                  )}
                </>
              }
              value={splitMem(p.memBytes)[0]}
              unit={splitMem(p.memBytes)[1]}
              label={t('common:fields.memory')}
              meta={
                <>
                  {p.lastBackupAt !== undefined && (
                    <div>
                      {p.lastBackupAt
                        ? t('list.backup', { date: formatDate(p.lastBackupAt, 'date') })
                        : t('list.noBackup')}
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

// A short name from a project name: accents dropped (Turkish letters become
// their plain Latin ones, the dotless i too), then anything else becomes a hyphen.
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

function NewProjectModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useTranslation(['projects', 'common']);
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
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title={t('create.title')}>
      <form className="space-y-4" onSubmit={submit}>
        <Field label={t('create.name')}>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t('create.namePlaceholder')}
            required
            autoFocus
          />
        </Field>
        <Field label={t('common:fields.shortName')} hint={t('create.slugHint')}>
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
        <Field
          label={t('common:fields.domain')}
          hint={
            <>
              {t('create.domainHint')}
              {state.domainSuffix ? (
                <>
                  {' '}
                  {t('create.domainDefault', {
                    domain: suggested || `${t('create.slugExample')}.${state.domainSuffix}`,
                  })}
                </>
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
        <Field label={t('create.components')} hint={t('create.componentsHint')} group>
          <ComponentsPicker value={components} onChange={setComponents} />
        </Field>
        <ServerPicker
          value={server}
          onChange={setServer}
          hint={t('create.estimate', { size: formatMb(estimateMb(components)) })}
        />
        <Notice>{t('create.setupTime')}</Notice>
        <ErrorBox error={error} />
        <div className="flex justify-end gap-2">
          <Button type="button" onClick={onClose}>
            {t('common:actions.cancel')}
          </Button>
          <Button variant="primary" type="submit" loading={busy}>
            {t('common:actions.create')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
