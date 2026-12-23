// Its backups.

import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errorText, fmtBytes } from '../../lib/api.ts';
import { formatDate } from '../../i18n/format.ts';
import { Button, EmptyState, ErrorBox, Field, LoadGate, Modal, Notice, usePoll } from '../../components/ui/index.ts';
import { type ServiceItem, Section } from './shared.tsx';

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

export function BackupsSection({ s }: { s: ServiceItem }) {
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
