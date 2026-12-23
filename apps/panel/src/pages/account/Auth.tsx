// First set-up, signing in, accepting an invite.

import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { useTranslation } from 'react-i18next';
import { api, errorText, type TwoFactorMethods } from '../../lib/api.ts';
import { PasskeyLoginButton, TwoFactorStep } from '../settings/Security.tsx';
import { useAppState } from '../../lib/app-state.ts';
import { Button, Card, ErrorBox, Field, Loading, Logo } from '../../components/ui/index.ts';
import { CodeBlock } from '../../components/CodeBlock.tsx';
import { LanguageSwitch } from '../../i18n/LanguageSwitch.tsx';

// Tokens arrive in the URL fragment (#token=…) so they never reach server logs.
function fragmentToken(): string {
  return new URLSearchParams(location.hash.slice(1)).get('token') ?? '';
}

function AuthCard({ title, subtitle, children }: { title: string; subtitle?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-h-screen items-center justify-center px-4">
      <div className="w-full max-w-sm space-y-6">
        <div className="space-y-2 text-center">
          <div className="flex justify-center">
            <Logo size={40} />
          </div>
          <h1 className="text-xl font-semibold">{title}</h1>
          {subtitle && <p className="text-sm text-muted">{subtitle}</p>}
        </div>
        <Card className="p-6">{children}</Card>
        {/* Before sign-in the language is this browser's (cookie + localStorage). */}
        <div className="flex justify-center">
          <LanguageSwitch size="sm" className="w-full max-w-[14rem]" />
        </div>
      </div>
    </div>
  );
}

function PasswordFields({
  password,
  setPassword,
  confirm,
  setConfirm,
}: {
  password: string;
  setPassword: (v: string) => void;
  confirm: string;
  setConfirm: (v: string) => void;
}) {
  const { t } = useTranslation('auth');
  return (
    <>
      <Field label={t('fields.password')} hint={t('fields.passwordHint')}>
        <input
          type="password"
          autoComplete="new-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
          minLength={10}
        />
      </Field>
      <Field label={t('fields.confirmPassword')}>
        <input
          type="password"
          autoComplete="new-password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          required
        />
      </Field>
    </>
  );
}

export function SetupPage() {
  const { t } = useTranslation(['auth', 'common']);
  const { refresh } = useAppState();
  const navigate = useNavigate();
  const [token] = useState(fragmentToken);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (token) history.replaceState(null, '', '/setup');
  }, [token]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (password !== confirm) return setError(t('common:validation.passwordMismatch'));
    setBusy(true);
    setError(null);
    try {
      await api('/setup', { method: 'POST', body: { token, email, password } });
      await refresh();
      navigate('/');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  if (!token)
    return (
      <AuthCard title={t('setup.title')} subtitle={t('setup.subtitle')}>
        <p className="text-sm text-muted">{t('setup.showLink')}</p>
        <CodeBlock lang="bash" className="mt-2" code="sudo ./hangar setup-link" />
      </AuthCard>
    );

  return (
    <AuthCard title={t('setup.welcome')} subtitle={t('setup.welcomeSubtitle')}>
      <form className="space-y-4" onSubmit={submit}>
        <Field label={t('fields.email')}>
          <input type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </Field>
        <PasswordFields password={password} setPassword={setPassword} confirm={confirm} setConfirm={setConfirm} />
        <ErrorBox error={error} />
        <Button variant="primary" className="w-full" loading={busy} type="submit">
          {t('createAccount')}
        </Button>
      </form>
    </AuthCard>
  );
}

export function InvitePage() {
  const { t } = useTranslation(['auth', 'common']);
  const { refresh } = useAppState();
  const navigate = useNavigate();
  const [token] = useState(fragmentToken);
  const [email, setEmail] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!token) return setError(t('invite.missingLink'));
    history.replaceState(null, '', '/invite');
    api<{ email: string }>(`/invites/${encodeURIComponent(token)}`)
      .then((r) => setEmail(r.email))
      .catch((e) => setError(errorText(e)));
  }, [token]); // eslint-disable-line react-hooks/exhaustive-deps

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (password !== confirm) return setError(t('common:validation.passwordMismatch'));
    setBusy(true);
    setError(null);
    try {
      await api('/invites/accept', { method: 'POST', body: { token, password } });
      await refresh();
      navigate('/');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthCard title={t('invite.title')} subtitle={email ? t('invite.subtitle', { email }) : undefined}>
      {email ? (
        <form className="space-y-4" onSubmit={submit}>
          <PasswordFields password={password} setPassword={setPassword} confirm={confirm} setConfirm={setConfirm} />
          <ErrorBox error={error} />
          <Button variant="primary" className="w-full" loading={busy} type="submit">
            {t('createAccount')}
          </Button>
        </form>
      ) : error ? (
        <ErrorBox error={error} />
      ) : (
        <Loading variant="section" />
      )}
    </AuthCard>
  );
}

export function LoginPage() {
  const { t } = useTranslation('auth');
  const { refresh } = useAppState();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [second, setSecond] = useState<TwoFactorMethods | null>(null);
  const done = async () => {
    await refresh();
    const next = params.get('next');
    navigate(next && next.startsWith('/') && !next.startsWith('//') ? next : '/');
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ ok?: boolean; needs2fa?: boolean; methods?: TwoFactorMethods }>('/login', {
        method: 'POST',
        body: { email, password },
      });
      if (r.needs2fa && r.methods) setSecond(r.methods);
      else await done();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  if (second)
    return (
      <AuthCard title={t('login.secondStep')}>
        <TwoFactorStep methods={second} onDone={done} onBack={() => setSecond(null)} />
      </AuthCard>
    );

  return (
    <AuthCard title={t('login.title')}>
      <PasskeyLoginButton onDone={done} />
      <div className="my-4 flex items-center gap-3 text-xs text-muted">
        <span className="h-px flex-1 bg-[var(--line)]" />
        {t('login.or')}
        <span className="h-px flex-1 bg-[var(--line)]" />
      </div>
      <form className="space-y-4" onSubmit={submit}>
        <Field label={t('fields.email')}>
          <input
            type="email"
            autoComplete="username webauthn"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
            autoFocus
          />
        </Field>
        <Field label={t('fields.password')}>
          <input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </Field>
        <ErrorBox error={error} />
        <Button variant="primary" className="w-full" loading={busy} type="submit">
          {t('login.submit')}
        </Button>
      </form>
    </AuthCard>
  );
}
