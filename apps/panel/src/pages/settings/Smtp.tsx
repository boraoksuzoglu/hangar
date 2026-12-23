// Settings → E-mail: the shared mail server.

import { useState, type FormEvent, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { api, errorText, type Project } from '../../lib/api.ts';
import { Link } from 'react-router';
import { useAppState } from '../../lib/app-state.ts';
import { BrandLogo } from '../../components/brands.tsx';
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
} from '../../components/ui/index.ts';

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

type PresetId = 'resend' | 'brevo' | 'ses' | 'gmail';
// The name is a product name; the hint (what to fill in) is translated at render.
const PRESETS: { id: PresetId; name: string; host: string; port: number }[] = [
  { id: 'resend', name: 'Resend', host: 'smtp.resend.com', port: 587 },
  { id: 'brevo', name: 'Brevo', host: 'smtp-relay.brevo.com', port: 587 },
  { id: 'ses', name: 'Amazon SES', host: 'email-smtp.eu-central-1.amazonaws.com', port: 587 },
  { id: 'gmail', name: 'Gmail', host: 'smtp.gmail.com', port: 587 },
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
  const { t } = useTranslation(['settings-email', 'common']);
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
        setOk(t('form.testSent', { to }));
      } else {
        await api('/smtp', { method: 'PUT', body });
        setOk(t('form.saved'));
        onSaved();
      }
    } catch (e2) {
      setErr(errorText(e2));
    } finally {
      setBusy(null);
    }
  };
  const preset = PRESETS.find((p) => p.host === f.host);
  return (
    <Section title={t('form.title')} desc={t('form.desc')}>
      <div className="flex flex-wrap gap-2">
        {PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            title={t(`presets.${p.id}`)}
            onClick={() => setF({ ...f, host: p.host, port: String(p.port) })}
            className={chipClass(f.host === p.host)}
          >
            {p.name}
          </button>
        ))}
      </div>
      <form className="space-y-4" onSubmit={(e) => run('save', e)}>
        <div className="grid gap-3 sm:grid-cols-[1fr_110px]">
          <Field label={t('form.host')} hint={preset ? t(`presets.${preset.id}`) : undefined}>
            <input value={f.host} onChange={(e) => set('host', e.target.value.trim())} placeholder="smtp.example.com" />
          </Field>
          <Field label={t('form.port')}>
            <input value={f.port} onChange={(e) => set('port', e.target.value.replace(/\D/g, ''))} />
          </Field>
          <Field label={t('form.user')}>
            <input value={f.user} onChange={(e) => set('user', e.target.value)} autoComplete="off" />
          </Field>
          <Field label={t('form.password')} hint={s.hasPass ? t('form.passwordSaved') : undefined}>
            <SecretInput value={f.pass} onChange={(v) => set('pass', v)} placeholder={s.hasPass ? '••••••••' : ''} />
          </Field>
          <Field label={t('form.from')} hint={t('form.fromHint')}>
            <input
              value={f.from}
              onChange={(e) => set('from', e.target.value.trim())}
              placeholder="no-reply@example.com"
            />
          </Field>
          <Field label={t('form.senderName')}>
            <input value={f.senderName} onChange={(e) => set('senderName', e.target.value)} />
          </Field>
        </div>
        <div className="space-y-3 border-t border-line pt-4">
          <Toggle checked={f.autoApply} onChange={(v) => set('autoApply', v)} label={t('form.autoApply')} />
          <p className="text-xs text-muted">
            <Trans
              t={t}
              i18nKey="form.notifyHint"
              components={{
                link: (
                  <Link
                    to="/settings/notifications"
                    className="text-[var(--text)] underline decoration-[var(--text)]/30 underline-offset-2 hover:decoration-[var(--text)]"
                  />
                ),
              }}
            />
          </p>
        </div>
        <ErrorBox error={err} />
        {ok && <Notice tone="ok">{ok}</Notice>}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <input
            value={to}
            onChange={(e) => setTo(e.target.value.trim())}
            className="!w-56 !text-xs"
            placeholder={t('form.testTo')}
          />
          <Button type="button" onClick={() => run('test')} loading={busy === 'test'}>
            {t('common:actions.sendTest')}
          </Button>
          <Button variant="primary" type="submit" loading={busy === 'save'}>
            {t('common:actions.save')}
          </Button>
        </div>
      </form>
    </Section>
  );
}

function Apply() {
  const { t } = useTranslation(['settings-email', 'common']);
  const { data, error, reload } = usePoll(() => api<{ projects: Project[] }>('/projects'), 0);
  const [sel, setSel] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<{ done: string[]; failed: { slug: string; error: string }[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  if (!data) return <LoadGate error={error} onRetry={reload} variant="section" card />;
  const running = data.projects.filter((p) => p.status === 'running');
  return (
    <Section title={t('apply.title')} desc={t('apply.desc')}>
      {running.length === 0 ? (
        <EmptyState size="compact" icon={<BrandLogo id="supabase" size={16} />} title={t('apply.empty')} />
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
          {t('apply.done', { count: res.done.length })}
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
          {sel.length === running.length ? t('apply.selectNone') : t('apply.selectAll')}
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
              setErr(errorText(e));
            } finally {
              setBusy(false);
            }
          }}
        >
          {t('common:actions.apply')}
        </Button>
      </div>
      <p className="text-xs text-muted">{t('apply.note')}</p>
    </Section>
  );
}
