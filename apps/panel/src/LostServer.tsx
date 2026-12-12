// i18n-pending: settings-servers — strings here are not translated yet; translate them, then delete this line.
// Ayarlar → Yedekler → "Kaybolan sunucuyu geri kur": a joined server whose
// machine is gone. 1) a new join command for the same server (the old token
// stops working), run on a new machine; 2) once it is connected, everything
// that lived there comes back from the backups (server/dr.ts startRebuild).
// The private key is pasted for that run only.

import { useState } from 'react';
import { api } from './api.ts';
import { Button, Dot, ErrorBox, LogBox, Modal, Notice, SettingsSection, usePoll } from './ui.tsx';
import { CodeBlock } from './CodeBlock.tsx';

type Server = { id: number; name: string; online: boolean; lastSeen: string | null };
type Rebuild = { server: string; started: string; finished: string | null; log: string[]; failed: boolean };

export function LostServerSection() {
  const { data, reload } = usePoll(() => api<{ servers: Server[] }>('/servers'), 10_000);
  const [rejoin, setRejoin] = useState<Server | null>(null);
  const [rebuild, setRebuild] = useState<Server | null>(null);
  if (!data || data.servers.length === 0) return null;
  return (
    <SettingsSection
      title="Kaybolan sunucuyu geri kur"
      desc="Katılmış bir sunucunun makinesi kaybolduysa: aynı ad için yeni bir katılma komutu al, yeni makinede çalıştır, sonra o sunucudaki projeler, servisler ve uygulamalar yedeklerden geri kurulur. Ana sunucu için rehberdeki restore-all adımları geçerli."
    >
      <div className="space-y-2">
        {data.servers.map((s) => (
          <div
            key={s.id}
            className="flex flex-wrap items-center justify-between gap-2 rounded-row border border-line px-3 py-2 text-sm"
          >
            <span className="flex items-center gap-2">
              <Dot color={s.online ? 'var(--ok)' : 'var(--bad)'} size={6} />
              {s.name}
              <span className="text-xs text-muted">{s.online ? 'bağlı' : 'bağlı değil'}</span>
            </span>
            <span className="flex gap-2">
              <Button onClick={() => setRejoin(s)}>Yeni katılma komutu</Button>
              <Button disabled={!s.online} onClick={() => setRebuild(s)}>
                Yedekten geri kur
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
  const [command, setCommand] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <Modal open onClose={onClose} title={`${server.name}: yeni katılma komutu`}>
      <div className="space-y-4 text-sm">
        {command ? (
          <>
            <p className="text-muted">
              Yeni (boş) makinede çalıştır. Bağlanınca bu sunucunun yerini alır; sonra "Yedekten geri kur".
            </p>
            <CodeBlock lang="bash" wrap code={command} />
            <p className="text-xs text-muted">Komut bir daha gösterilmez.</p>
          </>
        ) : (
          <>
            <Notice tone="warn">
              Eski makinenin anahtarı hemen geçersiz olur: hâlâ çalışıyorsa bağlantısı kesilir ve bir daha bağlanamaz.
            </Notice>
            <ErrorBox error={err} />
            <div className="flex justify-end gap-2">
              <Button onClick={onClose}>Vazgeç</Button>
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
                    setErr((e as Error).message);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Komut üret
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
  const { data } = usePoll(
    () => api<{ rebuild: Rebuild | null }>(`/servers/${server.id}/rebuild`),
    started ? 3000 : 0,
    [started],
  );
  const r = data?.rebuild ?? null;
  return (
    <Modal open onClose={onClose} title={`${server.name}: yedekten geri kur`}>
      <div className="space-y-4 text-sm">
        {started || (r && !r.finished) ? (
          <>
            <div className="flex items-center gap-2">
              <Dot
                color={!r || !r.finished ? 'var(--warn)' : r.failed ? 'var(--bad)' : 'var(--ok)'}
                pulse={!r?.finished}
              />
              {!r || !r.finished ? 'Geri kuruluyor…' : r.failed ? 'Bitti, hatalar var' : 'Bitti'}
            </div>
            <LogBox className="max-h-72">{r?.log.join('\n') || '…'}</LogBox>
          </>
        ) : (
          <>
            <p className="text-muted">
              Bu sunucudaki her Supabase projesi ve servis son yedeğinden (eski anahtar ve şifrelerle) geri gelir,
              uygulamalar yeniden derlenir. Sunucu boş olmalı: projeleri ya da servisleri hâlâ çalışıyorsa başlamaz.
            </p>
            <textarea
              rows={3}
              value={key}
              onChange={(e) => setKey(e.target.value)}
              placeholder="AGE-SECRET-KEY-1… ya da hangar-backup.agekey içeriği"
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
            <p className="text-xs text-muted">Anahtar yalnızca bu işlem için kullanılır; kaydedilmez.</p>
            <ErrorBox error={err} />
            <div className="flex justify-end gap-2">
              <Button onClick={onClose}>Vazgeç</Button>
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
                    setErr((e as Error).message);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Geri kur
              </Button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
