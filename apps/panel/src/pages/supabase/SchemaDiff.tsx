// Bringing schema changes from one project to another.

import { useState, type FormEvent } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { api, errorText, type Project } from '../../lib/api.ts';
import { formatNumber } from '../../i18n/format.ts';
import {
  Button,
  EmptyState,
  ErrorBox,
  Field,
  LoadGate,
  Modal,
  Notice,
  SettingsSection,
  Toggle,
  usePoll,
} from '../../components/ui/index.ts';
import { CodeBlock } from '../../components/CodeBlock.tsx';

type Plan = { id: string; empty: boolean; sql: string; actions: number; hazards: string[] };

// Staging -> live: show the schema changes of another project (a copy) as
// SQL and apply them here after a backup.
export function SchemaDiffSection({ p, id }: { p: Project; id?: string }) {
  const { t } = useTranslation(['projects', 'common']);
  const { data, error, reload } = usePoll(() => api<{ projects: Project[] }>('/projects'), 0);
  const [source, setSource] = useState('');
  const [plan, setPlan] = useState<Plan | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // After applying: the name of the backup taken first ('' when there was none).
  const [done, setDone] = useState<string | null>(null);
  const [allowLoss, setAllowLoss] = useState(false);
  // Applying asks for the project's short name, typed, in a dialog.
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [applyErr, setApplyErr] = useState<string | null>(null);
  const others = (data?.projects ?? []).filter((x) => x.slug !== p.slug && x.status === 'running');
  const dropsData = plan && /\bdrop\s+(table|column|schema)\b/i.test(plan.sql);
  const make = async () => {
    setBusy('plan');
    setErr(null);
    setDone(null);
    setPlan(null);
    try {
      setPlan(await api<Plan>(`/projects/${p.slug}/schema-diff`, { method: 'POST', body: { source } }));
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const openConfirm = () => {
    setTyped('');
    setApplyErr(null);
    setConfirmOpen(true);
  };
  const apply = async (e: FormEvent) => {
    e.preventDefault();
    if (typed !== p.slug || !plan) return;
    setBusy('apply');
    setApplyErr(null);
    try {
      const r = await api<{ backup: string | null }>(`/projects/${p.slug}/schema-diff/${plan.id}/apply`, {
        method: 'POST',
        body: { confirm: p.slug, source, allowDataLoss: allowLoss },
      });
      setDone(r.backup ?? '');
      setPlan(null);
      setConfirmOpen(false);
    } catch (e2) {
      setApplyErr(errorText(e2));
    } finally {
      setBusy(null);
    }
  };
  return (
    <SettingsSection id={id} title={t('schema.title')} desc={t('schema.desc')}>
      {!data ? (
        <LoadGate error={error} onRetry={reload} variant="section" />
      ) : others.length === 0 ? (
        <EmptyState size="compact" icon="layers" title={t('schema.empty')} description={t('schema.emptyHint')} />
      ) : (
        <div className="flex flex-wrap gap-2">
          <select
            value={source}
            onChange={(e) => (setSource(e.target.value), setPlan(null))}
            className="!w-auto min-w-56"
          >
            <option value="">{t('schema.source')}</option>
            {others.map((x) => (
              <option key={x.slug} value={x.slug}>
                {x.name} ({x.slug})
              </option>
            ))}
          </select>
          <Button onClick={make} loading={busy === 'plan'} disabled={!source}>
            {t('schema.show')}
          </Button>
        </div>
      )}
      {plan && plan.empty && <Notice tone="ok">{t('schema.same')}</Notice>}
      {plan && !plan.empty && (
        <>
          <div className="text-sm">
            <Trans
              t={t}
              i18nKey="schema.summary"
              count={plan.actions}
              values={{ n: formatNumber(plan.actions), target: p.slug, source }}
              components={{ b: <b className="num" /> }}
            />
          </div>
          <CodeBlock lang="sql" title={t('schema.sqlTitle')} maxHeight="24rem" code={plan.sql} />
          {dropsData && (
            <Notice tone="warn">
              {t('schema.dropsData')}
              <div className="mt-2">
                <Toggle checked={allowLoss} onChange={setAllowLoss} label={t('schema.allowLoss')} />
              </div>
            </Notice>
          )}
          <div className="flex justify-end">
            <Button
              variant="danger"
              onClick={openConfirm}
              loading={busy === 'apply'}
              disabled={!!dropsData && !allowLoss}
            >
              {t('schema.apply', { name: p.name })}
            </Button>
          </div>
        </>
      )}
      <ErrorBox error={err} />
      {done !== null && (
        <Notice tone="ok">{done ? t('schema.appliedBackup', { backup: done }) : t('schema.applied')}</Notice>
      )}

      <Modal
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        title={t('schema.confirmTitle', { name: p.name })}
      >
        <form className="space-y-4" onSubmit={apply}>
          <Notice tone="warn">{t('schema.confirmBody', { name: p.name })}</Notice>
          <Field label={t('delete.typeSlug', { slug: p.slug })}>
            <input value={typed} onChange={(e) => setTyped(e.target.value)} autoFocus />
          </Field>
          <ErrorBox error={applyErr} />
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={() => setConfirmOpen(false)}>
              {t('common:actions.cancel')}
            </Button>
            <Button variant="danger" type="submit" disabled={typed !== p.slug} loading={busy === 'apply'}>
              {t('common:actions.apply')}
            </Button>
          </div>
        </form>
      </Modal>
    </SettingsSection>
  );
}
