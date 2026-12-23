// Settings → Backups → “Restore a lost server”: a joined server whose
// machine is gone. 1) a new join command for the same server (the old token
// stops working), run on a new machine; 2) once it is connected, everything
// that lived there comes back from the backups (server backups/dr.ts startRebuild).
// The private key is pasted for that run only.

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errorText } from '../../lib/api.ts';
import { Button, Dot, ErrorBox, LogBox, Modal, Notice, SettingsSection, usePoll } from '../../components/ui/index.ts';
import { CodeBlock } from '../../components/CodeBlock.tsx';

type Server = { id: number; name: string; online: boolean; lastSeen: string | null };
type Rebuild = { server: string; started: string; finished: string | null; log: string[]; failed: boolean };
const KEY_FILE = 'hangar-backup.agekey';

export function LostServerSection() {
  const { t } = useTranslation(['settings-servers', 'common']);
  const { data, reload } = usePoll(() => api<{ servers: Server[] }>('/servers'), 10_000);
  const [rejoin, setRejoin] = useState<Server | null>(null);
  const [rebuild, setRebuild] = useState<Server | null>(null);
  if (!data || data.servers.length === 0) return null;
  return (
    <SettingsSection title={t('lost.title')} desc={t('lost.desc')}>
      <div className="space-y-2">
        {data.servers.map((s) => (
          <div
            key={s.id}
            className="flex flex-wrap items-center justify-between gap-2 rounded-row border border-line px-3 py-2 text-sm"
          >
            <span className="flex items-center gap-2">
              <Dot color={s.online ? 'var(--ok)' : 'var(--bad)'} size={6} />
              {s.name}
              <span className="text-xs text-muted">{s.online ? t('lost.online') : t('lost.offline')}</span>
            </span>
            <span className="flex gap-2">
              <Button onClick={() => setRejoin(s)}>{t('lost.rejoin')}</Button>
              <Button disabled={!s.online} onClick={() => setRebuild(s)}>
                {t('lost.rebuild')}
              </Button>
            </span>
          </div>
        ))}
      </div>
      {rejoin && <RejoinModal server={rejoin} onClose={() => (setRejoin(null), reload())} />}
      {rebuild && <RebuildModal server={rebuild} onClose={() => setRebuild(null)} />}
    </SettingsSection>
  );
}

function RejoinModal({ server, onClose }: { server: Server; onClose: () => void }) {
  const { t } = useTranslation(['settings-servers', 'common']);
  const [command, setCommand] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <Modal open onClose={onClose} title={t('rejoin.title', { name: server.name })}>
      <div className="space-y-4 text-sm">
        {command ? (
          <>
            <p className="text-muted">{t('rejoin.run')}</p>
            <CodeBlock lang="bash" wrap code={command} />
            <p className="text-xs text-muted">{t('rejoin.once')}</p>
          </>
        ) : (
          <>
            <Notice tone="warn">{t('rejoin.warning')}</Notice>
            <ErrorBox error={err} />
            <div className="flex justify-end gap-2">
              <Button onClick={onClose}>{t('common:actions.cancel')}</Button>
              <Button
                variant="primary"
                loading={busy}
                onClick={async () => {
                  setBusy(true);
                  setErr(null);
                  try {
                    setCommand(
                      (await api<{ command: string }>(`/servers/${server.id}/rejoin`, { method: 'POST' })).command,
                    );
                  } catch (e) {
                    setErr(errorText(e));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {t('rejoin.generate')}
              </Button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

function RebuildModal({ server, onClose }: { server: Server; onClose: () => void }) {
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [started, setStarted] = useState(false);
  const { t } = useTranslation(['settings-servers', 'common']);
  const { data } = usePoll(
    () => api<{ rebuild: Rebuild | null }>(`/servers/${server.id}/rebuild`),
    started ? 3000 : 0,
    [started],
  );
  const r = data?.rebuild ?? null;
  return (
    <Modal open onClose={onClose} title={t('rebuild.title', { name: server.name })}>
      <div className="space-y-4 text-sm">
        {started || (r && !r.finished) ? (
          <>
            <div className="flex items-center gap-2">
              <Dot
                color={!r || !r.finished ? 'var(--warn)' : r.failed ? 'var(--bad)' : 'var(--ok)'}
                pulse={!r?.finished}
              />
              {!r || !r.finished ? t('rebuild.running') : r.failed ? t('rebuild.failed') : t('rebuild.done')}
            </div>
            <LogBox className="max-h-72">{r?.log.join('\n') || '…'}</LogBox>
          </>
        ) : (
          <>
            <p className="text-muted">{t('rebuild.body')}</p>
            <textarea
              rows={3}
              value={key}
              onChange={(e) => setKey(e.target.value)}
              placeholder={t('rebuild.keyPlaceholder', { file: KEY_FILE })}
              className="font-mono text-xs"
              autoComplete="off"
              spellCheck={false}
            />
            <input
              type="file"
              accept=".agekey,.txt"
              onChange={async (e) => e.target.files?.[0] && setKey(await e.target.files[0].text())}
              className="text-xs"
            />
            <p className="text-xs text-muted">{t('rebuild.keyNote')}</p>
            <ErrorBox error={err} />
            <div className="flex justify-end gap-2">
              <Button onClick={onClose}>{t('common:actions.cancel')}</Button>
              <Button
                variant="primary"
                loading={busy}
                disabled={!key}
                onClick={async () => {
                  setBusy(true);
                  setErr(null);
                  try {
                    await api(`/servers/${server.id}/rebuild`, { method: 'POST', body: { identity: key } });
                    setKey('');
                    setStarted(true);
                  } catch (e) {
                    setErr(errorText(e));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {t('rebuild.submit')}
              </Button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
