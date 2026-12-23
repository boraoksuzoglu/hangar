// Sign-in: general, e-mail server, providers, limits.

import { useEffect, useState, type FormEvent } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { api, errorText } from '../../lib/api.ts';
import { Field, LoadGate, SaveBar, SecretInput, SettingsStack, Toggle } from '../../components/ui/index.ts';
import { Section } from './shared.tsx';

type Settings = Record<string, string | boolean>;

// Sign-in providers; `name` is the brand, the same in every language.
const PROVIDERS: { key: string; name: string }[] = [
  { key: 'GOOGLE', name: 'Google' },
  { key: 'APPLE', name: 'Apple' },
  { key: 'GITHUB', name: 'GitHub' },
  { key: 'AZURE', name: 'Microsoft (Azure)' },
  { key: 'DISCORD', name: 'Discord' },
  { key: 'GITLAB', name: 'GitLab' },
];

// Auth's limits and what each one is without a value.
const RATE_LIMITS = [
  { key: 'RATE_LIMIT_EMAIL_SENT', id: 'emails', def: 30 },
  { key: 'RATE_LIMIT_OTP', id: 'signups', def: 30 },
  { key: 'RATE_LIMIT_VERIFY', id: 'verify', def: 30 },
  { key: 'RATE_LIMIT_TOKEN_REFRESH', id: 'tokens', def: 150 },
  { key: 'RATE_LIMIT_ANONYMOUS_USERS', id: 'anonymous', def: 30 },
] as const;

// Which section of the Auth page a setting is in (the save bar says what changed).
type AuthSection = 'general' | 'smtp' | 'social' | 'limits';

const sectionOf = (k: string): AuthSection =>
  k.startsWith('SMTP_') || k.startsWith('MAILER_')
    ? 'smtp'
    : k.startsWith('RATE_LIMIT_')
      ? 'limits'
      : k === 'EXTERNAL_SKIP_NONCE_CHECK' || PROVIDERS.some((p) => k.startsWith(`${p.key}_`))
        ? 'social'
        : 'general';

