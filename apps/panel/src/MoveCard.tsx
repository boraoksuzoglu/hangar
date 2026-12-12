// i18n-pending: components — strings here are not translated yet; translate them, then delete this line.
import { useState } from 'react';
import { api } from './api.ts';
import { Button, chipClass, ErrorBox, Field, Notice, SettingsSection, usePoll } from './ui.tsx';

/**
 * "Move to another server" for an app, a service or a Supabase project.
 * Renders nothing on a single-server Hangar. Services and projects move by a
 * fresh backup restored on the target, so they need the backup's private key.
 * readyApp: a ready-made app (a template service) is worded as an app.
 */
export function MoveCard({
  kind,
  slug,
  current,
  onMoved,
  readyApp = false,
  id,
}: {
  kind: 'app' | 'service' | 'project';
  slug: string;
  current: string | null;
  onMoved?: () => void;
  readyApp?: boolean;
  id?: string;
}) {
  const { data } = usePoll(
    () => api<{ main: string; servers: { name: string; online: boolean }[] }>('/servers/choices'),
    0,
  );
  const [to, setTo] = useState('');
  const [identity, setIdentity] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  if (!data?.servers.length) return null;
  const here = current ?? data.main;
  const options = [
    { name: 'main', label: data.main, online: true },
    ...data.servers.map((s) => ({ name: s.name, label: s.name, online: s.online })),
  ].filter((o) => o.label !== here);
  const keyed = kind !== 'app';
  const what = kind === 'app' || readyApp ? 'Uygulama' : kind === 'service' ? 'Servis' : 'Proje';
  const submit = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ to: string; apps?: string[] }>(
        `/${kind === 'project' ? 'projects' : kind === 'app' ? 'apps' : 'services'}/${slug}/move`,
        {
          method: 'POST',
          body: { server: to, identity: keyed ? identity : undefined },
        },
      );
      setIdentity('');
      setDone(
        `${r.to} sunucusuna taşınıyor.${r.apps?.length ? ` Bağlı uygulamalar da taşınacak: ${r.apps.join(', ')}.` : ''}`,
      );
      onMoved?.();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsSection
      id={id}
      title="Başka sunucuya taşı"
      desc={
        <>
          Şu an: <b>{here}</b>.{' '}
          {kind === 'app'
            ? 'Yeni sunucuda derlenip başlatılır, ardından adres oraya geçer. Derleme başarısız olursa uygulama yerinde kalır.'
            : `Yeni bir yedekle hedef sunucuya taşınır ve eski kopya silinir. Birkaç dakika kesinti olur.${kind === 'service' && !readyApp ? ' Bu servisi kullanan uygulamalar da taşınır.' : ''}`}
        </>
      }
    >
      <Field label="Hedef sunucu" group>
        <div className="flex flex-wrap gap-1.5">
          {options.map((o) => (
            <button
              key={o.name}
              type="button"
              disabled={!o.online}
              onClick={() => setTo(o.name)}
              className={chipClass(to === o.name)}
            >
              {o.label}
            </button>
          ))}
        </div>
      </Field>
      {keyed && (
        <Field label="Yedek anahtarı" hint="Yalnızca bu taşımada kullanılır, saklanmaz.">
          <textarea
            rows={2}
            value={identity}
            onChange={(e) => setIdentity(e.target.value)}
            placeholder="AGE-SECRET-KEY-1…"
            className="font-mono text-xs"
          />
        </Field>
      )}
      <ErrorBox error={err} />
      {done && <Notice tone="ok">{done}</Notice>}
      <Button
        variant="primary"
        loading={busy}
        disabled={!to || (keyed && !identity.includes('AGE-SECRET-KEY-1'))}
        onClick={submit}
      >
        {what === 'Proje' ? 'Projeyi' : what === 'Servis' ? 'Servisi' : 'Uygulamayı'} taşı
      </Button>
    </SettingsSection>
  );
}
