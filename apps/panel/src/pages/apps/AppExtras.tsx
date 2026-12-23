// App page extras: secret files (Variables tab).
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errorText, fmtBytes } from '../../lib/api.ts';
import { formatDate } from '../../i18n/format.ts';
import { ask, Button, EmptyState, ErrorBox, Field, Loading, Notice, usePoll } from '../../components/ui/index.ts';
import { InstantTag, Section } from './AppSection.tsx';
import type { AppItem } from './Apps.tsx';
import { fileSize } from './AppSource.tsx';

// ---------------- secret files ----------------

type SecretFile = { path: string; size: number; sha256: string; updatedAt: string };

function toBase64(buf: ArrayBuffer) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function SecretFilesSection({ a, reload }: { a: AppItem; reload: () => void }) {
  const { t } = useTranslation(['apps', 'common']);
  const {
    data,
    error,
    reload: again,
  } = usePoll(
    () => api<{ files: SecretFile[]; pending: boolean; max: number; maxBytes: number }>(`/apps/${a.slug}/files`),
    0,
    [a.slug],
  );
  const [form, setForm] = useState<{ path: string; text: string; file: File | null; replacing: boolean } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const done = (message: string) => {
    setNote(message);
    again();
    reload();
  };
  const save = async () => {
    if (!form) return;
    setBusy('save');
    setErr(null);
    try {
      const body = form.file
        ? { path: form.path.trim(), content: toBase64(await form.file.arrayBuffer()), encoding: 'base64' }
        : { path: form.path.trim(), content: form.text, encoding: 'text' };
      if (form.file && form.file.size > (data?.maxBytes ?? 262144)) throw new Error(t('secretFiles.tooBig'));
      const r = await api<{ message: string }>(`/apps/${a.slug}/files`, { method: 'PUT', body });
      setForm(null);
      done(r.message);
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const remove = async (path: string) => {
    if (!(await ask({ title: t('common:confirm.delete', { name: path }), confirm: t('common:actions.delete') })))
      return;
    setBusy(path);
    setErr(null);
    try {
      const r = await api<{ message: string }>(`/apps/${a.slug}/files?path=${encodeURIComponent(path)}`, {
        method: 'DELETE',
      });
      done(r.message);
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const deploy = async () => {
    setBusy('deploy');
    try {
      await api(`/apps/${a.slug}/deploy`, { method: 'POST' });
      setNote(t('secretFiles.deployQueued'));
      reload();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const files = data?.files ?? [];
  return (
    <Section
      title={t('secretFiles.title')}
      badge={<InstantTag>{t('instant.saves')}</InstantTag>}
      desc={t('secretFiles.desc')}
      right={
        !form && (
          <Button
            onClick={() => setForm({ path: '', text: '', file: null, replacing: false })}
            disabled={files.length >= (data?.max ?? 20)}
          >
            {t('secretFiles.add')}
          </Button>
        )
      }
    >
      {data?.pending && (
        <Notice tone="warn">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>{t('secretFiles.pending')}</span>
            <Button loading={busy === 'deploy'} onClick={deploy}>
              {t('redeploy')}
            </Button>
          </div>
        </Notice>
      )}
      {note && !data?.pending && <Notice tone="ok">{note}</Notice>}
      <ErrorBox error={error ?? err} />
      {!data ? (
        <Loading variant="rows" count={2} />
      ) : files.length === 0 && !form ? (
        <EmptyState size="compact" icon="key" title={t('secretFiles.empty')} description={t('secretFiles.emptyHint')} />
      ) : (
        <table className="w-full text-sm">
          <tbody>
            {files.map((f) => (
              <tr key={f.path} className="border-b border-line last:border-0">
                <td className="py-2 pr-3 align-top">
                  <code className="text-xs">{f.path}</code>
                  <div className="text-xs text-muted">
                    {[fileSize(f.size), `sha256 ${f.sha256}…`, formatDate(f.updatedAt)].join(' · ')}
                  </div>
                </td>
                <td className="py-2 text-right align-top whitespace-nowrap">
                  <Button
                    variant="ghost"
                    onClick={() => setForm({ path: f.path, text: '', file: null, replacing: true })}
                  >
                    {t('secretFiles.replace')}
                  </Button>
                  <Button variant="ghost" loading={busy === f.path} onClick={() => remove(f.path)}>
                    {t('common:actions.delete')}
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {form && (
        <div className="space-y-3 rounded-inner border border-line p-4">
          <Field label={t('secretFiles.path')} hint={t('secretFiles.pathHint')}>
            <input
              className="font-mono text-xs"
              value={form.path}
              onChange={(e) => setForm({ ...form, path: e.target.value })}
              placeholder={t('secretFiles.pathPlaceholder')}
              disabled={form.replacing}
              autoFocus={!form.replacing}
            />
          </Field>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" onClick={() => picker.current?.click()}>
              {t('secretFiles.choose')}
            </Button>
            <span className="text-xs text-muted">
              {form.file ? `${form.file.name} · ${fmtBytes(form.file.size)}` : t('secretFiles.pasteHint')}
            </span>
            <input
              ref={picker}
              type="file"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0] ?? null;
                if (file)
                  setForm({
                    ...form,
                    file,
                    text: '',
                    path: form.path || `/run/secrets/${file.name.replace(/[^A-Za-z0-9._@+=-]/g, '_')}`,
                  });
                e.target.value = '';
              }}
            />
          </div>
          {!form.file && (
            <textarea
              rows={6}
              className="font-mono text-xs"
              value={form.text}
              onChange={(e) => setForm({ ...form, text: e.target.value })}
              placeholder="-----BEGIN PRIVATE KEY-----" // i18n-ignore
              autoComplete="off"
              spellCheck={false}
            />
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={() => setForm(null)}>
              {t('common:actions.cancel')}
            </Button>
            <Button
              variant="primary"
              loading={busy === 'save'}
              disabled={!form.path.trim() || (!form.file && !form.text)}
              onClick={save}
            >
              {form.replacing ? t('secretFiles.replace') : t('common:actions.add')}
            </Button>
          </div>
        </div>
      )}
    </Section>
  );
}
