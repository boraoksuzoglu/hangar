// Settings → Servers → Pair servers: which two, the port to open, and the rest under Advanced.

import { useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { api, ApiError, errorText } from '../lib/api.ts';
import { CodeBlock } from './CodeBlock.tsx';
import { BucketFields, bucketReady, NO_BUCKET } from './FailoverBucket.tsx';
import { Segmented } from './Segmented.tsx';
import { Button, ErrorBox, Field, Loading, Modal, Notice, usePoll } from './ui/index.ts';

type Server = { name: string; label: string; online: boolean; address: string | null; arch: string | null };
// Answers that another bucket solves.
const NEEDS_BUCKET = ['FAILOVER_BUCKET_LOCKED', 'FAILOVER_BUCKET_UNSUITABLE', 'FAILOVER_NO_BUCKET'];
const isIp = (s: string) => /^[0-9.]+$|^[0-9a-f:.]*:[0-9a-f:.]*$/i.test(s);

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <section className="space-y-3">
      <h3 className="flex items-center gap-2.5 text-sm font-semibold">
        <span className="num grid size-6 shrink-0 place-items-center rounded-full bg-surface-3 text-xs">{n}</span>
        {title}
      </h3>
      {children}
    </section>
  );
}

export function PairModal({
  port: defaultPort,
  nameOf,
  onClose,
  onDone,
}: {
  port: number;
  nameOf: (name: string) => string;
  onClose: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation(['failover', 'common']);
  const { data } = usePoll(() => api<{ servers: Server[]; storage: boolean }>('/failover/servers'), 10_000);
  const [picked, setPicked] = useState<[string?, string?]>([]);
  const [hosts, setHosts] = useState<Record<string, string>>({});
  const [port, setPort] = useState(String(defaultPort));
  const [where, setWhere] = useState<'backups' | 'own' | null>(null);
  const [bucket, setBucket] = useState(NO_BUCKET);
  const [refused, setRefused] = useState(false); // the backup storage cannot be used for this
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const all = data?.servers ?? [];
  const a = all.find((s) => s.name === picked[0]) ?? all.find((s) => s.name !== picked[1]);
  const b = all.find((s) => s.name === picked[1] && s !== a) ?? all.find((s) => s !== a);
  if (!data || !a || !b)
    return (
      <Modal open onClose={onClose} title={t('add.title')}>
        {data ? <p className="text-sm text-muted">{t('add.tooFew')}</p> : <Loading />}
      </Modal>
    );

  const pair = [a, b];
  const hostOf = (s: Server) => hosts[s.name]?.trim() || s.address || '';
  const away = pair.filter((s) => !s.online);
  const noAddress = pair.some((s) => !hostOf(s));
  const place = where ?? (data.storage ? 'backups' : 'own');
  const needsBucket = refused || !data.storage;
  const open = more || noAddress;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api('/failover/pairs', {
        method: 'POST',
        body: {
          a: a.name,
          b: b.name,
          hostA: hosts[a.name],
          hostB: hosts[b.name],
          port: Number(port),
          ...(place === 'own' ? { bucket } : {}),
        },
      });
      onDone();
    } catch (e2) {
      if (e2 instanceof ApiError && NEEDS_BUCKET.includes(e2.code ?? '')) {
        setRefused(true);
        setWhere('own');
      }
      setErr(errorText(e2));
      setBusy(false);
    }
  };

  const storage = (
    <>
      <Field
        label={t('bucket.where')}
        hint={refused ? undefined : t(data.storage ? 'bucket.whereHint' : 'bucket.noBackups')}
        group
      >
        <Segmented
          label={t('bucket.where')}
          options={[
            { id: 'backups', label: t('bucket.backups') },
            { id: 'own', label: t('bucket.separate') },
          ]}
          value={place}
          onChange={setWhere}
        />
      </Field>
      {place === 'own' && <BucketFields value={bucket} onChange={setBucket} />}
    </>
  );

  const side = (s: Server, i: 0 | 1) => (
    <div className="min-w-0 flex-1 space-y-1.5 rounded-card border border-line bg-surface-1 p-4">
      {all.length > 2 ? (
        <select
          aria-label={t('add.server')}
          value={s.name}
          onChange={(e) => {
            // Choosing the one from the other side swaps them.
            const to = e.target.value;
            const rest = to === pair[1 - i].name ? s.name : pair[1 - i].name;
            setPicked(i === 0 ? [to, rest] : [rest, to]);
          }}
        >
          {all.map((x) => (
            <option key={x.name} value={x.name}>
              {nameOf(x.label)}
            </option>
          ))}
        </select>
      ) : (
        <div className="truncate text-sm font-semibold">{nameOf(s.label)}</div>
      )}
      <div className="text-xs break-all text-muted">{hostOf(s) || t('add.noAddress')}</div>
    </div>
  );

  return (
    <Modal open onClose={onClose} title={t('add.title')}>
      <form onSubmit={submit} className="space-y-6">
        <p className="text-sm text-muted">{t('add.what')}</p>

        <Step n={1} title={t('add.servers')}>
          <div className="flex flex-col items-stretch gap-2 sm:flex-row sm:items-center">
            {side(a, 0)}
            <span aria-hidden className="self-center text-muted max-sm:rotate-90">
              ↔
            </span>
            {side(b, 1)}
          </div>
          {away.map((s) => (
            <Notice key={s.name} tone="warn">
              {t('add.offline', { server: nameOf(s.label) })}
            </Notice>
          ))}
          {a.arch && b.arch && a.arch !== b.arch && <Notice tone="warn">{t('add.archDiffers')}</Notice>}
        </Step>

        <Step n={2} title={t('add.openPort', { port })}>
          <p className="text-sm text-muted">{t('add.openPortWhy')}</p>
          {pair.map((s, i) => {
            const from = hostOf(pair[1 - i]);
            return (
              <div key={s.name} className="space-y-1.5">
                <p className="text-[13px] font-medium">{t('add.runOn', { server: nameOf(s.label) })}</p>
                {isIp(from) ? (
                  <CodeBlock lang="bash" wrap code={`sudo ufw allow proto tcp from ${from} to any port ${port}`} />
                ) : (
                  <p className="text-sm text-muted">{t('add.allowFrom', { from: nameOf(pair[1 - i].label), port })}</p>
                )}
              </div>
            );
          })}
          <p className="text-xs text-muted">{t('add.cloudFirewall')}</p>
        </Step>

        <Step n={3} title={t('add.then')}>
          <p className="text-sm text-muted">{t('add.thenWhat')}</p>
        </Step>

        <div className="space-y-4 border-t border-line pt-4">
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setMore(!open)}
            className="flex items-center gap-2 text-[13px] text-muted hover:text-strong"
          >
            <span aria-hidden className={open ? 'rotate-90' : ''}>
              ›
            </span>
            {t('add.advanced')}
          </button>
          {open && (
            <>
              {!needsBucket && storage}
              <div className="grid gap-3 sm:grid-cols-2">
                {pair.map((s) => (
                  <Field key={s.name} label={t('add.address', { server: nameOf(s.label) })}>
                    <input
                      value={hosts[s.name] ?? ''}
                      onChange={(e) => setHosts({ ...hosts, [s.name]: e.target.value.trim() })}
                      placeholder={s.address ?? '203.0.113.10'}
                    />
                  </Field>
                ))}
              </div>
              <p className="text-xs text-muted">{t('add.addressHint')}</p>
              <Field label={t('add.port')}>
                <input inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))} />
              </Field>
            </>
          )}
        </div>

        {needsBucket && (
          <div className="space-y-4 border-t border-line pt-4">
            <ErrorBox error={err} />
            {storage}
          </div>
        )}
        {!needsBucket && <ErrorBox error={err} />}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {busy && <span className="mr-auto text-xs text-muted">{t('add.trying')}</span>}
          <Button type="button" variant="ghost" onClick={onClose}>
            {t('common:actions.cancel')}
          </Button>
          <Button
            type="submit"
            variant="primary"
            loading={busy}
            disabled={away.length > 0 || noAddress || !port || (place === 'own' && !bucketReady(bucket))}
          >
            {t('add.submit')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
