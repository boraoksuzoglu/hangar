// Logs, and stopping, moving or deleting the app.

import { useState } from 'react';
import { FailoverCard } from '../../components/Failover.tsx';
import { MoveCard } from '../../components/MoveCard.tsx';
import { useNavigate } from 'react-router';
import { useTranslation } from 'react-i18next';
import { api, ApiError, errorText } from '../../lib/api.ts';
import {
  Button,
  ErrorBox,
  Field,
  LogBox,
  Modal,
  Notice,
  SettingsStack,
  Toggle,
  usePoll,
} from '../../components/ui/index.ts';
import { type AppItem } from './Apps.tsx';
import { Section } from './AppSection.tsx';

export function RuntimeLogs({ slug }: { slug: string }) {
  const { t } = useTranslation(['apps', 'common']);
  const { data, error, reload } = usePoll(() => api<{ text: string }>(`/apps/${slug}/logs?lines=300`), 5000, [slug]);
  return (
    <Section
      wide
      title={t('logs.title')}
      desc={t('logs.desc')}
      right={<Button onClick={reload}>{t('common:actions.refresh')}</Button>}
    >
      <ErrorBox error={error} />
      <LogBox>{data?.text || t('logs.empty')}</LogBox>
    </Section>
  );
}

export function Manage({ a, reload }: { a: AppItem; reload: () => void }) {
  const { t } = useTranslation(['apps', 'common']);
  const navigate = useNavigate();
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [del, setDel] = useState(false);
  const [confirmText, setConfirmText] = useState('');
  const [skipBackup, setSkipBackup] = useState(false);
  // Only offered when the last backup of its folders failed.
  const [backupFailed, setBackupFailed] = useState(false);
  const keeps = (a.folders ?? []).length > 0;

  return (
    <SettingsStack>
      <FailoverCard slug={a.slug} onChange={reload} />
      <MoveCard kind="app" slug={a.slug} current={a.serverName ?? null} folders={keeps} />
      <Section title={t('manage.delete.title')} desc={t('manage.delete.desc')}>
        <Button variant="danger" onClick={() => setDel(true)} disabled={a.building}>
          {t('manage.delete.title')}
        </Button>
      </Section>
      <Modal open={del} onClose={() => setDel(false)} title={t('common:confirm.delete', { name: a.name })}>
        <form
          className="space-y-4"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy('delete');
            try {
              await api(`/apps/${a.slug}`, {
                method: 'DELETE',
                body: { confirm: confirmText, ...(skipBackup ? { skipBackup: true } : {}) },
              });
              navigate('/apps');
            } catch (e2) {
              setErr(errorText(e2));
              if (e2 instanceof ApiError && e2.code === 'APP_LAST_BACKUP_FAILED') setBackupFailed(true);
            } finally {
              setBusy(null);
            }
          }}
        >
          {keeps && <Notice tone="warn">{t('manage.delete.folders')}</Notice>}
          <Field label={t('manage.delete.confirmLabel', { slug: a.slug })}>
            <input value={confirmText} onChange={(e) => setConfirmText(e.target.value)} autoFocus />
          </Field>
          {backupFailed && (
            <Toggle
              checked={skipBackup}
              onChange={setSkipBackup}
              label={t('manage.delete.skipBackup')}
              hint={t('manage.delete.skipBackupHint')}
            />
          )}
          <ErrorBox error={err} />
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={() => setDel(false)}>
              {t('common:actions.cancel')}
            </Button>
            <Button variant="danger" type="submit" disabled={confirmText !== a.slug} loading={busy === 'delete'}>
              {t('manage.delete.submit')}
            </Button>
          </div>
        </form>
      </Modal>
    </SettingsStack>
  );
}
