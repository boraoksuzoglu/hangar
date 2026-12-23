// Upload apps: pick a folder or an archive; the Source tab of an app.
import { useRef, useState } from 'react';
import i18n from 'i18next';
import { Trans, useTranslation } from 'react-i18next';
import { api, errorText } from '../../lib/api.ts';
import { formatBytes, formatNumber, formatPercent } from '../../i18n/format.ts';
import { useAppState } from '../../lib/app-state.ts';
import { pickable, uploadArchive, uploadFolder } from '../../lib/upload.ts';
import {
  Button,
  EmptyState,
  ErrorBox,
  LoadGate,
  SettingsSection,
  SettingsStack,
  usePoll,
} from '../../components/ui/index.ts';
import { CodeBlock } from '../../components/CodeBlock.tsx';

export type Picked =
  { kind: 'folder'; files: File[]; skipped: number; name: string } | { kind: 'archive'; file: File } | null;

// A file size, in bytes below 1 KB (formatBytes starts at 1 KB).
export const fileSize = (b: number) => (b < 1024 ? `${formatNumber(b)} ${i18n.t('common:units.b')}` : formatBytes(b));

export function SourcePicker({ value, onChange }: { value: Picked; onChange: (p: Picked) => void }) {
  const { t } = useTranslation('apps');
  const folder = useRef<HTMLInputElement>(null);
  const archive = useRef<HTMLInputElement>(null);
  const summary =
    value?.kind === 'folder'
      ? value.skipped
        ? t('source.pickedSkipped', {
            name: value.name,
            count: pickable(value.files).keep.length,
            skipped: value.skipped,
          })
        : t('source.picked', { name: value.name, count: pickable(value.files).keep.length })
      : value?.kind === 'archive'
        ? `${value.file.name} · ${formatBytes(value.file.size)}`
        : null;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        <Button type="button" onClick={() => folder.current?.click()}>
          {t('source.pickFolder')}
        </Button>
        <Button type="button" onClick={() => archive.current?.click()}>
          {t('source.pickArchive')}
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
      <div className="text-xs text-muted">{summary ?? t('source.ignored')}</div>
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
  const { t } = useTranslation(['apps', 'common']);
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
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const tree = (data?.files ?? []).filter((f) => !f.path.includes('/') || open);
  return (
    <SettingsStack>
      <SettingsSection wide title={t('source.title')} desc={t('source.desc')}>
        {data && error && <ErrorBox error={error} />}
        {!data ? (
          <LoadGate error={error} onRetry={reload} variant="rows" count={3} />
        ) : data.count === 0 ? (
          <EmptyState size="compact" icon="code" title={t('source.empty')} description={t('source.emptyHint')} />
        ) : (
          <div className="space-y-2 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>
                <Trans t={t} i18nKey="source.fileCount" count={data.count} components={{ b: <b className="num" /> }} />{' '}
                · {formatBytes(data.bytes)}{' '}
                {data.hash && <code className="text-xs text-muted">#{data.hash.slice(0, 10)}</code>}
              </span>
              <span className="flex gap-2">
                <a
                  href={`/api/apps/${slug}/source/archive`}
                  className="rounded-control-sm border border-line px-3 py-1 text-xs hover:border-[var(--line-strong)]"
                >
                  {t('source.download')}
                </a>
                <button type="button" className="text-xs text-muted underline" onClick={() => setOpen(!open)}>
                  {open ? t('source.rootOnly') : t('source.allFiles')}
                </button>
              </span>
            </div>
            <ul className="max-h-72 overflow-auto rounded-inner border border-line bg-code p-3 font-mono text-xs">
              {tree.map((f) => (
                <li key={f.path} className="flex justify-between gap-3">
                  <span className="truncate">{f.path}</span>
                  <span className="text-muted">{fileSize(f.size)}</span>
                </li>
              ))}
              {!open && data.files.some((f) => f.path.includes('/')) && (
                <li className="text-muted">{t('source.subfolders')}</li>
              )}
            </ul>
          </div>
        )}
        <div className="space-y-3 border-t border-line pt-4">
          <div className="text-sm font-medium">{t('source.uploadNew')}</div>
          <SourcePicker value={picked} onChange={setPicked} />
          <ErrorBox error={err} />
          <div className="flex items-center justify-end gap-3">
            {busy !== null && (
              <span className="text-xs text-muted">{t('uploading', { percent: formatPercent(busy / 100) })}</span>
            )}
            <Button variant="primary" disabled={!picked} loading={busy !== null} onClick={send}>
              {t('source.submit')}
            </Button>
          </div>
        </div>
      </SettingsSection>
      <SettingsSection
        title={t('source.cli.title')}
        desc={
          <Trans
            t={t}
            i18nKey="source.cli.desc"
            components={{ link: <a className="underline" href="/settings/ai" /> }}
          />
        }
      >
        <CodeBlock lang="bash" wrap code={cmd} />
        {!state.user && null}
      </SettingsSection>
    </SettingsStack>
  );
}
