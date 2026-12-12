// i18n-pending: settings-audit — strings here are not translated yet; translate them, then delete this line.
import { useEffect, useState } from 'react';
import { api } from '../api.ts';
import { Button, chipClass, Card, EmptyState, ErrorBox, LoadGate, SettingsSection } from '../ui.tsx';

type Entry = {
  id: number;
  at: string;
  action: string;
  target: string;
  detail: string;
  userId: number | null;
  email: string | null;
};

const KINDS: { label: string; value: string }[] = [
  { label: 'Hepsi', value: '' },
  { label: 'Girişler', value: 'login,setup,password' },
  { label: 'Güvenlik', value: '2fa,security,keys' },
  { label: 'Supabase', value: 'project,domain,studio,backup,supabase,functions' },
  { label: 'Uygulamalar', value: 'app,github' },
  { label: 'Servisler ve hazır uygulamalar', value: 'service' },
  { label: 'AI', value: 'mcp' },
  { label: 'Kullanıcılar', value: 'user,invite' },
  { label: 'Sistem', value: 'hangar' },
  { label: 'Bildirimler', value: 'notify' },
];

const LABELS: Record<string, string> = {
  'setup.admin': 'İlk yönetici hesabı oluşturuldu',
  login: 'Giriş yaptı',
  'login.failed': 'Hatalı giriş denemesi',
  'login.trusted_ip': 'Güvenilir IP adresinden giriş',
  'login.remembered_device': 'Hatırlanan cihazdan giriş',
  'login.2fa_totp': 'Giriş: doğrulama uygulaması kodu',
  'login.2fa_telegram': 'Giriş: Telegram kodu',
  'login.2fa_recovery': 'Giriş: kurtarma kodu',
  'login.2fa_passkey': 'Giriş: passkey ile ikinci adım',
  'login.passkey': 'Giriş: şifresiz passkey',
  'password.change': 'Şifresini değiştirdi',
  'invite.create': 'Davet gönderdi',
  'invite.accepted': 'Daveti kabul etti',
  'user.role': 'Kullanıcı rolünü değiştirdi',
  'user.delete': 'Kullanıcıyı sildi',
  'security.settings': 'Güvenlik ayarlarını değiştirdi',
  '2fa.failed': 'Hatalı doğrulama kodu',
  '2fa.recovery.used': 'Kurtarma kodu kullandı',
  '2fa.recovery.regenerate': 'Yeni kurtarma kodları üretti',
  '2fa.totp.enabled': 'Doğrulama uygulamasını ekledi',
  '2fa.totp.disabled': 'Doğrulama uygulamasını kaldırdı',
  '2fa.telegram.enabled': 'Telegram ile girişi açtı (eski)',
  '2fa.telegram.disabled': 'Telegram ile girişi kapattı (eski)',
  '2fa.passkey.added': 'Passkey ekledi',
  '2fa.passkey.removed': 'Passkey kaldırdı',
  '2fa.reset': 'İki adımlı doğrulamayı sıfırladı',
  'keys.reveal': 'Gizli anahtarları gösterdi',
  'project.create': 'Supabase projesi oluşturdu',
  'project.start': 'Projeyi başlattı',
  'project.stop': 'Projeyi durdurdu',
  'project.restart': 'Projeyi yeniden başlattı',
  'project.delete': 'Projeyi sildi',
  'project.settings': 'Proje ayarlarını değiştirdi',
  'project.owner': 'Proje sahibini değiştirdi',
  'project.restore': 'Yedekten geri yükleme başlattı',
  'project.restore.failed': 'Geri yükleme başarısız',
  'project.upgrade.start': 'Supabase güncellemesini başlattı',
  'project.upgrade': 'Supabase sürümünü güncelledi',
  'project.upgrade.failed': 'Supabase güncellemesi başarısız',
  'studio.open': "Studio'yu açtı",
  'domain.add': 'Alan adı ekledi',
  'domain.remove': 'Alan adını kaldırdı',
  'domain.primary': 'Ana alan adını değiştirdi',
  'backup.manual': 'Elle yedek aldı',
  'backup.settings': 'Yedek zamanlamasını değiştirdi',
  'backup.target': 'Yedek deposunu değiştirdi',
  'project.clone': 'Projeyi kopyaladı',
  'smtp.settings': 'SMTP ayarlarını değiştirdi',
  'smtp.test': 'SMTP test e-postası gönderdi',
  'smtp.apply': 'SMTP ayarlarını projeye uyguladı',
  'app.job.create': 'Uygulamaya iş ekledi',
  'app.job.update': 'Uygulama işini değiştirdi',
  'app.job.delete': 'Uygulama işini sildi',
  'app.job.run': 'Uygulama işini elle çalıştırdı',
  'login.new': 'Yeni cihaz ya da ağdan giriş',
  'server.add': 'Sunucu ekledi',
  'server.remove': 'Sunucuyu çıkardı',
  'server.update': 'Sunucuyu güncelledi',
  'project.schema_apply': 'Kopyadaki şema değişikliklerini uyguladı',
  'project.limits': 'Proje kaynak sınırını değiştirdi',
  'uptime.create': 'Uptime izlemesi ekledi',
  'uptime.update': 'Uptime izlemesini değiştirdi',
  'uptime.delete': 'Uptime izlemesini sildi',
  'pitr.enable': 'Belirli bir ana dönüşü açtı',
  'pitr.disable': 'Belirli bir ana dönüşü kapattı',
  'pitr.restore': 'Belirli bir andan kopya oluşturdu',
  'backup.verify': 'Yedek doğrulaması başlattı',
  'backup.verify_settings': 'Yedek doğrulama ayarını değiştirdi',
  'hangar.restore_all': 'Felaket kurtarma başlattı',
  'dns.cloudflare': 'Cloudflare DNS bağlantısını değiştirdi',
  'dns.record': 'Otomatik DNS kaydı',
  'migration.token': 'supabase.com erişim anahtarını değiştirdi',
  'migration.import': "supabase.com'dan taşıma başlattı",
  'migration.export': "supabase.com'a taşıma başlattı",
  'app.create': 'Uygulama oluşturdu',
  'app.update': 'Uygulama ayarlarını değiştirdi',
  'app.delete': 'Uygulamayı sildi',
  'app.env': 'Ortam değişkenlerini değiştirdi',
  'app.start': 'Uygulamayı başlattı',
  'app.stop': 'Uygulamayı durdurdu',
  'app.restart': 'Uygulamayı yeniden başlattı',
  'github.connect': 'GitHub bağladı',
  'github.disconnect': 'GitHub bağlantısını kaldırdı',
  'mcp.token.create': "MCP token'ı oluşturdu",
  'mcp.token.revoke': "MCP token'ını iptal etti",
  'mcp.project.pause': 'AI: projeyi durdurdu',
  'mcp.project.restore': 'AI: projeyi başlattı',
  'mcp.migration': 'AI: migration uyguladı',
  'mcp.app.create': 'AI: uygulama oluşturdu',
  'mcp.app.update': 'AI: uygulama ayarlarını değiştirdi',
  'mcp.app.deploy': 'AI: deploy başlattı',
  'mcp.app.env': 'AI: ortam değişkenlerini değiştirdi',
  'mcp.app.rollback': 'AI: eski sürüme döndü',
  'notify.telegram.token': 'Telegram botunu bağladı',
  'notify.telegram.link': 'Telegram sohbetini bağladı',
  'notify.telegram.remove': 'Telegram bağlantısını kaldırdı',
  'notify.webhook': 'Webhook ayarını değiştirdi',
  'notify.events': 'Bildirim olaylarını değiştirdi',
  'service.create': 'Servis oluşturdu',
  'service.update': 'Servis ayarlarını değiştirdi',
  'service.delete': 'Servisi sildi',
  'service.start': 'Servisi başlattı',
  'service.stop': 'Servisi durdurdu',
  'service.restart': 'Servisi yeniden başlattı',
  'service.backup': 'Servis yedeği aldı',
  'service.restore': 'Servisi yedekten geri yükledi',
  'service.reveal': 'Servis şifresini gösterdi',
  'hangar.update': "Hangar'ı güncelledi",
  'hangar.cleanup': 'Disk temizliği yaptı',
  'functions.deploy': 'Edge Function deploy etti',
  'functions.delete': 'Edge Function sildi',
  'functions.secrets': "Edge Function secret'larını değiştirdi",
  'functions.settings': 'Edge Functions ayarını değiştirdi',
  'mcp.functions.deploy': 'AI: Edge Function deploy etti',
};

