// Upgrading the Supabase version of a project.

import { useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { api, errorText, type Project } from '../../lib/api.ts';
import { formatDate } from '../../i18n/format.ts';
import {
  Button,
  ErrorBox,
  LoadGate,
  Modal,
  Notice,
  SettingsSection,
  Spinner,
  Toggle,
  usePoll,
} from '../../components/ui/index.ts';

type Version = { version: string | null; commit: string; date: string };
type Plan = {
  current: Version | null;
  available: Version;
  upToDate: boolean;
  incomplete: boolean;
  changes: { service: string; from: string | null; to: string | null }[];
  envAdded: string[];
  notes: { version: string; breaking: boolean; requires: string[]; guide: string | null }[];
  blocked: string | null;
  backupConfigured: boolean;
};

const tag = (image: string | null) => (image ? image.slice(image.lastIndexOf(':') + 1) : '—');
// A version and its release date ("v1.25.04 · April 3, 2025"), or the date alone.
const fmt = (v: Version) => (v.version ? `v${v.version} · ${formatDate(v.date, 'long')}` : formatDate(v.date, 'long'));
const link = (v: Version) =>
  v.version
    ? `https://github.com/supabase/supabase/releases/tag/self-hosted/v${v.version}`
    : `https://github.com/supabase/supabase/tree/${v.commit}/docker`;
const changelog = (v: Version) => `https://github.com/supabase/supabase/blob/${v.commit}/docker/CHANGELOG.md`;

const NAMES: Record<string, string> = {
  db: 'Postgres',
  auth: 'Auth (GoTrue)',
  rest: 'REST (PostgREST)',
  realtime: 'Realtime',
  storage: 'Storage',
  meta: 'postgres-meta',
  studio: 'Studio',
  'api-gw': 'API gateway',
  kong: 'API gateway (Kong)',
  imgproxy: 'imgproxy',
  functions: 'Edge Functions',
  supavisor: 'Pooler (Supavisor)',
};

export function UpgradeSection({ p, reload, id }: { p: Project; reload: () => void; id?: string }) {
  const { t } = useTranslation(['projects', 'common']);
  const {
    data,
    error,
    reload: reloadPlan,
  } = usePoll(() => api<Plan>(`/projects/${p.slug}/upgrade`), p.status === 'upgrading' ? 5000 : 0, [p.slug, p.status]);
  const [open, setOpen] = useState(false);
  const [ack, setAck] = useState(false);
  const [backup, setBackup] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const go = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api(`/projects/${p.slug}/upgrade`, { method: 'POST', body: { skipBackup: !backup } });
      setOpen(false);
      reload();
      reloadPlan();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSection
      id={id}
      title={t('upgrade.title')}
      desc={t('upgrade.desc')}
      aside={
        data &&
        !data.upToDate &&
        !data.blocked &&
        p.status !== 'upgrading' && (
          <span className="shrink-0 rounded-pill bg-brand-500/10 px-2.5 py-1 text-xs font-medium text-[var(--accent-text)]">
            {t('upgrade.available')}
          </span>
        )
      }
    >
      {data && <ErrorBox error={error} />}
      {!data ? (
        <LoadGate error={error} onRetry={reloadPlan} variant="section" />
      ) : (
        <>
          <div className="grid gap-3 text-sm sm:grid-cols-2">
            <div>
              <div className="text-xs text-muted">{t('upgrade.current')}</div>
              <div>
                {data.current ? (
                  <a className="hover:underline" href={link(data.current)} target="_blank" rel="noreferrer">
                    {fmt(data.current)}
                  </a>
                ) : (
                  t('upgrade.unknown')
                )}
              </div>
            </div>
            <div>
              <div className="text-xs text-muted">{t('upgrade.latest')}</div>
              <a className="hover:underline" href={link(data.available)} target="_blank" rel="noreferrer">
                {fmt(data.available)}
              </a>
            </div>
          </div>

          {p.status === 'upgrading' ? (
            <Notice>
              <span className="inline-flex items-center gap-2">
                <Spinner /> {p.statusMessage || t('upgrade.updating')}
              </span>
            </Notice>
          ) : data.upToDate ? (
            <Notice tone="ok">{t('upgrade.upToDate')}</Notice>
          ) : data.blocked ? (
            <Notice tone="warn">
              {t('upgrade.blocked')}
              <div className="mt-1 font-mono text-xs">{data.blocked}</div>
            </Notice>
          ) : (
            <>
              {data.changes.length > 0 && (
                <table className="w-full text-sm">
                  <thead className="text-left text-xs text-muted">
                    <tr className="border-b border-line">
                      <th className="py-1.5 font-medium">{t('upgrade.table.component')}</th>
                      <th className="py-1.5 font-medium">{t('upgrade.table.current')}</th>
                      <th className="py-1.5 font-medium">{t('upgrade.table.next')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.changes.map((c) => (
                      <tr key={c.service} className="border-b border-line last:border-0">
                        <td className="py-1.5">{NAMES[c.service] ?? c.service}</td>
                        <td className="py-1.5 font-mono text-xs text-muted">{tag(c.from)}</td>
                        <td className="py-1.5 font-mono text-xs">{tag(c.to)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {data.changes.length === 0 && <p className="text-sm text-muted">{t('upgrade.configOnly')}</p>}
              {data.incomplete && (
                <Notice tone="warn">
                  <Trans t={t} i18nKey="upgrade.incomplete" components={{ b: <b /> }} />
                </Notice>
              )}
              {data.notes.length > 0 && (
                <div className="space-y-2 rounded-inner border border-line p-3">
                  <div className="text-sm font-medium">{t('upgrade.notes')}</div>
                  {data.notes.map((n) => (
                    <div key={n.version} className="text-sm">
                      <div className="font-medium">
                        {`v${n.version}`}
                        {n.breaking && (
                          <span className="ml-2 rounded-pill bg-[var(--warn)]/15 px-1.5 py-0.5 text-xs text-[var(--warn-text)]">
                            {t('upgrade.breaking')}
                          </span>
                        )}
                      </div>
                      <ul className="list-disc space-y-0.5 pl-5 text-xs text-muted">
                        {n.requires.map((r, i) => (
                          <li key={i}>{r}</li>
                        ))}
                      </ul>
                      {n.guide && (
                        <a className="text-xs underline" href={n.guide} target="_blank" rel="noreferrer">
                          {t('upgrade.guide')}
                        </a>
                      )}
                    </div>
                  ))}
                  <a className="text-xs underline" href={changelog(data.available)} target="_blank" rel="noreferrer">
                    {t('upgrade.allChanges')}
                  </a>
                </div>
              )}
              {data.envAdded.length > 0 && (
                <p className="text-sm text-muted">
                  {t('upgrade.envAdded')} <span className="font-mono text-xs">{data.envAdded.join(', ')}</span>
                </p>
              )}
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="primary"
                  disabled={p.busy || !(p.status === 'running' || (p.status === 'error' && data.incomplete))}
                  onClick={() => {
                    setAck(false);
                    setOpen(true);
                  }}
                >
                  {data.incomplete ? t('common:actions.retry') : t('common:actions.update')}
                </Button>
                {p.status !== 'running' && !data.incomplete && (
                  <span className="self-center text-xs text-muted">{t('upgrade.mustRun')}</span>
                )}
              </div>
            </>
          )}
        </>
      )}

      <Modal open={open} onClose={() => setOpen(false)} title={t('upgrade.confirmTitle', { name: p.name })}>
        <div className="space-y-4 text-sm">
          <ul className="list-disc space-y-1 pl-5 text-muted">
            <li>{t('upgrade.steps.pull')}</li>
            <li>{t('upgrade.steps.restart')}</li>
            <li>{t('upgrade.steps.kept')}</li>
            <li>{t('upgrade.steps.rollback')}</li>
            <li>{t('upgrade.steps.oneWay')}</li>
          </ul>
          {data?.backupConfigured ? (
            <Toggle
              checked={backup}
              onChange={setBackup}
              label={t('upgrade.backupFirst')}
              hint={t('upgrade.backupFirstHint')}
            />
          ) : (
            <Notice tone="warn">{t('upgrade.noBackup')}</Notice>
          )}
          {data?.notes.some((n) => n.breaking) && (
            <label className="flex items-start gap-2">
              <input type="checkbox" className="mt-1" checked={ack} onChange={(e) => setAck(e.target.checked)} />
              <span>{t('upgrade.ackBreaking')}</span>
            </label>
          )}
          <ErrorBox error={err} />
          <div className="flex justify-end gap-2">
            <Button onClick={() => setOpen(false)}>{t('common:actions.cancel')}</Button>
            <Button
              variant="primary"
              loading={busy}
              onClick={go}
              disabled={!!data?.notes.some((n) => n.breaking) && !ack}
            >
              {t('common:actions.update')}
            </Button>
          </div>
        </div>
      </Modal>
    </SettingsSection>
  );
}
