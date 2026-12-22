import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { COMPONENT_INFO, ComponentsPicker, type Components } from '../SupabaseComponents.tsx';
import { MoveCard } from '../MoveCard.tsx';
import { FailoverCard } from '../Failover.tsx';
import { StorageFiles } from '../StorageFiles.tsx';
import { CodeBlock } from '../CodeBlock.tsx';
import { Link, Route, Routes, useNavigate, useParams, useSearchParams } from 'react-router';
import { api, errorText, fmtMem, type Project, type Service } from '../api.ts';
import { formatMb, formatNumber } from '../i18n/format.ts';
import { ProjectBackups } from './Backups.tsx';
import { useAppState } from '../App.tsx';
import { DomainCheck, fullDomain } from '../DomainCheck.tsx';
import { DomainsSection } from './Domains.tsx';
import { AddressesSection } from './Addresses.tsx';
import { UpgradeSection } from './Upgrade.tsx';
import { FunctionsTab } from './Functions.tsx';
import { LimitsSection } from './Limits.tsx';
import { EmailTemplates } from './EmailTemplates.tsx';
import { StatsTab } from './Stats.tsx';
import { SchemaDiffSection } from './SchemaDiff.tsx';
import { GroupPicker, type GroupRef } from '../Groups.tsx';
import {
  ask,
  Button,
  CopyField,
  EmptyState,
  ErrorBox,
  Field,
  LoadGate,
  Loading,
  LogBox,
  Modal,
  Notice,
  SaveBar,
  SecretInput,
  SettingsSection,
  SettingsStack,
  SideNavLayout,
  Spinner,
  StatusBadge,
  Toggle,
  usePoll,
  useSideNavSections,
  type SideNavGroup,
  RunActions,
} from '../ui.tsx';

type Detail = {
  project: Project;
  services: Service[];
  domainStatus: { state: string; message: string; at: string } | null;
};

export function ProjectPage() {
  const { t } = useTranslation(['projects', 'common']);
  const { slug = '' } = useParams();
  const busyStates = ['creating', 'starting', 'stopping', 'deleting', 'restoring', 'upgrading'];
  const { data, error, reload } = usePoll(() => api<Detail>(`/projects/${slug}`), 4000, [slug]);
  const p = data?.project;

  if (!p) return <LoadGate error={error} onRetry={reload} />;

  const base = `/projects/${slug}`;
  // The project's pages, grouped like Settings; the routes are the old tabs.
  const nav: SideNavGroup[] = [
    {
      label: t('common:kinds.project'),
      items: [
        { label: t('nav.general'), to: base, end: true },
        { label: t('nav.functions'), to: `${base}/functions` },
        { label: t('common:kinds.backups'), to: `${base}/backups` },
      ],
    },
    {
      label: t('nav.monitoring'),
      items: [
        { label: t('nav.stats'), to: `${base}/stats` },
        { label: t('common:fields.logs'), to: `${base}/logs` },
      ],
    },
    {
      label: t('nav.configuration'),
      items: [
        { label: t('nav.auth'), to: `${base}/auth` },
        { label: t('nav.emails'), to: `${base}/emails` },
        { label: t('nav.manage'), to: `${base}/danger` },
      ],
    },
  ];

  return (
    <div className="space-y-6">
      <div>
        <Link to="/supabase" className="text-sm text-muted hover:underline">
          ← {t('list.title')}
        </Link>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <h1 className="text-4xl font-light tracking-tight">{p.name}</h1>
          <StatusBadge status={p.status} />
          <GroupPicker
            type="project"
            slug={p.slug}
            group={(p as { group?: GroupRef | null }).group}
            onChange={reload}
          />
          {busyStates.includes(p.status) && <Spinner />}
          <div className="ml-auto">
            <RunActions
              path={`/projects/${p.slug}/actions`}
              running={p.status === 'running'}
              stopped={p.status === 'stopped'}
              busy={p.busy}
              kind="project"
              onDone={reload}
            />
          </div>
        </div>
        <div className="text-sm text-muted">{p.domain ?? p.url}</div>
      </div>

      {p.status === 'error' && <ErrorBox error={t('detail.lastFailed', { message: p.statusMessage })} />}
      {p.status === 'restoring' && <Notice>{t('detail.restoring')}</Notice>}
      {/* statusMessage is the server's own (English) text; statusTone says whether it is a warning. */}
      {p.status === 'running' && p.statusMessage && !p.primaryDomainChanged && (
        <Notice tone={p.statusTone === 'warn' ? 'warn' : 'ok'}>{p.statusMessage}</Notice>
      )}
      {p.status === 'upgrading' && <Notice>{t('detail.upgrading', { message: p.statusMessage })}</Notice>}
      {p.upgradeAvailable && p.status === 'running' && (
        <Notice>
          <Trans
            t={t}
            i18nKey="detail.updateAvailable"
            components={{ link: <Link className="font-medium underline" to={`/projects/${slug}/danger`} /> }}
          />
        </Notice>
      )}
      {p.status === 'creating' && <Notice>{t('detail.creating')}</Notice>}

      <SideNavLayout label={t('detail.sections', { name: p.name })} groups={nav}>
        <Routes>
          <Route index element={<Overview d={data} reload={reload} />} />
          <Route path="auth" element={<AuthSettings slug={slug} />} />
          <Route path="emails/:type?" element={<EmailTemplates slug={slug} />} />
          <Route path="functions" element={<FunctionsTab p={p} />} />
          <Route path="stats" element={<StatsTab path={`/projects/${slug}`} />} />
          <Route path="backups" element={<ProjectBackups p={p} />} />
          <Route path="logs" element={<Logs slug={slug} services={data.services} />} />
          <Route path="danger" element={<Danger p={p} reload={reload} />} />
        </Routes>
      </SideNavLayout>
    </div>
  );
}