const WARN = /failed|delete|reset|remove|revoke|reveal|disabled/;

function when(at: string) {
  const d = new Date(at.replace(' ', 'T') + 'Z');
  return d.toLocaleString('tr-TR', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function AuditPage() {
  const [kind, setKind] = useState('');
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = async (before?: number) => {
    setLoading(true);
    setError(null);
    try {
      const p = new URLSearchParams({ limit: '100' });
      if (kind) p.set('kind', kind);
      if (query) p.set('q', query);
      if (before) p.set('before', String(before));
      const r = await api<{ entries: Entry[]; more: boolean }>(`/audit?${p}`);
      setEntries((prev) => (before && prev ? [...prev, ...r.entries] : r.entries));
      setMore(r.more);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setEntries(null);
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, query]);

  const cols = 'md:grid md:grid-cols-[7.5rem_minmax(0,1fr)_minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1.4fr)] md:gap-4';
  return (
    <SettingsSection
      wide
      plain
      title="İşlem kaydı"
      desc="Panelden, komut satırından ve AI üzerinden yapılan işlemler. Şifreler ve gizli değerler kaydedilmez."
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap gap-1">
            {KINDS.map((k) => (
              <button
                key={k.value}
                onClick={() => setKind(k.value)}
                aria-pressed={kind === k.value}
                className={chipClass(kind === k.value)}
              >
                {k.label}
              </button>
            ))}
          </div>
          <form
            className="flex w-full gap-2 sm:ml-auto sm:w-auto"
            onSubmit={(e) => {
              e.preventDefault();
              setQuery(q.trim());
            }}
          >
            <input
              className="min-w-0 flex-1 sm:w-56"
              aria-label="İşlem kaydında ara"
              placeholder="Ara: e-posta, proje, IP…"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
            <Button type="submit">Ara</Button>
          </form>
        </div>
        {entries && <ErrorBox error={error} />}
        {!entries ? (
          <LoadGate error={error} onRetry={() => void load()} variant="rows" count={6} card />
        ) : entries.length === 0 ? (
          kind || query ? (
            <EmptyState
              icon="search"
              title="Eşleşen kayıt yok"
              description="Başka bir arama ya da tür dene."
              action={{
                label: 'Filtreyi temizle',
                onClick: () => {
                  setKind('');
                  setQ('');
                  setQuery('');
                },
              }}
            />
          ) : (
            <EmptyState
              icon="list"
              title="Henüz kayıt yok"
              description="Panelden, komut satırından ya da AI ile yapılan işlemler burada görünür."
            />
          )
        ) : (
          <Card>
            <div className={`hidden border-b border-line px-4 py-2 text-xs text-muted ${cols}`}>
              <div>Zaman</div>
              <div>Kim</div>
              <div>İşlem</div>
              <div>Hedef</div>
              <div>Ayrıntı</div>
            </div>
            {entries.map((e) => (
              <div
                key={e.id}
                className={`space-y-0.5 border-b border-line px-4 py-2.5 text-sm last:border-0 md:space-y-0 ${cols}`}
              >
                <div className="text-xs text-muted tabular-nums md:text-sm">{when(e.at)}</div>
                <div className="min-w-0 break-words">
                  {e.email ?? (e.userId ? `#${e.userId}` : <span className="text-muted">—</span>)}
                </div>
                <div className="min-w-0">
                  <span className={WARN.test(e.action) ? 'text-[var(--warn-text)]' : ''}>
                    {LABELS[e.action] ?? e.action}
                  </span>
                  {LABELS[e.action] && <div className="font-mono text-[11px] text-muted">{e.action}</div>}
                </div>
                <div className="min-w-0 font-mono text-xs break-all">{e.target}</div>
                <div className="min-w-0 text-xs text-muted break-all">{e.detail}</div>
              </div>
            ))}
            {more && (
              <div className="border-t border-line p-3 text-center">
                <Button loading={loading} onClick={() => load(entries.at(-1)?.id)}>
                  Daha eski kayıtlar
                </Button>
              </div>
            )}
          </Card>
        )}
      </div>
    </SettingsSection>
  );
}
