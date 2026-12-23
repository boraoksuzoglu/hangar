// App page → Folders: the paths whose content every deploy keeps, their data
// and its backups.
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errorText, fmtBytes } from '../../lib/api.ts';
import { formatDate } from '../../i18n/format.ts';
import {
  Button,
  EmptyState,
  ErrorBox,
  Field,
  LoadGate,
  Modal,
  Notice,
  SettingsStack,
  usePoll,
} from '../../components/ui/index.ts';
import { InstantTag, Section } from './AppSection.tsx';
import type { AppItem } from './Apps.tsx';

type Folder = { path: string; bytes: number | null; used: boolean; pending: boolean };
type BackupRow = {
  id: number;
  prefix: string | null;
  status: string;
  trigger: string;
  started_at: string;
  bytes: number;
  message: string;
};
type Data = {
  folders: Folder[];
  configured: boolean;
  history: BackupRow[];
  restore: { state: 'running' | 'ok' | 'error'; message: string; at: string } | null;
};

const TRIGGERS = ['nightly', 'manual', 'before-delete'] as const;
type Trigger = (typeof TRIGGERS)[number];
const isTrigger = (v: string): v is Trigger => (TRIGGERS as readonly string[]).includes(v);

const PATH_EXAMPLE = '/app/uploads';
/** Where a framework keeps what users upload. */
const USUAL: Record<string, string> = { laravel: '/app/storage/app' };

