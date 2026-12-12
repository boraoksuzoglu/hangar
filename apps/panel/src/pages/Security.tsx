// i18n-pending: security — strings here are not translated yet; translate them, then delete this line.
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import QRCode from 'qrcode';
import i18n from 'i18next';
import { Trans, useTranslation } from 'react-i18next';
import { api, errorText, setReauthHandler, type TwoFactorMethods } from '../api.ts';
import { useAppState } from '../App.tsx';
import { Link } from 'react-router';
import {
  ask,
  Button,
  chipClass,
  Card,
  CopyButton,
  CopyField,
  ErrorBox,
  Field,
  LoadGate,
  Modal,
  Notice,
  OptionCards,
  SettingsSection,
  SettingsStack,
  Toggle,
  usePoll,
  type OptionCard,
} from '../ui.tsx';

const passkeySupported = () => typeof window !== 'undefined' && !!window.PublicKeyCredential;
const errText = (e: unknown) => {
  const m = (e as Error).message ?? String(e);
  if (/NotAllowedError|cancel|timed out|The operation either timed out/i.test(m))
    return i18n.t('auth:twoFactor.cancelled');
  return errorText(e);
};

// ---------------- shared: code input for one method ----------------

type Method = 'passkey' | 'totp' | 'recovery';

function MethodPicker({
  methods,
  value,
  onChange,
}: {
  methods: TwoFactorMethods;
  value: Method;
  onChange: (m: Method) => void;
}) {
  const { t } = useTranslation('auth');
  const items: { key: Method; show: boolean }[] = [
    { key: 'passkey', show: methods.passkey && passkeySupported() },
    { key: 'totp', show: methods.totp },
    { key: 'recovery', show: methods.recovery > 0 },
  ];
  return (
    <div className="flex flex-wrap gap-1">
      {items
        .filter((i) => i.show)
        .map((i) => (
          <button
            key={i.key}
            type="button"
            onClick={() => onChange(i.key)}
            aria-pressed={value === i.key}
            className={chipClass(value === i.key)}
          >
            {t(`twoFactor.methods.${i.key}`)}
          </button>
        ))}
    </div>
  );
}

export function firstMethod(m: TwoFactorMethods): Method {
  if (m.passkey && passkeySupported()) return 'passkey';
  if (m.totp) return 'totp';
  return 'recovery';
}

// Verifies one method. `base` is '/login' (second step) or '/me/reauth'.
function VerifyForm({
  methods,
  base,
  onDone,
  extra,
}: {
  methods: TwoFactorMethods;
  base: 'login' | 'reauth';
  onDone: () => void;
  extra?: (b: Record<string, unknown>) => Record<string, unknown>;
}) {
  const { t } = useTranslation('auth');
  const [method, setMethod] = useState<Method>(firstMethod(methods));
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const paths =
    base === 'login'
      ? { code: '/login/2fa', pkOptions: '/login/passkey/options', pkVerify: '/login/passkey/verify' }
      : { code: '/me/reauth', pkOptions: '/me/reauth/passkey/options', pkVerify: '/me/reauth/passkey/verify' };
  const withExtra = (b: Record<string, unknown>) => (extra ? extra(b) : b);

  const passkey = async () => {
    setBusy(true);
    setErr(null);
    try {
      const o = await api<{ options: any; challengeId: string }>(paths.pkOptions, { method: 'POST' });
      const response = await startAuthentication({ optionsJSON: o.options });
      await api(paths.pkVerify, { method: 'POST', body: withExtra({ challengeId: o.challengeId, response }) });
      onDone();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api(paths.code, { method: 'POST', body: withExtra({ method, code }) });
      onDone();
    } catch (e2) {
      setErr(errText(e2));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    setCode('');
    setErr(null);
  }, [method]);

  return (
    <div className="space-y-4">
      <MethodPicker methods={methods} value={method} onChange={setMethod} />
      {method === 'passkey' ? (
        <Button variant="primary" className="w-full" onClick={passkey} loading={busy}>
          {t('twoFactor.verifyPasskey')}
        </Button>
      ) : (
        <form className="space-y-3" onSubmit={submit}>
          <Field label={method === 'recovery' ? t('twoFactor.methods.recovery') : t('twoFactor.code')}>
            <input
              value={code}
              onChange={(e) => setCode(e.target.value.trim())}
              inputMode={method === 'recovery' ? 'text' : 'numeric'}
              autoComplete="one-time-code"
              placeholder={method === 'recovery' ? 'abcd-efgh' : '123456'}
              autoFocus
              required
            />
          </Field>
          <Button variant="primary" className="w-full" type="submit" loading={busy}>
            {t('twoFactor.verify')}
          </Button>
        </form>
      )}
      <ErrorBox error={err} />
    </div>
  );
}

