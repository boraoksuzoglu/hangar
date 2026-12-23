// Where a project keeps its Storage files: on the disk or in a bucket.

import { useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { api, ApiError, errorText, fmtBytes } from '../../lib/api.ts';
import { Segmented } from '../../components/Segmented.tsx';
import {
  ask,
  Button,
  ErrorBox,
  Field,
  Notice,
  SecretInput,
  SettingsSection,
  usePoll,
} from '../../components/ui/index.ts';

type Files = {
  backend: 'disk' | 'bucket';
  bucket: string;
  folder: string;
  left: number;
  moving: boolean;
  last: {
    copied: number;
    missing: number;
    error: { code: string; message: string; params?: Record<string, unknown> } | null;
  } | null;
};
const EMPTY = { endpoint: '', region: 'auto', bucket: '', accessKeyId: '', secretAccessKey: '' };

/** Where a project's Storage files are: the server's disk or a bucket. Only admins see it. */
export function StorageFiles({ slug, id }: { slug: string; id?: string }) {
  const { t } = useTranslation(['projects', 'common']);
  const { data, reload } = usePoll(() => api<Files>(`/projects/${slug}/files`), 5_000, [slug]);
  const [want, setWant] = useState<Files['backend'] | null>(null);
  const [f, setF] = useState(EMPTY);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!data) return null;
  const at = want ?? data.backend;
  const set = (k: keyof typeof EMPTY, v: string) => setF({ ...f, [k]: v.trim() });
  const ready = Object.values(f).every(Boolean);

  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setErr(null);
    try {
      await work();
      setWant(null);
      setF(EMPTY);
      reload();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const move = async (to: Files['backend']) => {
    const yes = await ask({
      title: to === 'bucket' ? t('files.confirmBucket', { bucket: f.bucket }) : t('files.confirmDisk'),
      body: (
        <div className="space-y-2">
          <p>{t('files.confirmBody')}</p>
          <p>{t(to === 'bucket' ? 'files.diskStays' : 'files.bucketStays')}</p>
        </div>
      ),
      confirm: t(to === 'bucket' ? 'files.toBucket' : 'files.toDisk'),
    });
    if (yes)
      await act(() =>
        api(`/projects/${slug}/files/move`, { method: 'POST', body: { to, ...(to === 'bucket' ? f : {}) } }),
      );
  };
  const free = async () => {
    if (await ask({ title: t('files.freeTitle'), body: t('files.freeBody'), confirm: t('files.free') }))
      await act(() => api(`/projects/${slug}/files/disk`, { method: 'DELETE' }));
  };

  return (
    <SettingsSection id={id} title={t('files.title')} desc={t('files.desc')}>
      {data.moving ? (
        <Notice>{t('files.moving')}</Notice>
      ) : (
        <>
          <Segmented
            label={t('files.where')}
            options={[
              { id: 'disk', label: t('files.disk') },
              { id: 'bucket', label: t('files.bucket') },
            ]}
            value={at}
            onChange={setWant}
          />
          {data.last?.error && (
            <ErrorBox
              error={errorText(
                new ApiError(409, data.last.error.message, data.last.error.code, data.last.error.params),
              )}
            />
          )}
          {data.last && !data.last.error && (
            <Notice tone={data.last.missing ? 'warn' : 'ok'}>
              {t('files.done', { count: data.last.copied })}{' '}
              {data.last.missing > 0 && t('files.missing', { count: data.last.missing })}
            </Notice>
          )}
          {at === data.backend && (
            <p className="text-sm text-muted">
              {at === 'disk' ? (
                t('files.onDisk')
              ) : (
                <Trans
                  t={t}
                  i18nKey="files.inBucket"
                  values={{ bucket: data.bucket, folder: data.folder }}
                  components={{ b: <b className="text-[var(--text)]" />, code: <code className="break-all" /> }}
                />
              )}
            </p>
          )}
          {at === 'bucket' && data.backend === 'disk' && (
            <form
              className="space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                void move('bucket');
              }}
            >
              <p className="text-sm text-muted">{t('files.bucketHint')}</p>
              <Field label={t('files.endpoint')}>
                <input
                  value={f.endpoint}
                  onChange={(e) => set('endpoint', e.target.value)}
                  placeholder="https://…r2.cloudflarestorage.com"
                />
              </Field>
              <div className="grid grid-cols-[1fr_120px] gap-3">
                <Field label={t('files.bucketName')} hint={t('files.own')}>
                  <input value={f.bucket} onChange={(e) => set('bucket', e.target.value)} />
                </Field>
                <Field label={t('files.region')} hint={t('files.regionHint')}>
                  <input value={f.region} onChange={(e) => set('region', e.target.value)} />
                </Field>
              </div>
              <Field label={t('files.accessKeyId')}>
                <input value={f.accessKeyId} onChange={(e) => set('accessKeyId', e.target.value)} autoComplete="off" />
              </Field>
              <Field label={t('files.secretAccessKey')}>
                <SecretInput value={f.secretAccessKey} onChange={(v) => set('secretAccessKey', v)} />
              </Field>
              <div className="flex justify-end">
                <Button type="submit" variant="primary" loading={busy} disabled={!ready}>
                  {t('files.toBucket')}
                </Button>
              </div>
            </form>
          )}
          {at === 'disk' && data.backend === 'bucket' && (
            <div className="flex justify-end">
              <Button variant="primary" loading={busy} onClick={() => move('disk')}>
                {t('files.toDisk')}
              </Button>
            </div>
          )}
          {data.backend === 'bucket' && data.left > 0 && (
            <Notice tone="warn">
              <div className="space-y-2">
                <p>{t('files.left', { size: fmtBytes(data.left) })}</p>
                <Button variant="danger" loading={busy} onClick={free}>
                  {t('files.free')}
                </Button>
              </div>
            </Notice>
          )}
          <ErrorBox error={err} />
        </>
      )}
    </SettingsSection>
  );
}