export function FoldersTab({ a, reload: reloadApp }: { a: AppItem; reload: () => void }) {
  const { t } = useTranslation(['apps', 'common']);
  // Followed while a long backup or restore goes on.
  const [active, setActive] = useState(false);
  const { data, error, reload } = usePoll(
    async () => {
      const d = await api<Data>(`/apps/${a.slug}/folders`);
      setActive(d.restore?.state === 'running' || d.history[0]?.status === 'running');
      return d;
    },
    active ? 4000 : 0,
    [a.slug, a.liveDeploymentId, a.building, active],
  );
  const [path, setPath] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [del, setDel] = useState<string | null>(null);
  const [confirm, setConfirm] = useState('');
  const [restoreOf, setRestoreOf] = useState<string | null>(null);
  const [identity, setIdentity] = useState('');

  const list = a.folders ?? [];
  const usual = USUAL[a.framework ?? ''];
  const act = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    setErr(null);
    try {
      await fn();
      reload();
      reloadApp();
      return true;
    } catch (e) {
      setErr(errorText(e));
      return false;
    } finally {
      setBusy(null);
    }
  };
  const save = (folders: string[]) => api(`/apps/${a.slug}`, { method: 'PATCH', body: { folders } });
  const add = async (p: string) => {
    if (await act('add', () => save([...list, p]))) setPath('');
  };
  const pending = data?.folders.some((f) => f.pending) ?? false;

  return (
    <SettingsStack>
      <Section
        title={t('folders.title')}
        badge={<InstantTag>{t('instant.saves')}</InstantTag>}
        desc={t('folders.desc')}
      >
        {pending && !a.building && (
          <Notice tone="warn">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span>{t('folders.pending')}</span>
              <Button
                loading={busy === 'deploy'}
                onClick={() => act('deploy', () => api(`/apps/${a.slug}/deploy`, { method: 'POST' }))}
              >
                {t('redeploy')}
              </Button>
            </div>
          </Notice>
        )}
        {!del && !restoreOf && <ErrorBox error={data ? (error ?? err) : err} />}
        {!data ? (
          <LoadGate error={error} onRetry={reload} variant="rows" count={2} />
        ) : data.folders.length === 0 ? (
          <EmptyState size="compact" icon="backup" title={t('folders.empty')} description={t('folders.emptyHint')} />
        ) : (
          <ul className="text-sm">
            {data.folders.map((f) => {
              const wanted = list.includes(f.path);
              return (
                <li
                  key={f.path}
                  className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-line py-2 last:border-0"
                >
                  <div className="min-w-0">
                    <code className="text-xs break-all">{f.path}</code>
                    <div className="text-xs text-muted">
                      {[
                        f.bytes === null ? null : fmtBytes(f.bytes),
                        f.pending
                          ? t(wanted ? 'folders.state.adding' : 'folders.state.removing')
                          : wanted
                            ? null
                            : t('folders.state.unused'),
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </div>
                  </div>
                  {wanted ? (
                    <Button
                      variant="ghost"
                      loading={busy === f.path}
                      onClick={() => act(f.path, () => save(list.filter((p) => p !== f.path)))}
                    >
                      {t('folders.remove')}
                    </Button>
                  ) : (
                    <span className="flex gap-1">
                      <Button variant="ghost" loading={busy === 'add'} onClick={() => add(f.path)}>
                        {t('folders.keepAgain')}
                      </Button>
                      {!f.used && (
                        <Button
                          variant="ghost"
                          onClick={() => {
                            setErr(null);
                            setConfirm('');
                            setDel(f.path);
                          }}
                        >
                          {t('folders.deleteData')}
                        </Button>
                      )}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void add(path.trim());
          }}
        >
          <Field label={t('folders.path')}>
            <input
              className="w-72 max-w-full font-mono"
              value={path}
              onChange={(e) => setPath(e.target.value)}
              placeholder={usual && !list.includes(usual) ? usual : PATH_EXAMPLE}
              spellCheck={false}
            />
          </Field>
          <Button type="submit" loading={busy === 'add'} disabled={!path.trim().startsWith('/')}>
            {t('folders.add')}
          </Button>
          {usual && !list.includes(usual) && !path && (
            <Button type="button" variant="ghost" onClick={() => add(usual)}>
              {t('folders.addUsual', { path: usual })}
            </Button>
          )}
          <p className="w-full text-xs text-muted">{t('folders.pathHint')}</p>
        </form>
      </Section>

      {data && (list.length > 0 || data.folders.length > 0 || data.history.length > 0) && (
        <Section
          title={t('common:kinds.backups')}
          desc={t('folders.backups.desc')}
          right={
            data.configured && data.folders.some((f) => f.used) ? (
              <Button
                loading={busy === 'backup'}
                onClick={() =>
                  act('backup', async () => {
                    const r = await api<{ backup: BackupRow }>(`/apps/${a.slug}/folders/backups`, { method: 'POST' });
                    if (r.backup?.status === 'error') throw new Error(r.backup.message);
                  })
                }
              >
                {t('folders.backups.now')}
              </Button>
            ) : undefined
          }
        >
          {data.restore?.state === 'running' && <Notice tone="warn">{t('folders.backups.restoring')}</Notice>}
          {data.restore?.state === 'ok' && (
            <Notice tone="ok">
              {t('folders.backups.restored', { date: formatDate(data.restore.at) })}
              {data.restore.message && ` ${t('folders.backups.notInBackup', { list: data.restore.message })}`}
            </Notice>
          )}
          {data.restore?.state === 'error' && (
            <ErrorBox error={t('folders.backups.restoreFailed', { reason: data.restore.message })} />
          )}
          {!data.configured ? (
            <Notice tone="warn">{t('folders.backups.notConfigured')}</Notice>
          ) : data.history.length === 0 ? (
            <EmptyState
              size="compact"
              icon="backup"
              title={t('folders.backups.empty')}
              description={t('folders.backups.emptyHint')}
            />
          ) : (
            <table className="w-full text-sm">
              <tbody>
                {data.history.slice(0, 15).map((b) => (
                  <tr key={b.id} className="border-b border-line last:border-0">
                    <td className="py-1.5 pr-3">{formatDate(b.started_at)}</td>
                    <td className="py-1.5 pr-3 text-muted">
                      {isTrigger(b.trigger) ? t(`folders.backups.trigger.${b.trigger}`) : b.trigger}
                    </td>
                    <td className="py-1.5 pr-3 text-muted">
                      {b.status === 'ok' ? (
                        fmtBytes(b.bytes)
                      ) : b.status === 'running' ? (
                        t('folders.backups.running')
                      ) : (
                        <span className="text-[var(--bad)]">{b.message.slice(0, 80)}</span>
                      )}
                    </td>
                    <td className="py-1.5 text-right">
                      {b.status === 'ok' && b.prefix && list.length > 0 && !active && (
                        <Button
                          variant="ghost"
                          onClick={() => {
                            setErr(null);
                            setRestoreOf(b.prefix);
                          }}
                        >
                          {t('folders.backups.restore')}
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Section>
      )}

      <Modal
        open={!!del}
        onClose={() => setDel(null)}
        title={t('folders.deleteTitle', { path: del ?? '', interpolation: { escapeValue: false } })}
      >
        <form
          className="space-y-4"
          onSubmit={async (e: FormEvent) => {
            e.preventDefault();
            const body = { path: del, confirm };
            if (await act('delete', () => api(`/apps/${a.slug}/folders`, { method: 'DELETE', body }))) setDel(null);
          }}
        >
          <Notice tone="warn">{t('folders.deleteNotice')}</Notice>
          <Field label={t('folders.deleteConfirm', { path: del ?? '', interpolation: { escapeValue: false } })}>
            <input value={confirm} onChange={(e) => setConfirm(e.target.value)} autoFocus spellCheck={false} />
          </Field>
          <ErrorBox error={err} />
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={() => setDel(null)}>
              {t('common:actions.cancel')}
            </Button>
            <Button variant="danger" type="submit" disabled={confirm !== del} loading={busy === 'delete'}>
              {t('folders.deleteData')}
            </Button>
          </div>
        </form>
      </Modal>

      <Modal open={!!restoreOf} onClose={() => setRestoreOf(null)} title={t('folders.backups.restoreTitle')}>
        <form
          className="space-y-4"
          onSubmit={async (e: FormEvent) => {
            e.preventDefault();
            const body = { source: restoreOf, identity };
            const ok = await act('restore', () => api(`/apps/${a.slug}/folders/restore`, { method: 'POST', body }));
            if (!ok) return;
            setIdentity('');
            setRestoreOf(null);
          }}
        >
          <Notice tone="warn">{t('folders.backups.restoreNotice')}</Notice>
          <Field label={t('folders.backups.key')} hint={t('folders.backups.keyHint')}>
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
            <Button
              variant="danger"
              type="submit"
              loading={busy === 'restore'}
              disabled={!identity.includes('AGE-SECRET-KEY-1')}
            >
              {t('folders.backups.restore')}
            </Button>
          </div>
        </form>
      </Modal>
    </SettingsStack>
  );
}
