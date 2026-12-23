// A bucket of its own for the records of two paired servers: its fields, and new access keys for it.

import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errorText } from '../lib/api.ts';
import { Button, ErrorBox, Field, Modal, SecretInput } from './ui/index.ts';

export type OwnBucket = {
  bucket: string;
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
};
export const NO_BUCKET: OwnBucket = { bucket: '', endpoint: '', region: '', accessKeyId: '', secretAccessKey: '' };

type Change = { value: OwnBucket; onChange: (v: OwnBucket) => void };

/** What is empty is taken from the backup storage; its keys only for the same endpoint. */
export const bucketReady = (f: OwnBucket) =>
  !!f.bucket && !!f.accessKeyId === !!f.secretAccessKey && (!f.endpoint || !!f.accessKeyId);

function Keys({ value: f, onChange, placeholder }: Change & { placeholder?: string }) {
  const { t } = useTranslation('failover');
  return (
    <>
      <Field label={t('bucket.accessKeyId')}>
        <input
          value={f.accessKeyId}
          onChange={(e) => onChange({ ...f, accessKeyId: e.target.value.trim() })}
          placeholder={placeholder}
          autoComplete="off"
        />
      </Field>
      <Field label={t('bucket.secretAccessKey')}>
        <SecretInput
          value={f.secretAccessKey}
          onChange={(v) => onChange({ ...f, secretAccessKey: v.trim() })}
          placeholder={placeholder}
        />
      </Field>
    </>
  );
}

export function BucketFields({ value: f, onChange }: Change) {
  const { t } = useTranslation('failover');
  const set = (k: keyof OwnBucket, v: string) => onChange({ ...f, [k]: v.trim() });
  const same = t('bucket.asBackups');
  return (
    <div className="space-y-3">
      <Field label={t('bucket.name')} hint={t('bucket.nameHint')}>
        <input value={f.bucket} onChange={(e) => set('bucket', e.target.value)} />
      </Field>
      <Keys value={f} onChange={onChange} placeholder={same} />
      <div className="grid gap-3 sm:grid-cols-[1fr_140px]">
        <Field label={t('bucket.endpoint')} hint={t('bucket.endpointHint')}>
          <input value={f.endpoint} onChange={(e) => set('endpoint', e.target.value)} placeholder={same} />
        </Field>
        <Field label={t('bucket.region')}>
          <input
            value={f.region}
            onChange={(e) => set('region', e.target.value)}
            placeholder={f.endpoint ? 'auto' : same}
          />
        </Field>
      </div>
    </div>
  );
}

export function BucketKeysModal({ pair, bucket, onClose }: { pair: number; bucket: string; onClose: () => void }) {
  const { t } = useTranslation(['failover', 'common']);
  const [f, setF] = useState(NO_BUCKET);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const { accessKeyId, secretAccessKey } = f;
      await api(`/failover/pairs/${pair}/keys`, { method: 'PUT', body: { accessKeyId, secretAccessKey } });
      onClose();
    } catch (e2) {
      setErr(errorText(e2));
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title={t('bucket.keysTitle', { bucket })}>
      <form onSubmit={submit} className="space-y-4">
        <p className="text-sm text-muted">{t('bucket.keysHint')}</p>
        <Keys value={f} onChange={setF} />
        <ErrorBox error={err} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            {t('common:actions.cancel')}
          </Button>
          <Button type="submit" variant="primary" loading={busy} disabled={!f.accessKeyId || !f.secretAccessKey}>
            {t('bucket.keysSave')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