// ---------------- login: second step ----------------

export function TwoFactorStep({
  methods,
  onDone,
  onBack,
}: {
  methods: TwoFactorMethods;
  onDone: () => void;
  onBack: () => void;
}) {
  const { t } = useTranslation('auth');
  const [remember, setRemember] = useState(false);
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted">{t('twoFactor.intro')}</p>
      <VerifyForm methods={methods} base="login" onDone={onDone} extra={(b) => ({ ...b, remember })} />
      <Toggle checked={remember} onChange={setRemember} label={t('twoFactor.remember')} />
      <button type="button" className="text-xs text-muted underline" onClick={onBack}>
        {t('twoFactor.back')}
      </button>
    </div>
  );
}

export function PasskeyLoginButton({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation('auth');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!passkeySupported()) return null;
  return (
    <div className="space-y-2">
      <Button
        className="w-full"
        loading={busy}
        onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            const o = await api<{ options: any; challengeId: string }>('/login/passkey/options', { method: 'POST' });
            const response = await startAuthentication({ optionsJSON: o.options });
            await api('/login/passkey/verify', { method: 'POST', body: { challengeId: o.challengeId, response } });
            onDone();
          } catch (e) {
            setErr(errText(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        {t('login.passkey')}
      </Button>
      <ErrorBox error={err} />
    </div>
  );
}

// ---------------- re-verification for sensitive actions ----------------

export function ReauthHost() {
  const { t } = useTranslation('auth');
  const { state } = useAppState();
  const [open, setOpen] = useState(false);
  const resolver = useRef<((ok: boolean) => void) | null>(null);
  useEffect(() => {
    setReauthHandler(
      () =>
        new Promise<boolean>((resolve) => {
          resolver.current = resolve;
          setOpen(true);
        }),
    );
    return () => setReauthHandler(null);
  }, []);
  const close = (ok: boolean) => {
    setOpen(false);
    resolver.current?.(ok);
    resolver.current = null;
  };
  const methods = state.twoFactor?.methods;
  if (!methods) return null;
  return (
    <Modal open={open} onClose={() => close(false)} title={t('reauth.title')}>
      <div className="space-y-4">
        <p className="text-sm text-muted">{t('reauth.body')}</p>
        <VerifyForm methods={methods} base="reauth" onDone={() => close(true)} />
      </div>
    </Modal>
  );
}

// ---------------- recovery codes ----------------

function RecoveryCodes({ codes, onClose }: { codes: string[] | null; onClose: () => void }) {
  const { t } = useTranslation('auth');
  return (
    <Modal open={!!codes} onClose={onClose} title={t('recoveryCodes.title')}>
      <div className="space-y-4">
        <Notice tone="warn">
          <Trans t={t} i18nKey="recoveryCodes.notice" components={{ b: <b /> }} />
        </Notice>
        <pre className="grid grid-cols-2 gap-2 rounded-inner border border-line bg-panel-2 p-3 text-center font-mono text-sm sm:p-4">
          {codes?.map((c) => (
            <span key={c}>{c}</span>
          ))}
        </pre>
        <div className="flex justify-between">
          <CopyButton value={() => (codes ?? []).join('\n')} />
          <Button variant="primary" onClick={onClose}>
            {t('recoveryCodes.saved')}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

// ---------------- account: methods ----------------

type Sec = {
  methods: TwoFactorMethods;
  passkeys: { id: string; name: string; createdAt: string; lastUsedAt: string | null }[];
  required: boolean;
  trustedIp: boolean;
};

function Row({
  title,
  desc,
  status,
  children,
}: {
  title: string;
  desc: string;
  status: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="space-y-3 border-b border-line py-4 last:border-0">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="font-medium">{title}</div>
          <div className="text-sm text-muted">{desc}</div>
        </div>
        <div className="text-sm">{status}</div>
      </div>
      {children}
    </div>
  );
}

// `bare`: without its own title (the Hesap page shows it beside the card).
export function AccountSecurity({ bare = false }: { bare?: boolean }) {
  const { refresh } = useAppState();
  const { data, error, reload } = usePoll(() => api<Sec>('/me/security'), 0);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [totp, setTotp] = useState<{ secret: string; qr: string } | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [pkName, setPkName] = useState(() =>
    /Mac/i.test(navigator.userAgent) ? 'MacBook' : /iPhone/i.test(navigator.userAgent) ? 'iPhone' : 'Bu cihaz',
  );

  const after = async (r?: { recoveryCodes?: string[] | null }) => {
    reload();
    // Show new recovery codes first: refreshing the app state can leave the
    // setup screen, which would unmount this dialog before it is read.
    if (r?.recoveryCodes) setCodes(r.recoveryCodes);
    else await refresh();
  };
  const act = async (key: string, fn: () => Promise<any>) => {
    setBusy(key);
    setErr(null);
    try {
      await after(await fn());
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(null);
    }
  };
  if (!data) return <LoadGate error={error} onRetry={reload} variant="section" card />;
  const m = data.methods;

  return (
    <Card className="px-5 py-1 sm:px-6">
      {bare ? (
        data.trustedIp && (
          <div className="pt-4">
            <Notice>Güvenilir bir IP adresindesin; buradan girişte ikinci adım sorulmaz.</Notice>
          </div>
        )
      ) : (
        <div className="pt-4">
          <div className="font-medium">İki adımlı giriş</div>
          <div className="text-sm text-muted">
            Girişte şifreden sonra ikinci bir doğrulama. Birden fazla yöntem ekleyebilirsin.
            {data.trustedIp && ' Güvenilir bir IP adresindesin; burada ikinci adım sorulmaz.'}
          </div>
        </div>
      )}

      <Row
        title="Passkey"
        desc="Touch ID, Face ID ya da güvenlik anahtarı. En güvenli ve en kolay yöntem; şifresiz giriş de sağlar."
        status={m.passkeys ? `✓ ${m.passkeys} kayıtlı` : 'kapalı'}
      >
        {data.passkeys.map((p) => (
          <div key={p.id} className="flex items-center justify-between gap-2 text-sm">
            <span className="min-w-0">
              {p.name}{' '}
              <span className="text-xs text-muted">
                · eklendi {new Date(p.createdAt.replace(' ', 'T') + 'Z').toLocaleDateString('tr-TR')}
              </span>
            </span>
            <Button
              variant="ghost"
              onClick={async () =>
                (await ask({
                  title: `${p.name} silinsin mi?`,
                  body: 'Bu geçiş anahtarıyla artık giriş yapılamaz.',
                  confirm: 'Sil',
                })) && act(`pk-${p.id}`, () => api(`/me/passkeys/${encodeURIComponent(p.id)}`, { method: 'DELETE' }))
              }
            >
              Sil
            </Button>
          </div>
        ))}
        {passkeySupported() ? (
          <div className="flex flex-wrap items-end gap-2">
            <div className="w-full sm:w-56">
              <Field label="Passkey adı">
                <input value={pkName} onChange={(e) => setPkName(e.target.value)} />
              </Field>
            </div>
            <Button
              loading={busy === 'pk'}
              onClick={() =>
                act('pk', async () => {
                  const o = await api<{ options: any; challengeId: string }>('/me/passkeys/options', {
                    method: 'POST',
                  });
                  const response = await startRegistration({ optionsJSON: o.options });
                  return api('/me/passkeys/verify', {
                    method: 'POST',
                    body: { challengeId: o.challengeId, response, name: pkName },
                  });
                })
              }
            >
              Bu cihaza passkey ekle
            </Button>
          </div>
        ) : (
          <div className="text-xs text-muted">Bu tarayıcı passkey desteklemiyor.</div>
        )}
      </Row>

      <Row
        title="Doğrulama uygulaması"
        desc="Google Authenticator, 1Password ya da Apple Şifreler'den 6 haneli kod."
        status={m.totp ? '✓ açık' : 'kapalı'}
      >
        {m.totp ? (
          <Button
            variant="ghost"
            onClick={async () =>
              (await ask({
                title: 'Doğrulama uygulaması kapatılsın mı?',
                body: 'Girişte artık uygulamadaki kod sorulmaz.',
                confirm: 'Kapat',
              })) && act('totp-off', () => api('/me/2fa/totp', { method: 'DELETE' }))
            }
          >
            Kapat
          </Button>
        ) : totp ? (
          <div className="flex flex-wrap items-start gap-4">
            <img src={totp.qr} alt="QR kod" className="h-40 w-40 rounded-inner bg-white p-2" />
            <form
              className="min-w-56 flex-1 space-y-2"
              onSubmit={(e) => {
                e.preventDefault();
                act('totp-ok', async () => {
                  const r = await api('/me/2fa/totp/confirm', { method: 'POST', body: { code: totpCode } });
                  setTotp(null);
                  setTotpCode('');
                  return r;
                });
              }}
            >
              <div className="text-sm text-muted">
                QR kodu uygulamayla okut ve gösterilen kodu gir. Okutamazsan anahtarı elle ekle:
              </div>
              <CopyField value={totp.secret} />
              <input
                value={totpCode}
                onChange={(e) => setTotpCode(e.target.value.trim())}
                inputMode="numeric"
                placeholder="123456"
                autoComplete="one-time-code"
                required
              />
              <Button variant="primary" type="submit" loading={busy === 'totp-ok'}>
                Doğrula ve aç
              </Button>
            </form>
          </div>
        ) : (
          <Button
            loading={busy === 'totp'}
            onClick={() =>
              act('totp', async () => {
                const r = await api<{ secret: string; otpauthUrl: string }>('/me/2fa/totp/start', { method: 'POST' });
                setTotp({ secret: r.secret, qr: await QRCode.toDataURL(r.otpauthUrl, { margin: 1, width: 320 }) });
              })
            }
          >
            Kur
          </Button>
        )}
      </Row>

      <Row
        title="Kurtarma kodları"
        desc="Diğer yöntemlere erişemediğinde kullanılan tek seferlik kodlar."
        status={m.recovery ? `${m.recovery} kod kaldı` : '—'}
      >
        {(m.totp || m.passkey) && (
          <Button
            loading={busy === 'rec'}
            onClick={async () =>
              (await ask({
                title: 'Yeni kurtarma kodları üretilsin mi?',
                body: 'Eski kodlar geçersiz olur.',
                confirm: 'Yeni kodlar üret',
                danger: false,
              })) && act('rec', () => api('/me/2fa/recovery', { method: 'POST' }))
            }
          >
            Yeni kodlar üret
          </Button>
        )}
      </Row>

      <Row
        title="Hatırlanan cihazlar"
        desc="“Bu cihazı 30 gün hatırla” dediğin tarayıcılar ve diğer açık oturumlar."
        status=""
      >
        <Button
          variant="ghost"
          loading={busy === 'forget'}
          onClick={() => act('forget', () => api('/me/devices/forget', { method: 'POST' }))}
        >
          Tüm cihazları unut ve diğer oturumları kapat
        </Button>
      </Row>

      {err && (
        <div className="pb-4">
          <ErrorBox error={err} />
        </div>
      )}
      <RecoveryCodes
        codes={codes}
        onClose={() => {
          setCodes(null);
          refresh();
        }}
      />
    </Card>
  );
}

export function SetupRequiredPage() {
  const { refresh } = useAppState();
  return (
    <div className="mx-auto max-w-2xl space-y-4">
      <Notice tone="warn">
        <b>Hesabın için iki adımlı giriş zorunlu.</b> Devam etmek için en az bir yöntem ekle: passkey ya da doğrulama
        uygulaması.
      </Notice>
      <AccountSecurity />
      <Button onClick={refresh}>Devam</Button>
    </div>
  );
}

// ---------------- admin: settings ----------------

type Require = 'admins' | 'all' | 'none';
const REQUIRE_OPTIONS: OptionCard<Require>[] = [
  {
    id: 'admins',
    label: 'Yöneticiler için zorunlu',
    tag: 'önerilen',
    hint: 'İkinci adımı olmayan yöneticilerden panele girince önce onu kurmaları istenir. Üyeler isterse Hesap sayfasından açar.',
  },
  {
    id: 'all',
    label: 'Herkes için zorunlu',
    hint: 'Yöneticiler ve üyeler, ikinci adımı kurmadan panele devam edemez.',
  },
  {
    id: 'none',
    label: 'Zorunlu değil',
    hint: 'Herkes isterse açar. İkinci adımı açık olanlara girişte yine sorulur.',
  },
];

export function SecuritySettingsPage() {
  const { state } = useAppState();
  const { data, error, reload, setData } = usePoll(
    () => api<{ require: Require; trustedIps: string[]; yourIp: string }>('/security'),
    0,
  );
  const [newIp, setNewIp] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<{ part: 'require' | 'ips'; text: string } | null>(null);
  const [saved, setSaved] = useState<'require' | 'ips' | null>(null);
  if (!data) return <LoadGate error={error} onRetry={reload} />;
  const save = async (part: 'require' | 'ips', body: Record<string, unknown>) => {
    setErr(null);
    setSaved(null);
    setBusy(part);
    try {
      setData({
        ...data,
        ...(await api<{ require: Require; trustedIps: string[] }>('/security', { method: 'PUT', body })),
      });
      setSaved(part);
      return true;
    } catch (e) {
      setErr({ part, text: errText(e) });
      reload();
      return false;
    } finally {
      setBusy(null);
    }
  };
  const setIps = (list: string[]) => save('ips', { trustedIps: list });
  const mine = state.twoFactor?.methods;
  const meWithout = mine && !mine.totp && !mine.passkey;
  const hitsMe = data.require === 'all' || (data.require === 'admins' && state.user?.role === 'admin');
  const listed = data.trustedIps.includes(data.yourIp);

  return (
    <SettingsStack>
      <SettingsSection
        title="İki adımlı giriş"
        desc={
          <>
            Şifreden sonra passkey ya da doğrulama uygulaması kodu istenir; şifre ele geçse bile hesaba girilemez. Kendi
            yöntemlerini{' '}
            <Link to="/account" className="underline">
              Hesap
            </Link>{' '}
            sayfasında yönetirsin.
          </>
        }
      >
        <div className="text-[13px] font-medium text-[var(--text)]/90">Kimler için zorunlu olsun?</div>
        <OptionCards
          label="İki adımlı giriş kimler için zorunlu"
          options={REQUIRE_OPTIONS}
          value={data.require}
          disabled={busy === 'require'}
          onChange={(v) => v !== data.require && save('require', { require: v })}
        />
        {meWithout && hitsMe && (
          <Notice tone="warn">Senin hesabında henüz ikinci adım yok; devam etmeden önce onu kurman istenecek.</Notice>
        )}
        {err?.part === 'require' && <ErrorBox error={err.text} />}
        {saved === 'require' && <p className="text-sm text-[var(--accent-text)]">Kaydedildi.</p>}
      </SettingsSection>

      <SettingsSection
        title="Güvenilir IP adresleri"
        desc="Bu adreslerden girişte ikinci adım istenmez; ör. ofisinin sabit IP'si. Kafe ya da mobil hat gibi paylaşılan ağları ekleme: aynı IP'yi başkaları da kullanır."
      >
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-inner border border-line bg-surface-0 px-4 py-3">
          <div className="min-w-0 text-sm">
            <div className="text-muted">Senin şu anki adresin</div>
            <code className="font-mono break-all">{data.yourIp}</code>
          </div>
          {listed ? (
            <span className="text-sm text-muted">✓ Listede</span>
          ) : !/^[\d.]+$|:/.test(data.yourIp) ? null : (
            <Button loading={busy === 'ips' && !newIp} onClick={() => setIps([...data.trustedIps, data.yourIp])}>
              Ekle
            </Button>
          )}
        </div>

        {data.trustedIps.length === 0 ? (
          <p className="text-sm text-muted">Liste boş: her yerden girişte ikinci adım sorulur.</p>
        ) : (
          <ul className="divide-y divide-[var(--line)] rounded-inner border border-line">
            {data.trustedIps.map((ip) => (
              <li key={ip} className="flex items-center justify-between gap-3 py-1.5 pr-1.5 pl-4">
                <code className="min-w-0 font-mono text-sm break-all">{ip}</code>
                <Button
                  variant="ghost"
                  disabled={!!busy}
                  onClick={() => setIps(data.trustedIps.filter((x) => x !== ip))}
                  aria-label={`${ip} adresini kaldır`}
                >
                  Kaldır
                </Button>
              </li>
            ))}
          </ul>
        )}

        <form
          className="space-y-1.5"
          onSubmit={async (e) => {
            e.preventDefault();
            const v = newIp.trim();
            if (!v) return;
            if (await setIps([...data.trustedIps.filter((x) => x !== v), v])) setNewIp('');
          }}
        >
          <label htmlFor="trusted-ip" className="block text-[13px] font-medium text-[var(--text)]/90">
            Adres ya da aralık ekle
          </label>
          <div className="flex gap-2">
            <input
              id="trusted-ip"
              value={newIp}
              onChange={(e) => setNewIp(e.target.value)}
              placeholder="203.0.113.7"
              className="min-w-0 flex-1 font-mono"
              autoComplete="off"
              spellCheck={false}
            />
            <Button type="submit" className="shrink-0" disabled={!newIp.trim()} loading={busy === 'ips' && !!newIp}>
              Ekle
            </Button>
          </div>
          <p className="text-xs text-muted">
            Tek adres (203.0.113.7) ya da aralık (203.0.113.0/24, 2001:db8::/48). En fazla 20 kayıt.
          </p>
        </form>
        {err?.part === 'ips' && <ErrorBox error={err.text} />}
        {saved === 'ips' && <p className="text-sm text-[var(--accent-text)]">Kaydedildi.</p>}
      </SettingsSection>
    </SettingsStack>
  );
}
