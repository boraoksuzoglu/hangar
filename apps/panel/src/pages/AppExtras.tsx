// i18n-pending: apps — strings here are not translated yet; translate them, then delete this line.
// App page extras: secret files (Değişkenler tab) and path routes (Ayarlar tab).
import { useRef, useState } from 'react';
import { api, fmtBytes } from '../api.ts';
import { ask, Button, EmptyState, ErrorBox, Field, Loading, Notice, usePoll } from '../ui.tsx';
import { InstantTag, Section } from './AppDetail.tsx';
import type { AppItem } from './Apps.tsx';

// ---------------- secret files ----------------

type SecretFile = { path: string; size: number; sha256: string; updatedAt: string };

const fmtDate = (s: string) => new Date(s.replace(' ', 'T') + 'Z').toLocaleString('tr-TR');

function toBase64(buf: ArrayBuffer) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function SecretFilesSection({ a, reload }: { a: AppItem; reload: () => void }) {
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
      if (form.file && form.file.size > (data?.maxBytes ?? 262144)) throw new Error('Dosya en fazla 256 KB olabilir.');
      const r = await api<{ message: string }>(`/apps/${a.slug}/files`, { method: 'PUT', body });
      setForm(null);
      done(r.message);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const remove = async (path: string) => {
    if (!(await ask({ title: `${path} silinsin mi?`, confirm: 'Sil' }))) return;
    setBusy(path);
    setErr(null);
    try {
      const r = await api<{ message: string }>(`/apps/${a.slug}/files?path=${encodeURIComponent(path)}`, {
        method: 'DELETE',
      });
      done(r.message);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const deploy = async () => {
    setBusy('deploy');
    try {
      await api(`/apps/${a.slug}/deploy`, { method: 'POST' });
      setNote('Deploy sıraya alındı.');
      reload();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const files = data?.files ?? [];
  return (
    <Section
      title="Gizli dosyalar"
      badge={<InstantTag>hemen kaydedilir</InstantTag>}
      desc="Anahtar dosyaları (Apple .p8, Google servis hesabı JSON…) uygulamanın container'ına, işçilerine ve zamanlanmış işlerine seçtiğin yolda salt okunur bağlanır. Şifreli saklanır; içerik bir daha gösterilmez."
      right={
        !form && (
          <Button
            onClick={() => setForm({ path: '', text: '', file: null, replacing: false })}
            disabled={files.length >= (data?.max ?? 20)}
          >
            + Dosya
          </Button>
        )
      }
    >
      {data?.pending && (
        <Notice tone="warn">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>
              Gizli dosyalar değişti. Uygulanması için yeniden deploy et (yalnızca içerik değiştiyse yeniden başlatmak
              da yeter).
            </span>
            <Button loading={busy === 'deploy'} onClick={deploy}>
              Yeniden deploy et
            </Button>
          </div>
        </Notice>
      )}
      {note && !data?.pending && <Notice tone="ok">{note}</Notice>}
      <ErrorBox error={error ?? err} />
      {!data ? (
        <Loading variant="rows" count={2} />
      ) : files.length === 0 && !form ? (
        <EmptyState
          size="compact"
          icon="key"
          title="Henüz gizli dosya yok"
          description="Apple .p8, servis hesabı JSON gibi dosyalar için."
        />
      ) : (
        <table className="w-full text-sm">
          <tbody>
            {files.map((f) => (
              <tr key={f.path} className="border-b border-line last:border-0">
                <td className="py-2 pr-3 align-top">
                  <code className="text-xs">{f.path}</code>
                  <div className="text-xs text-muted">
                    {f.size < 1024 ? `${f.size} B` : fmtBytes(f.size)} · sha256 {f.sha256}… · {fmtDate(f.updatedAt)}
                  </div>
                </td>
                <td className="py-2 text-right align-top whitespace-nowrap">
                  <Button
                    variant="ghost"
                    onClick={() => setForm({ path: f.path, text: '', file: null, replacing: true })}
                  >
                    Değiştir
                  </Button>
                  <Button variant="ghost" loading={busy === f.path} onClick={() => remove(f.path)}>
                    Sil
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {form && (
        <div className="space-y-3 rounded-inner border border-line p-4">
          <Field
            label="Container içindeki yol"
            hint="Mutlak yol, ör. /run/secrets/apple.p8 ya da /app/keys/service-account.json. /etc/hosts, /proc gibi sistem yolları olmaz."
          >
            <input
              className="font-mono text-xs"
              value={form.path}
              onChange={(e) => setForm({ ...form, path: e.target.value })}
              placeholder="/run/secrets/anahtar.p8"
              disabled={form.replacing}
              autoFocus={!form.replacing}
            />
          </Field>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" onClick={() => picker.current?.click()}>
              Dosya seç
            </Button>
            <span className="text-xs text-muted">
              {form.file
                ? `${form.file.name} · ${fmtBytes(form.file.size)}`
                : 'ya da içeriği aşağıya yapıştır (en fazla 256 KB)'}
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
              placeholder="-----BEGIN PRIVATE KEY-----"
              autoComplete="off"
              spellCheck={false}
            />
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={() => setForm(null)}>
              Vazgeç
            </Button>
            <Button
              variant="primary"
              loading={busy === 'save'}
              disabled={!form.path.trim() || (!form.file && !form.text)}
              onClick={save}
            >
              {form.replacing ? 'Değiştir' : 'Ekle'}
            </Button>
          </div>
        </div>
      )}
    </Section>
  );
}
