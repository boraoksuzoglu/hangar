import { useState, type FormEvent } from 'react';
import { api } from '../api.ts';
import { useAppState } from '../App.tsx';
import { Button, ErrorBox, Field, Notice, SettingsSection, SettingsStack } from '../ui.tsx';
import { AccountSecurity } from './Security.tsx';
import { QuotaCard } from '../Quota.tsx';
import { ThemeSwitch } from '../theme.tsx';

export function AccountPage() {
  const { state } = useAppState();
  const [current, setCurrent] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (password !== confirm) return setError('Şifreler aynı değil.');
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
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const member = state.user?.role === 'member';
  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-3xl font-light tracking-tight sm:text-4xl">Hesap</h1>
        <p className="text-sm break-all text-muted">
          {state.user?.email} · {member ? 'Üye' : 'Yönetici'}
        </p>
      </div>
      <SettingsStack>
        {member && (
          <SettingsSection
            title="Kotan"
            desc="Kullanabileceğin kaynakları yönetici belirler. Daha fazlası için yöneticine yaz."
            plain
          >
            <QuotaCard bare />
          </SettingsSection>
        )}
        <SettingsSection
          title="Görünüm"
          desc="Sistem, cihazının açık / koyu ayarını izler. Seçim bu tarayıcıda saklanır."
        >
          <ThemeSwitch className="sm:max-w-sm" />
        </SettingsSection>
        <SettingsSection title="Şifre" desc="En az 10 karakter. Değiştirince diğer cihazlardaki oturumların kapanır.">
          <form className="space-y-4" onSubmit={submit}>
            <Field label="Mevcut şifre">
              <input
                type="password"
                autoComplete="current-password"
                value={current}
                onChange={(e) => setCurrent(e.target.value)}
                required
              />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Yeni şifre">
                <input
                  type="password"
                  autoComplete="new-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  minLength={10}
                />
              </Field>
              <Field label="Yeni şifre (tekrar)">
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
            {done && <Notice tone="ok">Şifre güncellendi.</Notice>}
            <div className="flex justify-end">
              <Button variant="primary" type="submit" loading={busy}>
                Şifreyi değiştir
              </Button>
            </div>
          </form>
        </SettingsSection>
        <SettingsSection
          title="İki adımlı giriş"
          desc="Girişte şifreden sonra ikinci bir doğrulama istenir. Birden fazla yöntem ekleyebilirsin; passkey en kolayı."
          plain
        >
          <AccountSecurity bare />
        </SettingsSection>
      </SettingsStack>
    </div>
  );
}
