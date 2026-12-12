// i18n-pending: projects — strings here are not translated yet; translate them, then delete this line.
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { COMPONENT_INFO, ComponentsPicker, type Components } from '../SupabaseComponents.tsx';
import { MoveCard } from '../MoveCard.tsx';
import { CodeBlock } from '../CodeBlock.tsx';
import { Link, Route, Routes, useNavigate, useParams, useSearchParams } from 'react-router';
import { api, fmtMem, type Project, type Service } from '../api.ts';
import { ProjectBackups } from './Backups.tsx';
import { useAppState } from '../App.tsx';
import { DomainCheck, fullDomain } from '../DomainCheck.tsx';
import { DomainsSection } from './Domains.tsx';
import { AddressesSection } from './Addresses.tsx';
import { UpgradeSection } from './Upgrade.tsx';
import { FunctionsTab } from './Functions.tsx';
import { LimitsSection } from './Limits.tsx';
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
  const { slug = '' } = useParams();
  const busyStates = ['creating', 'starting', 'stopping', 'deleting', 'restoring', 'upgrading'];
  const { data, error, reload } = usePoll(() => api<Detail>(`/projects/${slug}`), 4000, [slug]);
  const p = data?.project;

  if (!p) return <LoadGate error={error} onRetry={reload} />;

  const base = `/projects/${slug}`;
  // The project's pages, grouped like Ayarlar; the routes are the old tabs.
  const nav: SideNavGroup[] = [
    {
      label: 'Proje',
      items: [
        { label: 'Genel', to: base, end: true },
        { label: 'Edge Functions', to: `${base}/functions` },
        { label: 'Yedekler', to: `${base}/backups` },
      ],
    },
    {
      label: 'İzleme',
      items: [
        { label: 'İstatistik', to: `${base}/stats` },
        { label: 'Loglar', to: `${base}/logs` },
      ],
    },
    {
      label: 'Yapılandırma',
      items: [
        { label: 'Auth ayarları', to: `${base}/auth` },
        { label: 'Yönetim', to: `${base}/danger` },
      ],
    },
  ];

  return (
    <div className="space-y-6">
      <div>
        <Link to="/supabase" className="text-sm text-muted hover:underline">
          ← Supabase projeleri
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
              noun="Proje"
              onDone={reload}
            />
          </div>
        </div>
        <div className="text-sm text-muted">{p.domain ?? p.url}</div>
      </div>

      {p.status === 'error' && <ErrorBox error={`Son işlem başarısız: ${p.statusMessage}`} />}
      {p.status === 'restoring' && <Notice>Yedekten geri yükleniyor.</Notice>}
      {p.status === 'running' && p.statusMessage && (
        <Notice tone={/başarısız/.test(p.statusMessage) ? 'warn' : 'ok'}>{p.statusMessage}</Notice>
      )}
      {p.status === 'upgrading' && <Notice>Supabase güncelleniyor: {p.statusMessage}</Notice>}
      {p.upgradeAvailable && p.status === 'running' && (
        <Notice>
          Supabase güncellemesi var.{' '}
          <Link className="font-medium underline" to={`/projects/${slug}/danger`}>
            Güncelle
          </Link>
        </Notice>
      )}
      {p.status === 'creating' && <Notice>Proje kuruluyor.</Notice>}

      <SideNavLayout label={`${p.name} bölümleri`} groups={nav}>
        <Routes>
          <Route index element={<Overview d={data} reload={reload} />} />
          <Route path="auth" element={<AuthSettings slug={slug} />} />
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
      setStudioErr((e as Error).message);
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
      <AddressesSection kind="project" slug={p.slug} />
      <Section title="Studio" desc="Tablolar, SQL, Auth ve Storage. Kullanılmadığında kendiliğinden durur.">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="text-sm text-muted">
            Durum: {p.studio === 'running' ? 'açık' : p.studio === 'starting' ? 'açılıyor…' : 'kapalı'}
            {!p.domain && ' · Studio için projenin bir adresi olmalı.'}
          </div>
          <Button
            variant="primary"
            className="shrink-0 whitespace-nowrap"
            onClick={openStudio}
            loading={studioBusy}
            disabled={!running || !p.domain}
          >
            Studio'yu aç ↗
          </Button>
        </div>
        <ErrorBox error={studioErr} />
      </Section>

      <Section title="Bağlantı bilgileri" desc="Uygulamanı projeye bağlamak için.">
        {keys ? (
          <>
            <Field label="Proje URL">
              <CopyField value={keys.url} />
            </Field>
            <Field label="Publishable key" hint="Tarayıcı ve mobil uygulamalar için. RLS ile korunur.">
              <CopyField value={keys.publishable} />
            </Field>
            <Field label="Anon key" hint="Eski supabase-js sürümleri için.">
              <CopyField value={keys.anon} />
            </Field>
            <Field label="Secret key" hint="Yalnızca sunucuda kullan. RLS'i atlar.">
              <CopyField
                secret
                value={secret?.secret ?? null}
                onReveal={async () => setSecret(await api(`/projects/${p.slug}/keys/reveal`, { method: 'POST' }))}
              />
            </Field>
            <Field label="service_role key" hint="Eski format.">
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
          <EmptyState size="compact" icon="key" title="Proje çalışırken görünür" />
        )}
      </Section>

      <Section title="Kaynaklar" desc={`Toplam bellek: ${fmtMem(p.memBytes)}`}>
        {d.services.length === 0 && <EmptyState size="compact" icon="layers" title="Container yok" />}
        <table className="w-full text-sm">
          <tbody>
            {d.services.map((s) => (
              <tr key={s.service} className="border-b border-line last:border-0">
                <td className="py-1.5">{s.service}</td>
                <td className="py-1.5 text-xs text-muted">
                  {s.state === 'running' ? s.health || 'çalışıyor' : s.state}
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
const PROVIDERS: { key: string; label: string; hint?: string }[] = [
  { key: 'GOOGLE', label: 'Google' },
  { key: 'APPLE', label: 'Apple', hint: 'Client ID: Services ID ya da bundle ID. Secret: Apple’ın ürettiği JWT.' },
  { key: 'GITHUB', label: 'GitHub' },
  { key: 'AZURE', label: 'Microsoft (Azure)' },
  { key: 'DISCORD', label: 'Discord' },
  { key: 'GITLAB', label: 'GitLab' },
];

// Which section of the Auth page a setting is in (the save bar says what changed).
const sectionOf = (k: string) =>
  k.startsWith('SMTP_')
    ? 'SMTP'
    : k === 'EXTERNAL_SKIP_NONCE_CHECK' || PROVIDERS.some((p) => k.startsWith(`${p.key}_`))
      ? 'Sosyal giriş'
      : 'Genel';

function AuthSettings({ slug }: { slug: string }) {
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
      .catch((e) => setError(e.message));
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
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const dirty = Object.keys(draft).length > 0;
  return (
    <form id="auth-settings" onSubmit={save}>
      <SettingsStack>
        <Section title="Genel" desc="Kayıt, giriş yolları ve oturum süresi.">
          <Field label="Site URL" hint="E-posta bağlantılarının yönlendirdiği varsayılan adres.">
            <input
              value={str('SITE_URL')}
              onChange={(e) => set('SITE_URL', e.target.value)}
              placeholder="https://example.com"
            />
          </Field>
          <Field label="İzinli yönlendirme adresleri" hint="Virgülle ayır, ör. https://example.com/**,myapp://callback">
            <input
              value={str('ADDITIONAL_REDIRECT_URLS')}
              onChange={(e) => set('ADDITIONAL_REDIRECT_URLS', e.target.value)}
            />
          </Field>
          <Field label="Oturum süresi (JWT, saniye)">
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
            label="Yeni kayıtlara izin ver"
          />
          <Toggle
            checked={bool('ENABLE_EMAIL_SIGNUP')}
            onChange={(x) => set('ENABLE_EMAIL_SIGNUP', x)}
            label="E-posta + şifre ile giriş"
          />
          <Toggle
            checked={!bool('ENABLE_EMAIL_AUTOCONFIRM')}
            onChange={(x) => set('ENABLE_EMAIL_AUTOCONFIRM', !x)}
            label="E-posta onayı iste"
            hint="Kullanıcı e-postasını onaylamadan giriş yapamaz. SMTP gerekir."
          />
          <Toggle
            checked={bool('ENABLE_ANONYMOUS_USERS')}
            onChange={(x) => set('ENABLE_ANONYMOUS_USERS', x)}
            label="Anonim girişler"
          />
        </Section>

        <Section title="SMTP" desc="Onay, şifre sıfırlama ve magic link e-postaları için.">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Sunucu">
              <input
                value={str('SMTP_HOST')}
                onChange={(e) => set('SMTP_HOST', e.target.value)}
                placeholder="smtp.resend.com"
              />
            </Field>
            <Field label="Port">
              <input value={str('SMTP_PORT')} onChange={(e) => set('SMTP_PORT', e.target.value)} placeholder="587" />
            </Field>
            <Field label="Kullanıcı">
              <input value={str('SMTP_USER')} onChange={(e) => set('SMTP_USER', e.target.value)} autoComplete="off" />
            </Field>
            <Field
              label="Şifre"
              hint={
                secretSet('SMTP_PASS')
                  ? 'Kayıtlı. Değiştirmek için yenisini yaz; sunucu, port ya da kullanıcı değişirse yeniden girilmeli.'
                  : 'Henüz girilmedi.'
              }
            >
              <SecretInput
                value={typeof draft.SMTP_PASS === 'string' ? draft.SMTP_PASS : ''}
                onChange={(v) => set('SMTP_PASS', v)}
                placeholder={secretSet('SMTP_PASS') ? '••••••••' : ''}
              />
            </Field>
            <Field label="Gönderen adresi">
              <input
                value={str('SMTP_ADMIN_EMAIL')}
                onChange={(e) => set('SMTP_ADMIN_EMAIL', e.target.value)}
                placeholder="no-reply@example.com"
              />
            </Field>
            <Field label="Gönderen adı">
              <input value={str('SMTP_SENDER_NAME')} onChange={(e) => set('SMTP_SENDER_NAME', e.target.value)} />
            </Field>
          </div>
        </Section>

        <Section
          title="Sosyal giriş"
          desc={
            <>
              Sağlayıcıdaki callback adresi: <code className="text-xs">{callbackUrl}</code>
            </>
          }
        >
          {PROVIDERS.map((pr) => (
            <div key={pr.key} className="space-y-3 rounded-inner border border-line p-4">
              <Toggle
                checked={bool(`${pr.key}_ENABLED`)}
                onChange={(x) => set(`${pr.key}_ENABLED`, x)}
                label={pr.label}
                hint={pr.hint}
              />
              {bool(`${pr.key}_ENABLED`) && (
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Client ID">
                    <input
                      value={str(`${pr.key}_CLIENT_ID`)}
                      onChange={(e) => set(`${pr.key}_CLIENT_ID`, e.target.value)}
                      autoComplete="off"
                    />
                  </Field>
                  <Field
                    label="Secret"
                    hint={
                      secretSet(`${pr.key}_SECRET`) ? 'Kayıtlı. Değiştirmek için yenisini yaz.' : 'Henüz girilmedi.'
                    }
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
            label="ID token nonce kontrolünü atla"
            hint="Mobilde yerel Google girişi için genelde gerekir."
          />
        </Section>
      </SettingsStack>

      <SaveBar
        dirty={dirty}
        busy={busy}
        error={error}
        saved={saved ? 'Kaydedildi, Auth yeniden başlatıldı.' : null}
        changed={[...new Set(Object.keys(draft).map(sectionOf))]}
        formId="auth-settings"
        onReset={() => {
          setDraft({});
          setError(null);
        }}
      />
    </form>
  );
}

function Logs({ slug, services }: { slug: string; services: Service[] }) {
  const names = services.map((s) => s.service);
  const [service, setService] = useState(names.includes('auth') ? 'auth' : (names[0] ?? 'auth'));
  const { data, error, reload } = usePoll(
    () => api<{ text: string }>(`/projects/${slug}/logs/${service}?lines=300`),
    0,
    [slug, service],
  );
  return (
    <Section
      wide
      title="Loglar"
      desc="Bileşenin son 300 satırı."
      right={
        <div className="flex gap-2">
          <select value={service} onChange={(e) => setService(e.target.value)} className="w-40">
            {names.map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
          <Button onClick={reload}>Yenile</Button>
        </div>
      }
    >
      <ErrorBox error={error} />
      <LogBox>{data ? data.text || 'Log yok.' : 'Yükleniyor…'}</LogBox>
    </Section>
  );
}

// Unused components (after a grace period, only for projects with traffic):
// a suggestion with the memory it would free; nothing is turned off by itself.
function Savings({ slug, onApply }: { slug: string; onApply: (k: keyof Components) => void }) {
  const { data, reload } = usePoll(
    () =>
      api<{ savings: { component: keyof Components; label: string; mb: number; message: string }[] }>(
        `/projects/${slug}/savings`,
      ),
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
            <b>{s.label}</b> kullanılmıyor gibi görünüyor. <span className="text-muted">{s.message}</span>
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
              Gizle
            </Button>
            <Button onClick={() => onApply(s.component)}>Kapat…</Button>
          </span>
        </div>
      ))}
    </div>
  );
}

// Which Supabase services the project runs (only what it needs).
function Features({ slug, id }: { slug: string; id?: string }) {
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
        title: off.length === 1 ? `${off[0].label} kapatılsın mı?` : `${off.length} bileşen kapatılsın mı?`,
        body: (
          <ul className="space-y-1.5">
            {off.map((x) => (
              <li key={x.key}>
                <b className="font-medium text-[var(--text)]">{x.label}:</b> {x.off}
              </li>
            ))}
            <li>Veriler silinmez; yeniden açınca kaldığı yerden devam eder.</li>
          </ul>
        ),
        confirm: 'Kapat ve uygula',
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
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsSection id={id} title="Bileşenler" desc="Kapatılan bileşen bellek kullanmaz; veriler silinmez.">
      <Savings
        slug={slug}
        onApply={(k) => setDraft({ ...cur, [k]: false, ...(k === 'storage' ? { imgproxy: false } : {}) })}
      />
      <ComponentsPicker value={value} onChange={setDraft} disabled={busy} />
      {data.functions && <p className="text-xs text-muted">Projede fonksiyon olduğu için Edge Functions açık.</p>}
      <ErrorBox error={err} />
      {changed.length > 0 && (
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setDraft(null)} disabled={busy}>
            Vazgeç
          </Button>
          <Button variant="primary" loading={busy} onClick={save}>
            Uygula
          </Button>
        </div>
      )}
    </SettingsSection>
  );
}

// Yönetim is long: its sections are listed under it in the side navigation
// (only the ones on the page: moving needs a second server, for example).
const DANGER_SECTIONS = [
  { label: 'Bileşenler', anchor: 'p-components' },
  { label: 'Sunucu', anchor: 'p-move' },
  { label: 'Alan adları', anchor: 'p-domains' },
  { label: 'Sürüm', anchor: 'p-version' },
  { label: 'Kaynak sınırı', anchor: 'p-limits' },
  { label: 'Kopyala', anchor: 'p-clone' },
  { label: 'Şema', anchor: 'p-schema' },
  { label: 'Projeyi sil', anchor: 'p-delete' },
];

function Danger({ p, reload }: { p: Project; reload: () => void }) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [delOpen, setDelOpen] = useState(false);
  const [confirm, setConfirm] = useState('');

  useSideNavSections(DANGER_SECTIONS);
  return (
    <SettingsStack>
      <Features id="p-components" slug={p.slug} />
      <MoveCard id="p-move" kind="project" slug={p.slug} current={p.serverName ?? null} onMoved={reload} />
      <DomainsSection id="p-domains" p={p} />
      <UpgradeSection id="p-version" p={p} reload={reload} />

      <LimitsSection id="p-limits" p={p} />

      <CloneSection id="p-clone" p={p} />

      <SchemaDiffSection id="p-schema" p={p} />

      <Section
        id="p-delete"
        title="Projeyi sil"
        desc="Veritabanı, dosyalar ve ayarlar kalıcı olarak silinir. Geri alınamaz."
      >
        <Button variant="danger" onClick={() => setDelOpen(true)} disabled={p.busy}>
          Projeyi sil
        </Button>
      </Section>

      <Modal open={delOpen} onClose={() => setDelOpen(false)} title={`“${p.name}” silinsin mi?`}>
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
              setError((err as Error).message);
            } finally {
              setBusy(null);
            }
          }}
        >
          <Notice tone="warn">
            Veritabanı, dosyalar ve anahtarlar kalıcı olarak silinir. Uzak yedekler saklama süresi boyunca korunur.
          </Notice>
          <Field label={`Onaylamak için kısa adı yaz: ${p.slug}`}>
            <input value={confirm} onChange={(e) => setConfirm(e.target.value)} autoFocus />
          </Field>
          <ErrorBox error={error} />
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={() => setDelOpen(false)}>
              Vazgeç
            </Button>
            <Button variant="danger" type="submit" disabled={confirm !== p.slug} loading={busy === 'delete'}>
              Kalıcı olarak sil
            </Button>
          </div>
        </form>
      </Modal>
    </SettingsStack>
  );
}

function CloneSection({ p, id }: { p: Project; id?: string }) {
  const navigate = useNavigate();
  const { state } = useAppState();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(`${p.name} (kopya)`);
  const [slug, setSlug] = useState(`${p.slug}-kopya`.slice(0, 32));
  const [domain, setDomain] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <Section
      id={id}
      title="Projeyi kopyala"
      desc="Veritabanı, dosyalar, Edge Functions ve Auth ayarlarıyla yeni bir proje. Anahtarlar yeni üretilir."
    >
      <Button onClick={() => setOpen(true)} disabled={p.busy || !['running', 'stopped'].includes(p.status)}>
        Kopyasını oluştur
      </Button>
      <Modal open={open} onClose={() => setOpen(false)} title={`“${p.name}” kopyalansın`}>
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
              setErr((e2 as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          <Field label="Ad">
            <input value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Kısa ad">
            <input value={slug} onChange={(e) => setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))} />
          </Field>
          <Field
            label="Adres"
            hint={state.domainSuffix ? `Boş bırakırsan ${slug || 'kisa-ad'}.${state.domainSuffix}` : undefined}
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
          <Notice>Veritabanı boyutuna göre birkaç dakika sürer. Kaynak proje çalışmaya devam eder.</Notice>
          <ErrorBox error={err} />
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={() => setOpen(false)}>
              Vazgeç
            </Button>
            <Button variant="primary" type="submit" loading={busy}>
              Kopyala
            </Button>
          </div>
        </form>
      </Modal>
    </Section>
  );
}
