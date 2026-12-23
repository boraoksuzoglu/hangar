// One's own account.

import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errorText } from '../../lib/api.ts';
import { useAppState } from '../../lib/app-state.ts';
import { Button, ErrorBox, Field, Notice, SettingsSection, SettingsStack } from '../../components/ui/index.ts';
import { AccountSecurity } from '../settings/Security.tsx';
import { QuotaCard } from '../../components/Quota.tsx';
import { ThemeSwitch } from '../../lib/theme.tsx';
import { LanguageSwitch } from '../../i18n/LanguageSwitch.tsx';

export function AccountPage() {
  const { t } = useTranslation(['account', 'common']);
  const { state } = useAppState();
  const [current, setCurrent] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (password !== confirm) return setError(t('common:validation.passwordMismatch'));
    setBusy(true);
    setError(null);
    setDone(false);
    try {
      await api('/me/password', { method: 'POST', body: { current, password } });
      setDone(true);
      setCurrent('');
      setPassword('');
      setConfirm('');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const member = state.user?.role === 'member';
  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-3xl font-light tracking-tight sm:text-4xl">{t('title')}</h1>
        <p className="text-sm break-all text-muted">
          {state.user?.email} · {t(member ? 'common:roles.member' : 'common:roles.admin')}
        </p>
      </div>
      <SettingsStack>
        {member && (
          <SettingsSection title={t('quota.title')} desc={t('quota.desc')} plain>
            <QuotaCard bare />
          </SettingsSection>
        )}
        <SettingsSection title={t('appearance.title')} desc={t('appearance.desc')}>
          <ThemeSwitch className="sm:max-w-sm" />
        </SettingsSection>
        <SettingsSection title={t('language.title')} desc={t('language.desc')}>
          <LanguageSwitch className="sm:max-w-sm" />
        </SettingsSection>
        <SettingsSection title={t('password.title')} desc={t('password.desc')}>
          <form className="space-y-4" onSubmit={submit}>
            <Field label={t('password.current')}>
              <input
                type="password"
                autoComplete="current-password"
                value={current}
                onChange={(e) => setCurrent(e.target.value)}
                required
              />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label={t('password.new')}>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  minLength={10}
                />
              </Field>
              <Field label={t('password.repeat')}>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                  required
                />
              </Field>
            </div>
            <ErrorBox error={error} />
            {done && <Notice tone="ok">{t('password.updated')}</Notice>}
            <div className="flex justify-end">
              <Button variant="primary" type="submit" loading={busy}>
                {t('password.submit')}
              </Button>
            </div>
          </form>
        </SettingsSection>
        <SettingsSection title={t('twoFactor.title')} desc={t('twoFactor.desc')} plain>
          <AccountSecurity bare />
        </SettingsSection>
      </SettingsStack>
    </div>
  );
}