export function AuthSettings({ slug }: { slug: string }) {
  const { t } = useTranslation(['projects', 'common']);
  const [s, setS] = useState<Settings | null>(null);
  const [callbackUrl, setCallbackUrl] = useState('');
  const [draft, setDraft] = useState<Settings>({});
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    api<{ settings: Settings; callbackUrl: string }>(`/projects/${slug}/settings`)
      .then((r) => {
        setS(r.settings);
        setCallbackUrl(r.callbackUrl);
        setError(null);
      })
      .catch((e) => setError(errorText(e)));
  }, [slug, attempt]);

  if (!s) return <LoadGate error={error} onRetry={() => (setError(null), setAttempt((n) => n + 1))} />;
  const v = (k: string) => (k in draft ? draft[k] : s[k]);
  const str = (k: string) => String(v(k) ?? '');
  const bool = (k: string) => v(k) === true || v(k) === 'true';
  const set = (k: string, val: string | boolean) => {
    setSaved(false);
    setDraft((d) => ({ ...d, [k]: val }));
  };
  const secretSet = (k: string) => s[k] === true;

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ settings: Settings }>(`/projects/${slug}/settings`, { method: 'PATCH', body: draft });
      setS(r.settings);
      setDraft({});
      setSaved(true);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const dirty = Object.keys(draft).length > 0;
  return (
    <form id="auth-settings" onSubmit={save}>
      <SettingsStack>
        <Section title={t('auth.sections.general')} desc={t('auth.general.desc')}>
          <Field label={t('auth.general.siteUrl')} hint={t('auth.general.siteUrlHint')}>
            <input
              value={str('SITE_URL')}
              onChange={(e) => set('SITE_URL', e.target.value)}
              placeholder="https://example.com"
            />
          </Field>
          <Field label={t('auth.general.redirectUrls')} hint={t('auth.general.redirectUrlsHint')}>
            <input
              value={str('ADDITIONAL_REDIRECT_URLS')}
              onChange={(e) => set('ADDITIONAL_REDIRECT_URLS', e.target.value)}
            />
          </Field>
          <Field label={t('auth.general.jwtExpiry')}>
            <input
              type="number"
              min={60}
              value={str('JWT_EXPIRY')}
              onChange={(e) => set('JWT_EXPIRY', e.target.value)}
            />
          </Field>
          <Toggle
            checked={!bool('DISABLE_SIGNUP')}
            onChange={(x) => set('DISABLE_SIGNUP', !x)}
            label={t('auth.general.allowSignup')}
          />
          <Toggle
            checked={bool('ENABLE_EMAIL_SIGNUP')}
            onChange={(x) => set('ENABLE_EMAIL_SIGNUP', x)}
            label={t('auth.general.emailSignin')}
          />
          <Toggle
            checked={!bool('ENABLE_EMAIL_AUTOCONFIRM')}
            onChange={(x) => set('ENABLE_EMAIL_AUTOCONFIRM', !x)}
            label={t('auth.general.confirmEmail')}
            hint={t('auth.general.confirmEmailHint')}
          />
          <Toggle
            checked={bool('ENABLE_ANONYMOUS_USERS')}
            onChange={(x) => set('ENABLE_ANONYMOUS_USERS', x)}
            label={t('auth.general.anonymous')}
          />
          <Toggle
            checked={bool('ENABLE_MANUAL_LINKING')}
            onChange={(x) => set('ENABLE_MANUAL_LINKING', x)}
            label={t('auth.general.linking')}
            hint={t('auth.general.linkingHint')}
          />
          <Toggle
            checked={!bool('AUDIT_LOG_DISABLE_POSTGRES')}
            onChange={(x) => set('AUDIT_LOG_DISABLE_POSTGRES', !x)}
            label={t('auth.general.auditLog')}
            hint={t('auth.general.auditLogHint')}
          />
          {!bool('AUDIT_LOG_DISABLE_POSTGRES') && (
            <Field label={t('auth.general.auditDays')} hint={t('auth.general.auditDaysHint')}>
              <input
                type="number"
                min={1}
                max={3650}
                value={str('HANGAR_AUTH_LOG_DAYS')}
                onChange={(e) => set('HANGAR_AUTH_LOG_DAYS', e.target.value)}
              />
            </Field>
          )}
        </Section>

        <Section
          title={t('auth.sections.smtp')}
          desc={
            <Trans
              t={t}
              i18nKey="auth.smtp.desc"
              components={{ link: <Link className="underline" to={`/projects/${slug}/emails`} /> }}
            />
          }
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t('common:fields.server')}>
              <input
                value={str('SMTP_HOST')}
                onChange={(e) => set('SMTP_HOST', e.target.value)}
                placeholder="smtp.resend.com"
              />
            </Field>
            <Field label={t('auth.smtp.port')}>
              <input value={str('SMTP_PORT')} onChange={(e) => set('SMTP_PORT', e.target.value)} placeholder="587" />
            </Field>
            <Field label={t('auth.smtp.user')}>
              <input value={str('SMTP_USER')} onChange={(e) => set('SMTP_USER', e.target.value)} autoComplete="off" />
            </Field>
            <Field
              label={t('auth.smtp.password')}
              hint={secretSet('SMTP_PASS') ? t('auth.smtp.passwordSaved') : t('auth.notSet')}
            >
              <SecretInput
                value={typeof draft.SMTP_PASS === 'string' ? draft.SMTP_PASS : ''}
                onChange={(v) => set('SMTP_PASS', v)}
                placeholder={secretSet('SMTP_PASS') ? '••••••••' : ''}
              />
            </Field>
            <Field label={t('auth.smtp.from')}>
              <input
                value={str('SMTP_ADMIN_EMAIL')}
                onChange={(e) => set('SMTP_ADMIN_EMAIL', e.target.value)}
                placeholder="no-reply@example.com"
              />
            </Field>
            <Field label={t('auth.smtp.fromName')}>
              <input value={str('SMTP_SENDER_NAME')} onChange={(e) => set('SMTP_SENDER_NAME', e.target.value)} />
            </Field>
            <Field label={t('auth.smtp.otpExpiry')} hint={t('auth.smtp.otpExpiryHint')}>
              <input
                type="number"
                min={60}
                value={str('MAILER_OTP_EXP')}
                onChange={(e) => set('MAILER_OTP_EXP', e.target.value)}
                placeholder="86400"
              />
            </Field>
            <Field label={t('auth.smtp.otpLength')} hint={t('auth.smtp.otpLengthHint')}>
              <input
                type="number"
                min={6}
                max={10}
                value={str('MAILER_OTP_LENGTH')}
                onChange={(e) => set('MAILER_OTP_LENGTH', e.target.value)}
                placeholder="6"
              />
            </Field>
          </div>
        </Section>

        <Section
          title={t('auth.sections.social')}
          desc={
            <Trans
              t={t}
              i18nKey="auth.social.desc"
              values={{ url: callbackUrl }}
              components={{ code: <code className="text-xs" /> }}
            />
          }
        >
          {PROVIDERS.map((pr) => (
            <div key={pr.key} className="space-y-3 rounded-inner border border-line p-4">
              <Toggle
                checked={bool(`${pr.key}_ENABLED`)}
                onChange={(x) => set(`${pr.key}_ENABLED`, x)}
                label={pr.name}
                hint={pr.key === 'APPLE' ? t('auth.social.appleHint') : undefined}
              />
              {bool(`${pr.key}_ENABLED`) && (
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field
                    label={t('auth.social.clientId')}
                    hint={['GOOGLE', 'APPLE'].includes(pr.key) ? t('auth.social.clientIdHint') : undefined}
                  >
                    <input
                      value={str(`${pr.key}_CLIENT_ID`)}
                      onChange={(e) => set(`${pr.key}_CLIENT_ID`, e.target.value)}
                      autoComplete="off"
                    />
                  </Field>
                  <Field
                    label={t('auth.social.secret')}
                    hint={secretSet(`${pr.key}_SECRET`) ? t('auth.social.secretSaved') : t('auth.notSet')}
                  >
                    <SecretInput
                      value={typeof draft[`${pr.key}_SECRET`] === 'string' ? String(draft[`${pr.key}_SECRET`]) : ''}
                      onChange={(v) => set(`${pr.key}_SECRET`, v)}
                      placeholder={secretSet(`${pr.key}_SECRET`) ? '••••••••' : ''}
                    />
                  </Field>
                </div>
              )}
            </div>
          ))}
          <Toggle
            checked={bool('EXTERNAL_SKIP_NONCE_CHECK')}
            onChange={(x) => set('EXTERNAL_SKIP_NONCE_CHECK', x)}
            label={t('auth.social.skipNonce')}
            hint={t('auth.social.skipNonceHint')}
          />
        </Section>

        <Section title={t('auth.sections.limits')} desc={t('auth.limits.desc')}>
          <div className="grid gap-4 sm:grid-cols-2">
            {RATE_LIMITS.map((l) => (
              <Field key={l.key} label={t(`auth.limits.${l.id}`)} hint={t(`auth.limits.${l.id}Hint`)}>
                <input
                  type="number"
                  min={1}
                  value={str(l.key)}
                  onChange={(e) => set(l.key, e.target.value)}
                  placeholder={String(l.def)}
                />
              </Field>
            ))}
          </div>
        </Section>
      </SettingsStack>

      <SaveBar
        dirty={dirty}
        busy={busy}
        error={error}
        saved={saved ? t('auth.saved') : null}
        changed={[...new Set(Object.keys(draft).map(sectionOf))].map((x) => t(`auth.sections.${x}`))}
        formId="auth-settings"
        onReset={() => {
          setDraft({});
          setError(null);
        }}
      />
    </form>
  );
}
