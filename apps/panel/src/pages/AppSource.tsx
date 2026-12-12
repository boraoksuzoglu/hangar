// i18n-pending: apps — strings here are not translated yet; translate them, then delete this line.
// Upload apps: pick a folder or an archive; the Source tab of an app.
import { useRef, useState } from 'react';
import { api } from '../api.ts';
import { useAppState } from '../App.tsx';
import { pickable, uploadArchive, uploadFolder } from '../upload.ts';
import { Button, EmptyState, ErrorBox, LoadGate, SettingsSection, SettingsStack, usePoll } from '../ui.tsx';
import { CodeBlock } from '../CodeBlock.tsx';

export type Picked =
  { kind: 'folder'; files: File[]; skipped: number; name: string } | { kind: 'archive'; file: File } | null;

export function SourcePicker({ value, onChange }: { value: Picked; onChange: (p: Picked) => void }) {
  const folder = useRef<HTMLInputElement>(null);
  const archive = useRef<HTMLInputElement>(null);
  const summary =
    value?.kind === 'folder'
      ? `${value.name}: ${pickable(value.files).keep.length} dosya${value.skipped ? `, ${value.skipped} dosya hariç` : ''}`
      : value?.kind === 'archive'
        ? `${value.file.name} · ${(value.file.size / 1e6).toFixed(1)} MB`
        : null;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        <Button type="button" onClick={() => folder.current?.click()}>
          Klasör seç
        </Button>
        <Button type="button" onClick={() => archive.current?.click()}>
          .zip / .tar.gz seç
        </Button>
        <input
          ref={folder}
          type="file"
          className="hidden"
          webkitdirectory=""
          multiple
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            if (!files.length) return;
            onChange({
              kind: 'folder',
              files,
              skipped: pickable(files).skipped,
              name: files[0].webkitRelativePath.split('/')[0],
            });
          }}
        />
        <input
          ref={archive}
          type="file"
          accept=".zip,.tgz,.tar.gz,application/zip,application/gzip"
          className="hidden"
          onChange={(e) => e.target.files?.[0] && onChange({ kind: 'archive', file: e.target.files[0] })}
        />
      </div>
      <div className="text-xs text-muted">
        {summary ?? "node_modules, .git, .env ve .gitignore'daki dosyalar gönderilmez."}
      </div>
    </div>
  );
}

export async function sendPicked(
  slug: string,
  p: NonNullable<Picked>,
  deploy: boolean,
  progress: (pct: number) => void,
) {
  if (p.kind === 'archive') {
    progress(50);
    return uploadArchive(slug, p.file, deploy);
  }
  return uploadFolder(slug, p.files, deploy, (d, t) => progress(Math.round((d / Math.max(t, 1)) * 100)));
}

type Listing = { files: { path: string; size: number }[]; count: number; bytes: number; hash: string | null };

export function SourceTab({ slug, onDeployed }: { slug: string; onDeployed: () => void }) {
  const { state } = useAppState();
  const { data, error, reload } = usePoll(() => api<Listing>(`/apps/${slug}/source`), 0, [slug]);
  const [picked, setPicked] = useState<Picked>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const panel = location.origin;
  const cmd = `tar czf - --exclude=node_modules --exclude=.next --exclude=.git . | curl -T - -H "Authorization: Bearer <MCP token>" "${panel}/api/apps/${slug}/source/archive?deploy=1"`;
  const send = async () => {
    if (!picked) return;
    setErr(null);
    setBusy(0);
    try {
      await sendPicked(slug, picked, true, setBusy);
      setPicked(null);
      reload();
      onDeployed();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const tree = (data?.files ?? []).filter((f) => !f.path.includes('/') || open);
  return (
    <SettingsStack>
      <SettingsSection
        wide
        title="Kaynak kod"
        desc="Yeni kod eskisinin yerine geçer ve uygulama yeniden deploy edilir. Sürüm geçmişi tutulmaz."
      >
        {data && error && <ErrorBox error={error} />}
        {!data ? (
          <LoadGate error={error} onRetry={reload} variant="rows" count={3} />
        ) : data.count === 0 ? (
          <EmptyState
            size="compact"
            icon="code"
            title="Henüz kod yüklenmedi"
            description="Aşağıdan bir klasör ya da arşiv seç, ya da komut satırından gönder."
          />
        ) : (
          <div className="space-y-2 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>
                <b className="num">{data.count}</b> dosya · {(data.bytes / 1e6).toFixed(1)} MB{' '}
                {data.hash && <code className="text-xs text-muted">#{data.hash.slice(0, 10)}</code>}
              </span>
              <span className="flex gap-2">
                <a
                  href={`/api/apps/${slug}/source/archive`}
                  className="rounded-control-sm border border-line px-3 py-1 text-xs hover:border-[var(--line-strong)]"
                >
                  .tar.gz indir
                </a>
                <button type="button" className="text-xs text-muted underline" onClick={() => setOpen(!open)}>
                  {open ? 'yalnızca kök' : 'tüm dosyalar'}
                </button>
              </span>
            </div>
            <ul className="max-h-72 overflow-auto rounded-inner border border-line bg-code p-3 font-mono text-xs">
              {tree.map((f) => (
                <li key={f.path} className="flex justify-between gap-3">
                  <span className="truncate">{f.path}</span>
                  <span className="text-muted">
                    {f.size < 1024 ? `${f.size} B` : `${(f.size / 1024).toFixed(1)} KB`}
                  </span>
                </li>
              ))}
              {!open && data.files.some((f) => f.path.includes('/')) && (
                <li className="text-muted">… alt klasörler için “tüm dosyalar”</li>
              )}
            </ul>
          </div>
        )}
        <div className="space-y-3 border-t border-line pt-4">
          <div className="text-sm font-medium">Yeni kodu yükle</div>
          <SourcePicker value={picked} onChange={setPicked} />
          <ErrorBox error={err} />
          <div className="flex items-center justify-end gap-3">
            {busy !== null && <span className="text-xs text-muted">yükleniyor… %{busy}</span>}
            <Button variant="primary" disabled={!picked} loading={busy !== null} onClick={send}>
              Yükle ve deploy et
            </Button>
          </div>
        </div>
      </SettingsSection>
      <SettingsSection
        title="Komut satırından"
        desc={
          <>
            Projenin klasöründe çalıştır. Tüm projelere yazma yetkisi olan bir token'ı{' '}
            <a className="underline" href="/settings/ai">
              Ayarlar → AI
            </a>{' '}
            sayfasından al.
          </>
        }
      >
        <CodeBlock lang="bash" wrap code={cmd} />
        {!state.user && null}
      </SettingsSection>
    </SettingsStack>
  );
}
