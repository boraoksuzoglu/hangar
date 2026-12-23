// Copying, stopping and deleting the project.

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MoveCard } from '../../components/MoveCard.tsx';
import { FailoverCard } from '../../components/Failover.tsx';
import { StorageFiles } from './StorageFiles.tsx';
import { useNavigate } from 'react-router';
import { api, errorText, type Project } from '../../lib/api.ts';
import { useAppState } from '../../lib/app-state.ts';
import { DomainCheck, fullDomain } from '../../components/DomainCheck.tsx';
import { DomainsSection } from '../domains/Domains.tsx';
import { UpgradeSection } from './Upgrade.tsx';
import { LimitsSection } from './Limits.tsx';
import { SchemaDiffSection } from './SchemaDiff.tsx';
import {
  Button,
  ErrorBox,
  Field,
  Modal,
  Notice,
  SettingsStack,
  useSideNavSections,
} from '../../components/ui/index.ts';
import { Features } from './ProjectFeatures.tsx';
import { Section } from './shared.tsx';

export function Danger({ p, reload }: { p: Project; reload: () => void }) {
  const { t } = useTranslation(['projects', 'common', 'failover']);
  const navigate = useNavigate();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [delOpen, setDelOpen] = useState(false);
  const [confirm, setConfirm] = useState('');

  // Manage is long: its sections are listed under it in the side navigation
  // (only the ones on the page: moving needs a second server, for example).
  useSideNavSections([
    { label: t('manage.sections.components'), anchor: 'p-components' },
    { label: t('files.title'), anchor: 'p-files' },
    { label: t('failover:app.title'), anchor: 'p-failover' },
    { label: t('common:fields.server'), anchor: 'p-move' },
    { label: t('manage.sections.domains'), anchor: 'p-domains' },
    { label: t('common:fields.version'), anchor: 'p-version' },
    { label: t('manage.sections.limits'), anchor: 'p-limits' },
    { label: t('manage.sections.clone'), anchor: 'p-clone' },
    { label: t('manage.sections.schema'), anchor: 'p-schema' },
    { label: t('delete.title'), anchor: 'p-delete' },
  ]);
  return (
    <SettingsStack>
      <Features id="p-components" slug={p.slug} />
      <StorageFiles id="p-files" slug={p.slug} />
      <FailoverCard id="p-failover" kind="project" slug={p.slug} onChange={reload} />
      <MoveCard id="p-move" kind="project" slug={p.slug} current={p.serverName ?? null} onMoved={reload} />
      <DomainsSection id="p-domains" p={p} />
      <UpgradeSection id="p-version" p={p} reload={reload} />

      <LimitsSection id="p-limits" p={p} />

      <CloneSection id="p-clone" p={p} />

      <SchemaDiffSection id="p-schema" p={p} />

      <Section id="p-delete" title={t('delete.title')} desc={t('delete.desc')}>
        <Button variant="danger" onClick={() => setDelOpen(true)} disabled={p.busy}>
          {t('delete.title')}
        </Button>
      </Section>

      <Modal open={delOpen} onClose={() => setDelOpen(false)} title={t('common:confirm.delete', { name: p.name })}>
        <form
          className="space-y-4"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy('delete');
            setError(null);
            try {
              await api(`/projects/${p.slug}`, { method: 'DELETE', body: { confirm } });
              navigate('/supabase');
            } catch (err) {
              setError(errorText(err));
            } finally {
              setBusy(null);
            }
          }}
        >
          <Notice tone="warn">{t('delete.warning')}</Notice>
          <Field label={t('delete.typeSlug', { slug: p.slug })}>
            <input value={confirm} onChange={(e) => setConfirm(e.target.value)} autoFocus />
          </Field>
          <ErrorBox error={error} />
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={() => setDelOpen(false)}>
              {t('common:actions.cancel')}
            </Button>
            <Button variant="danger" type="submit" disabled={confirm !== p.slug} loading={busy === 'delete'}>
              {t('delete.submit')}
            </Button>
          </div>
        </form>
      </Modal>
    </SettingsStack>
  );
}

function CloneSection({ p, id }: { p: Project; id?: string }) {
  const { t } = useTranslation(['projects', 'common']);
  const navigate = useNavigate();
  const { state } = useAppState();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(() => t('clone.defaultName', { name: p.name }));
  const [slug, setSlug] = useState(() => `${p.slug}-${t('clone.slugSuffix')}`.slice(0, 32));
  const [domain, setDomain] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <Section id={id} title={t('clone.title')} desc={t('clone.desc')}>
      <Button onClick={() => setOpen(true)} disabled={p.busy || !['running', 'stopped'].includes(p.status)}>
        {t('clone.open')}
      </Button>
      <Modal open={open} onClose={() => setOpen(false)} title={t('clone.modalTitle', { name: p.name })}>
        <form
          className="space-y-4"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setErr(null);
            try {
              await api(`/projects/${p.slug}/clone`, { method: 'POST', body: { name, slug, domain } });
              navigate(`/projects/${slug}`);
            } catch (e2) {
              setErr(errorText(e2));
            } finally {
              setBusy(false);
            }
          }}
        >
          <Field label={t('common:fields.name')}>
            <input value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label={t('common:fields.shortName')}>
            <input value={slug} onChange={(e) => setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))} />
          </Field>
          <Field
            label={t('common:fields.address')}
            hint={
              state.domainSuffix
                ? t('clone.addressHint', { domain: `${slug || t('create.slugExample')}.${state.domainSuffix}` })
                : undefined
            }
          >
            <input
              value={domain}
              onChange={(e) => setDomain(e.target.value.toLowerCase().trim())}
              placeholder={state.domainSuffix ? `${slug}.${state.domainSuffix}` : 'staging.example.com'}
            />
          </Field>
          <DomainCheck
            domain={fullDomain(
              domain,
              state.domainSuffix,
              state.domainSuffix && slug ? `${slug}.${state.domainSuffix}` : '',
            )}
            server={p.serverName ?? ''}
          />
          <Notice>{t('clone.note')}</Notice>
          <ErrorBox error={err} />
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={() => setOpen(false)}>
              {t('common:actions.cancel')}
            </Button>
            <Button variant="primary" type="submit" loading={busy}>
              {t('clone.submit')}
            </Button>
          </div>
        </form>
      </Modal>
    </Section>
  );
}