// Title and text on the left, the content in a card on the right; `wide`
// (logs): the title on top, the content at full width.
function Section({
  title,
  desc,
  children,
  right,
  wide = false,
  id,
}: {
  title: string;
  desc?: ReactNode;
  children: ReactNode;
  right?: ReactNode;
  wide?: boolean;
  id?: string;
}) {
  return (
    <SettingsSection id={id} title={title} desc={desc} aside={right} wide={wide}>
      {children}
    </SettingsSection>
  );
}

function Overview({ d, reload }: { d: Detail; reload: () => void }) {
  const { t } = useTranslation(['projects', 'common']);
  const p = d.project;
  const [params, setParams] = useSearchParams();
  const [keys, setKeys] = useState<{ url: string; publishable: string; anon: string } | null>(null);
  const [secret, setSecret] = useState<{ secret: string; serviceRole: string } | null>(null);
  const [studioBusy, setStudioBusy] = useState(false);
  const [studioErr, setStudioErr] = useState<string | null>(null);
  const running = p.status === 'running';

  useEffect(() => {
    if (running)
      api(`/projects/${p.slug}/keys`)
        .then(setKeys)
        .catch(() => {});
  }, [p.slug, running]);

  const openStudio = async () => {
    setStudioBusy(true);
    setStudioErr(null);
    // Open the tab right away (popup blockers), then point it at the ticket link.
    const win = window.open('about:blank', '_blank');
    try {
      const r = await api<{ url: string }>(`/projects/${p.slug}/studio`, { method: 'POST' });
      if (win) win.location.href = r.url;
      else location.href = r.url;
      reload();
    } catch (e) {
      win?.close();
      setStudioErr(errorText(e));
    } finally {
      setStudioBusy(false);
    }
  };

  // Coming back from an expired Studio session (?studio=1): offer to reopen.
  useEffect(() => {
    if (params.get('studio') === '1') {
      setParams({}, { replace: true });
    }
  }, [params, setParams]);

  return (
    <SettingsStack>
      <AddressesSection kind="project" slug={p.slug} localAddress={p.localAddress} serverName={p.serverName} />
      <Section title={t('studio.title')} desc={t('studio.desc')}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="text-sm text-muted">
            {t('studio.status', {
              state:
                p.studio === 'running'
                  ? t('studio.state.running')
                  : p.studio === 'starting'
                    ? t('studio.state.starting')
                    : t('studio.state.stopped'),
            })}
            {!p.domain && <> · {t('studio.needsDomain')}</>}
          </div>
          <Button
            variant="primary"
            className="shrink-0 whitespace-nowrap"
            onClick={openStudio}
            loading={studioBusy}
            disabled={!running || !p.domain}
          >
            {t('studio.open')}
          </Button>
        </div>
        <ErrorBox error={studioErr} />
      </Section>

      <Section title={t('connection.title')} desc={t('connection.desc')}>
        {keys ? (
          <>
            <Field label={t('connection.url')}>
              <CopyField value={keys.url} />
            </Field>
            <Field label={t('connection.publishable')} hint={t('connection.publishableHint')}>
              <CopyField value={keys.publishable} />
            </Field>
            <Field label={t('connection.anon')} hint={t('connection.anonHint')}>
              <CopyField value={keys.anon} />
            </Field>
            <Field label={t('connection.secret')} hint={t('connection.secretHint')}>
              <CopyField
                secret
                value={secret?.secret ?? null}
                onReveal={async () => setSecret(await api(`/projects/${p.slug}/keys/reveal`, { method: 'POST' }))}
              />
            </Field>
            <Field label={t('connection.serviceRole')} hint={t('connection.serviceRoleHint')}>
              <CopyField
                secret
                value={secret?.serviceRole ?? null}
                onReveal={async () => setSecret(await api(`/projects/${p.slug}/keys/reveal`, { method: 'POST' }))}
              />
            </Field>
            <CodeBlock
              lang="ts"
              title="supabase.ts"
              code={`import { createClient } from '@supabase/supabase-js'

const supabase = createClient(
  '${keys.url}',
  '${keys.publishable}'
)`}
            />
          </>
        ) : running ? (
          <Loading variant="section" />
        ) : (
          <EmptyState size="compact" icon="key" title={t('connection.notRunning')} />
        )}
      </Section>

      <Section title={t('resources.title')} desc={t('resources.desc', { size: fmtMem(p.memBytes) })}>
        {d.services.length === 0 && <EmptyState size="compact" icon="layers" title={t('resources.empty')} />}
        <table className="w-full text-sm">
          <tbody>
            {d.services.map((s) => (
              <tr key={s.service} className="border-b border-line last:border-0">
                <td className="py-1.5">{s.service}</td>
                <td className="py-1.5 text-xs text-muted">
                  {s.state === 'running' ? s.health || t('resources.running') : s.state}
                </td>
                <td className="py-1.5 text-right tabular-nums">{fmtMem(s.memBytes)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>
    </SettingsStack>
  );
}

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

function AuthSettings({ slug }: { slug: string }) {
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

const LOG_LINES = 300;

function Logs({ slug, services }: { slug: string; services: Service[] }) {
  const { t } = useTranslation(['projects', 'common']);
  const names = services.map((s) => s.service);
  const [service, setService] = useState(names.includes('auth') ? 'auth' : (names[0] ?? 'auth'));
  const { data, error, reload } = usePoll(
    () => api<{ text: string }>(`/projects/${slug}/logs/${service}?lines=${LOG_LINES}`),
    0,
    [slug, service],
  );
  return (
    <Section
      wide
      title={t('common:fields.logs')}
      desc={t('logs.desc', { n: formatNumber(LOG_LINES) })}
      right={
        <div className="flex gap-2">
          <select value={service} onChange={(e) => setService(e.target.value)} className="w-40">
            {names.map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
          <Button onClick={reload}>{t('common:actions.refresh')}</Button>
        </div>
      }
    >
      <ErrorBox error={error} />
      <LogBox>{data ? data.text || t('logs.empty') : t('common:loading')}</LogBox>
    </Section>
  );
}

// Unused components (after a grace period, only for projects with traffic):
// a suggestion with the memory it would free; nothing is turned off by itself.
function Savings({ slug, onApply }: { slug: string; onApply: (k: keyof Components) => void }) {
  const { t } = useTranslation(['projects', 'common']);
  const { data, reload } = usePoll(
    () =>
      api<{
        savings: { component: keyof Components; mb: number; days: number; requests: number }[];
      }>(`/projects/${slug}/savings`),
    0,
    [slug],
  );
  if (!data?.savings.length) return null;
  return (
    <div className="space-y-2">
      {data.savings.map((s) => (
        <div
          key={s.component}
          className="flex flex-wrap items-center justify-between gap-3 rounded-inner border border-[var(--accent-line)]/25 bg-[var(--accent)]/[0.06] px-4 py-3 text-sm"
        >
          <span>
            <Trans
              t={t}
              i18nKey="savings.unused"
              values={{ component: t(`picker.items.${s.component}.label`) }}
              components={{ b: <b /> }}
            />{' '}
            <span className="text-muted">
              {t('savings.detail', {
                count: s.days,
                requests: formatNumber(s.requests),
                component: t(`picker.items.${s.component}.label`),
                size: formatMb(s.mb),
              })}
            </span>
          </span>
          <span className="flex shrink-0 gap-2">
            <Button
              variant="ghost"
              onClick={() =>
                api(`/projects/${slug}/savings/dismiss`, { method: 'POST', body: { component: s.component } }).then(
                  reload,
                )
              }
            >
              {t('common:actions.hide')}
            </Button>
            <Button onClick={() => onApply(s.component)}>{t('savings.turnOff')}</Button>
          </span>
        </div>
      ))}
    </div>
  );
}

// Which Supabase services the project runs (only what it needs).
function Features({ slug, id }: { slug: string; id?: string }) {
  const { t } = useTranslation(['projects', 'common']);
  const { data, reload } = usePoll(() => api<Components & { functions: boolean }>(`/projects/${slug}/features`), 0, [
    slug,
  ]);
  const [draft, setDraft] = useState<Components | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!data) return null;
  const cur: Components = {
    auth: data.auth,
    rest: data.rest,
    storage: data.storage,
    imgproxy: data.imgproxy,
    realtime: data.realtime,
  };
  const value = draft ?? cur;
  const changed = (Object.keys(cur) as (keyof Components)[]).filter((k) => value[k] !== cur[k]);
  const save = async () => {
    const off = COMPONENT_INFO.filter((x) => cur[x.key] && !value[x.key]);
    if (
      off.length &&
      !(await ask({
        title:
          off.length === 1
            ? t('features.confirmOne', { component: t(`picker.items.${off[0].key}.label`) })
            : t('features.confirmMany', { count: off.length }),
        body: (
          <ul className="space-y-1.5">
            {off.map((x) => (
              <li key={x.key}>
                <b className="font-medium text-[var(--text)]">{t(`picker.items.${x.key}.label`)}:</b>{' '}
                {t(`picker.items.${x.key}.off`)}
              </li>
            ))}
            <li>{t('features.dataKept')}</li>
          </ul>
        ),
        confirm: t('features.confirm'),
      }))
    )
      return;
    setBusy(true);
    setErr(null);
    try {
      await api(`/projects/${slug}/features`, {
        method: 'PUT',
        body: Object.fromEntries(changed.map((k) => [k, value[k]])),
      });
      setDraft(null);
      reload();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsSection id={id} title={t('features.title')} desc={t('features.desc')}>
      <Savings
        slug={slug}
        onApply={(k) => setDraft({ ...cur, [k]: false, ...(k === 'storage' ? { imgproxy: false } : {}) })}
      />
      <ComponentsPicker value={value} onChange={setDraft} disabled={busy} />
      {data.functions && <p className="text-xs text-muted">{t('features.functionsOn')}</p>}
      <ErrorBox error={err} />
      {changed.length > 0 && (
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setDraft(null)} disabled={busy}>
            {t('common:actions.cancel')}
          </Button>
          <Button variant="primary" loading={busy} onClick={save}>
            {t('common:actions.apply')}
          </Button>
        </div>
      )}
    </SettingsSection>
  );
}

function Danger({ p, reload }: { p: Project; reload: () => void }) {
  const { t } = useTranslation(['projects', 'common', 'failover']);
  const navigate = useNavigate();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [delOpen, setDelOpen] = useState(false);
  const [confirm, setConfirm] = useState('');

  // Manage is long: its sections are listed under it in the side navigation
  // (only the ones on the page: moving needs a second server, for example).
  useSideNavSections([
    { label: t('manage.sections.components'), anchor: 'p-components' },
    { label: t('files.title'), anchor: 'p-files' },
    { label: t('failover:app.title'), anchor: 'p-failover' },
    { label: t('common:fields.server'), anchor: 'p-move' },
    { label: t('manage.sections.domains'), anchor: 'p-domains' },
    { label: t('common:fields.version'), anchor: 'p-version' },
    { label: t('manage.sections.limits'), anchor: 'p-limits' },
    { label: t('manage.sections.clone'), anchor: 'p-clone' },
    { label: t('manage.sections.schema'), anchor: 'p-schema' },
    { label: t('delete.title'), anchor: 'p-delete' },
  ]);
  return (
    <SettingsStack>
      <Features id="p-components" slug={p.slug} />
      <StorageFiles id="p-files" slug={p.slug} />
      <FailoverCard id="p-failover" kind="project" slug={p.slug} onChange={reload} />
      <MoveCard id="p-move" kind="project" slug={p.slug} current={p.serverName ?? null} onMoved={reload} />
      <DomainsSection id="p-domains" p={p} />
      <UpgradeSection id="p-version" p={p} reload={reload} />

      <LimitsSection id="p-limits" p={p} />

      <CloneSection id="p-clone" p={p} />

      <SchemaDiffSection id="p-schema" p={p} />

      <Section id="p-delete" title={t('delete.title')} desc={t('delete.desc')}>
        <Button variant="danger" onClick={() => setDelOpen(true)} disabled={p.busy}>
          {t('delete.title')}
        </Button>
      </Section>

      <Modal open={delOpen} onClose={() => setDelOpen(false)} title={t('common:confirm.delete', { name: p.name })}>
        <form
          className="space-y-4"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy('delete');
            setError(null);
            try {
              await api(`/projects/${p.slug}`, { method: 'DELETE', body: { confirm } });
              navigate('/supabase');
            } catch (err) {
              setError(errorText(err));
            } finally {
              setBusy(null);
            }
          }}
        >
          <Notice tone="warn">{t('delete.warning')}</Notice>
          <Field label={t('delete.typeSlug', { slug: p.slug })}>
            <input value={confirm} onChange={(e) => setConfirm(e.target.value)} autoFocus />
          </Field>
          <ErrorBox error={error} />
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={() => setDelOpen(false)}>
              {t('common:actions.cancel')}
            </Button>
            <Button variant="danger" type="submit" disabled={confirm !== p.slug} loading={busy === 'delete'}>
              {t('delete.submit')}
            </Button>
          </div>
        </form>
      </Modal>
    </SettingsStack>
  );
}

function CloneSection({ p, id }: { p: Project; id?: string }) {
  const { t } = useTranslation(['projects', 'common']);
  const navigate = useNavigate();
  const { state } = useAppState();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(() => t('clone.defaultName', { name: p.name }));
  const [slug, setSlug] = useState(() => `${p.slug}-${t('clone.slugSuffix')}`.slice(0, 32));
  const [domain, setDomain] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <Section id={id} title={t('clone.title')} desc={t('clone.desc')}>
      <Button onClick={() => setOpen(true)} disabled={p.busy || !['running', 'stopped'].includes(p.status)}>
        {t('clone.open')}
      </Button>
      <Modal open={open} onClose={() => setOpen(false)} title={t('clone.modalTitle', { name: p.name })}>
        <form
          className="space-y-4"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setErr(null);
            try {
              await api(`/projects/${p.slug}/clone`, { method: 'POST', body: { name, slug, domain } });
              navigate(`/projects/${slug}`);
            } catch (e2) {
              setErr(errorText(e2));
            } finally {
              setBusy(false);
            }
          }}
        >
          <Field label={t('common:fields.name')}>
            <input value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label={t('common:fields.shortName')}>
            <input value={slug} onChange={(e) => setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))} />
          </Field>
          <Field
            label={t('common:fields.address')}
            hint={
              state.domainSuffix
                ? t('clone.addressHint', { domain: `${slug || t('create.slugExample')}.${state.domainSuffix}` })
                : undefined
            }
          >
            <input
              value={domain}
              onChange={(e) => setDomain(e.target.value.toLowerCase().trim())}
              placeholder={state.domainSuffix ? `${slug}.${state.domainSuffix}` : 'staging.example.com'}
            />
          </Field>
          <DomainCheck
            domain={fullDomain(
              domain,
              state.domainSuffix,
              state.domainSuffix && slug ? `${slug}.${state.domainSuffix}` : '',
            )}
            server={p.serverName ?? ''}
          />
          <Notice>{t('clone.note')}</Notice>
          <ErrorBox error={err} />
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={() => setOpen(false)}>
              {t('common:actions.cancel')}
            </Button>
            <Button variant="primary" type="submit" loading={busy}>
              {t('clone.submit')}
            </Button>
          </div>
        </form>
      </Modal>
    </Section>
  );
}
