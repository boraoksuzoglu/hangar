// i18n-pending: settings-email — strings here are not translated yet; translate them, then delete this line.
import { useState, type FormEvent, type ReactNode } from 'react';
import { api, type Project } from '../api.ts';
import { Link } from 'react-router';
import { useAppState } from '../App.tsx';
import { BrandLogo } from '../brands.tsx';
import {
  Button,
  chipClass,
  EmptyState,
  ErrorBox,
  Field,
  LoadGate,
  Notice,
  SecretInput,
  SettingsSection,
  SettingsStack,
  Toggle,
  usePoll,
} from '../ui.tsx';

type Smtp = {
  configured: boolean;
  host: string;
  port: number;
  user: string;
  from: string;
  senderName: string;
  notify: boolean;
  autoApply: boolean;
  hasPass: boolean;
};

function Section({ title, desc, children }: { title: string; desc?: ReactNode; children: ReactNode }) {
  return (
    <SettingsSection title={title} desc={desc}>
      {children}
    </SettingsSection>
  );
}

const PRESETS: { label: string; host: string; port: number; hint: string }[] = [
  { label: 'Resend', host: 'smtp.resend.com', port: 587, hint: 'Kullanıcı: resend, şifre: API anahtarı' },
  { label: 'Brevo', host: 'smtp-relay.brevo.com', port: 587, hint: 'Hesap e-postan ve SMTP anahtarı' },
  {
    label: 'Amazon SES',
    host: 'email-smtp.eu-central-1.amazonaws.com',
    port: 587,
    hint: 'SES SMTP kullanıcı adı ve şifresi',
  },
  { label: 'Gmail', host: 'smtp.gmail.com', port: 587, hint: 'Gmail adresin ve uygulama şifresi' },
];

export function SmtpPage() {
  const { state } = useAppState();
  const { data, error, reload } = usePoll(() => api<Smtp>('/smtp'), 0);
  if (!data) return <LoadGate error={error} onRetry={reload} />;
  return (
    <SettingsStack>
      <SmtpForm s={data} me={state.user?.email ?? ''} onSaved={reload} />
      {data.configured && <Apply />}
    </SettingsStack>
  );
}

function SmtpForm({ s, me, onSaved }: { s: Smtp; me: string; onSaved: () => void }) {
  const [f, setF] = useState({
    host: s.host,
    port: String(s.port || 587),
    user: s.user,
    pass: '',
    from: s.from,
    senderName: s.senderName || 'Hangar',
    autoApply: s.autoApply,
  });
  const [to, setTo] = useState(me);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const set = (k: keyof typeof f, v: string | boolean) => {
    setOk(null);
    setF({ ...f, [k]: v });
  };
  const run = async (what: 'save' | 'test', e?: FormEvent) => {
    e?.preventDefault();
    setBusy(what);
    setErr(null);
    setOk(null);
    try {
      const body = { ...f, port: Number(f.port) };
      if (what === 'test') {
        await api('/smtp/test', { method: 'POST', body: { ...body, to } });
        setOk(`Test e-postası ${to} adresine gönderildi.`);
      } else {
        await api('/smtp', { method: 'PUT', body });
        setOk('Kaydedildi.');
        onSaved();
      }
    } catch (e2) {
      setErr((e2 as Error).message);
    } finally {
      setBusy(null);
    }
  };
  return (
    <Section
      title="Ortak SMTP"
      desc="Projelerin kayıt onayı, şifre sıfırlama ve giriş bağlantısı e-postaları bu sunucudan gönderilir."
    >
      <div className="flex flex-wrap gap-2">
        {PRESETS.map((p) => (
          <button
            key={p.label}
            type="button"
            title={p.hint}
            onClick={() => setF({ ...f, host: p.host, port: String(p.port) })}
            className={chipClass(f.host === p.host)}
          >
            {p.label}
          </button>
        ))}
      </div>
      <form className="space-y-4" onSubmit={(e) => run('save', e)}>
        <div className="grid gap-3 sm:grid-cols-[1fr_110px]">
          <Field label="Sunucu" hint={PRESETS.find((p) => p.host === f.host)?.hint}>
            <input value={f.host} onChange={(e) => set('host', e.target.value.trim())} placeholder="smtp.example.com" />
          </Field>
          <Field label="Port">
            <input value={f.port} onChange={(e) => set('port', e.target.value.replace(/\D/g, ''))} />
          </Field>
          <Field label="Kullanıcı adı">
            <input value={f.user} onChange={(e) => set('user', e.target.value)} autoComplete="off" />
          </Field>
          <Field
            label="Şifre"
            hint={
              s.hasPass
                ? 'Kayıtlı. Boş bırakırsan değişmez; sunucu, port ya da kullanıcı değişirse yeniden girilmeli.'
                : undefined
            }
          >
            <SecretInput value={f.pass} onChange={(v) => set('pass', v)} placeholder={s.hasPass ? '••••••••' : ''} />
          </Field>
          <Field label="Gönderen adresi" hint="Alan adı SMTP sağlayıcında doğrulanmış olmalı.">
            <input
              value={f.from}
              onChange={(e) => set('from', e.target.value.trim())}
              placeholder="no-reply@example.com"
            />
          </Field>
          <Field label="Gönderen adı">
            <input value={f.senderName} onChange={(e) => set('senderName', e.target.value)} />
          </Field>
        </div>
        <div className="space-y-3 border-t border-line pt-4">
          <Toggle checked={f.autoApply} onChange={(v) => set('autoApply', v)} label="Yeni projelere otomatik uygula" />
          <p className="text-xs text-muted">
            Hangar bildirimlerini e-postayla almak için{' '}
            <Link
              to="/settings/notifications"
              className="text-[var(--text)] underline decoration-[var(--text)]/30 underline-offset-2 hover:decoration-[var(--text)]"
            >
              Bildirimler
            </Link>
            'de bir e-posta kanalı ekle.
          </p>
        </div>
        <ErrorBox error={err} />
        {ok && <Notice tone="ok">{ok}</Notice>}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <input
            value={to}
            onChange={(e) => setTo(e.target.value.trim())}
            className="!w-56 !text-xs"
            placeholder="test alıcısı"
          />
          <Button type="button" onClick={() => run('test')} loading={busy === 'test'}>
            Test gönder
          </Button>
          <Button variant="primary" type="submit" loading={busy === 'save'}>
            Kaydet
          </Button>
        </div>
      </form>
    </Section>
  );
}

function Apply() {
  const { data, error, reload } = usePoll(() => api<{ projects: Project[] }>('/projects'), 0);
  const [sel, setSel] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<{ done: string[]; failed: { slug: string; error: string }[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  if (!data) return <LoadGate error={error} onRetry={reload} variant="section" card />;
  const running = data.projects.filter((p) => p.status === 'running');
  return (
    <Section
      title="Mevcut projelere uygula"
      desc="Seçilen projelerin SMTP ayarı bununla değiştirilir. Auth birkaç saniyeliğine yeniden başlar."
    >
      {running.length === 0 ? (
        <EmptyState size="compact" icon={<BrandLogo id="supabase" size={16} />} title="Çalışan proje yok" />
      ) : (
        <div className="space-y-2">
          {running.map((p) => (
            <label key={p.slug} className="flex items-center gap-3 text-sm">
              <input
                type="checkbox"
                checked={sel.includes(p.slug)}
                onChange={(e) => setSel(e.target.checked ? [...sel, p.slug] : sel.filter((x) => x !== p.slug))}
              />
              <BrandLogo id="supabase" size={14} />
              {p.name}
              <span className="text-xs text-muted">{p.domain}</span>
            </label>
          ))}
        </div>
      )}
      <ErrorBox error={err} />
      {res && (
        <Notice tone={res.failed.length ? 'warn' : 'ok'}>
          {res.done.length} projeye uygulandı.
          {res.failed.map((f) => (
            <div key={f.slug}>
              {f.slug}: {f.error}
            </div>
          ))}
        </Notice>
      )}
      <div className="flex justify-between gap-2">
        <Button
          type="button"
          variant="ghost"
          onClick={() => setSel(sel.length === running.length ? [] : running.map((p) => p.slug))}
        >
          {sel.length === running.length ? 'Seçimi kaldır' : 'Tümünü seç'}
        </Button>
        <Button
          variant="primary"
          disabled={!sel.length}
          loading={busy}
          onClick={async () => {
            setBusy(true);
            setErr(null);
            try {
              setRes(await api('/smtp/apply', { method: 'POST', body: { slugs: sel } }));
            } catch (e) {
              setErr((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          Uygula
        </Button>
      </div>
      <p className="text-xs text-muted">
        SMTP olmadan oluşturulan projelerde e-posta onayı kapalıdır. Uyguladıktan sonra projenin Auth ayarlarından
        açabilirsin.
      </p>
    </Section>
  );
}
