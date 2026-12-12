// i18n-pending: status — strings here are not translated yet; translate them, then delete this line.
// Public status page (/status): no sign-in, only the monitors marked public.
import { useEffect, useState } from 'react';
import { EmptyState, ErrorState, Loading, Logo } from '../ui.tsx';
import { useAppState } from '../App.tsx';
import { useSystemTheme } from '../theme.tsx';

type Day = { day: string; uptime: number };
type Item = {
  name: string;
  state: 'up' | 'down' | 'unknown';
  since: number | null;
  uptime90: number | null;
  days: Day[];
};
type Status = { title: string; overall: 'ok' | 'partial' | 'down' | 'checking'; items: Item[]; updatedAt: string };

// Status colours (with a label next to them, never colour alone).
export const dayColor = (u: number | undefined) =>
  u === undefined ? 'var(--surface-3)' : u >= 0.999 ? 'var(--ok)' : u >= 0.98 ? 'var(--warn)' : 'var(--bad)';

export function UptimeBars({ days, count = 90 }: { days: Day[]; count?: number }) {
  const byDay = new Map(days.map((d) => [d.day, d.uptime]));
  const list = Array.from({ length: count }, (_, i) => {
    const d = new Date(Date.now() - (count - 1 - i) * 86400_000).toISOString().slice(0, 10);
    return { day: d, uptime: byDay.get(d) };
  });
  return (
    <div className="flex h-8 items-stretch gap-[2px]">
      {list.map((d) => (
        <div
          key={d.day}
          className="flex-1 rounded-[3px] transition hover:opacity-70"
          style={{ background: dayColor(d.uptime) }}
          title={`${new Date(d.day).toLocaleDateString('tr-TR')}: ${d.uptime === undefined ? 'veri yok' : `%${(d.uptime * 100).toFixed(2)} çalıştı`}`}
        />
      ))}
    </div>
  );
}

export function StatusPage() {
  const [s, setS] = useState<Status | null>(null);
  const [err, setErr] = useState(false);
  const [closed, setClosed] = useState(false);
  const { state } = useAppState();
  // A public page: it follows the visitor's system theme.
  useSystemTheme();
  useEffect(() => {
    let alive = true;
    const load = () =>
      // Never from the browser cache: a monitor just marked public must show.
      fetch('/api/public/status', { cache: 'no-store' })
        .then((r) => {
          if (r.status === 404) {
            if (alive) setClosed(true);
            return null;
          }
          return r.json();
        })
        .then((j) => j && alive && (setS(j), setErr(false), setClosed(false)))
        .catch(() => alive && setErr(true));
    load();
    const t = setInterval(load, 60_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);
  const head = !s
    ? null
    : s.overall === 'ok'
      ? { text: 'Tüm sistemler çalışıyor', color: 'var(--ok)' }
      : s.overall === 'checking'
        ? { text: 'Kontrol ediliyor…', color: 'var(--muted)' }
        : s.overall === 'partial'
          ? { text: 'Bazı sistemlerde sorun var', color: 'var(--warn)' }
          : { text: 'Sistemler erişilemiyor', color: 'var(--bad)' };
  return (
    <div className="mx-auto w-full max-w-3xl space-y-8 px-5 py-12">
      <div className="flex items-center gap-3">
        <Logo />
        <span className="text-lg font-medium">{s?.title ?? 'Durum'}</span>
      </div>
      {closed && (
        <EmptyState
          icon="shield"
          title="Bu sayfada gösterilen bir sistem yok"
          description={
            state.user?.role === 'admin'
              ? 'Ayarlar → Uptime’da bir izlemenin “Durum sayfasında göster” anahtarını aç; burada hemen görünür.'
              : 'Durum sayfası henüz yayında değil.'
          }
          action={state.user?.role === 'admin' ? { label: 'Uptime ayarları', to: '/settings/uptime' } : undefined}
        />
      )}
      {err && !s && !closed && (
        <ErrorState
          title="Durum bilgisi alınamadı"
          error="Bağlantını kontrol edip tekrar dene."
          onRetry={() => location.reload()}
        />
      )}
      {!s && !err && !closed && <Loading />}
      {head && (
        <div className="glass-strong flex items-center gap-3 rounded-card px-6 py-5 text-lg">
          <span className="relative flex size-3">
            <span
              className="absolute inline-flex size-full animate-ping rounded-full opacity-60"
              style={{ background: head.color }}
            />
            <span className="relative inline-flex size-3 rounded-full" style={{ background: head.color }} />
          </span>
          {head.text}
        </div>
      )}
      {s && (
        <div className="glass space-y-6 rounded-card p-6">
          {s.items.length === 0 && <EmptyState size="compact" icon="clock" title="Henüz izlenen sistem yok" />}
          {s.items.map((i) => (
            <div key={i.name} className="space-y-2">
              <div className="flex items-center justify-between gap-3 text-sm">
                <span className="font-medium">{i.name}</span>
                <span className="flex items-center gap-2 text-xs text-muted">
                  {i.uptime90 !== null && <span className="num">%{(i.uptime90 * 100).toFixed(2)} · 90 gün</span>}
                  <span
                    style={{
                      color: i.state === 'up' ? 'var(--accent-text)' : i.state === 'down' ? 'var(--bad)' : undefined,
                    }}
                  >
                    {i.state === 'up' ? '● Çalışıyor' : i.state === 'down' ? '● Erişilemiyor' : '○ Bekleniyor'}
                  </span>
                </span>
              </div>
              <UptimeBars days={i.days} />
            </div>
          ))}
          <div className="flex flex-wrap justify-between gap-2 text-xs text-muted">
            <span>90 gün önce</span>
            <span className="flex gap-3">
              <span>
                <i className="mr-1 inline-block size-2 rounded-sm" style={{ background: 'var(--ok)' }} />
                kesintisiz
              </span>
              <span>
                <i className="mr-1 inline-block size-2 rounded-sm" style={{ background: 'var(--warn)' }} />
                kısa kesinti
              </span>
              <span>
                <i className="mr-1 inline-block size-2 rounded-sm" style={{ background: 'var(--bad)' }} />
                kesinti
              </span>
            </span>
            <span>bugün</span>
          </div>
        </div>
      )}
      {s && (
        <div className="text-center text-xs text-muted">
          Son güncelleme {new Date(s.updatedAt).toLocaleTimeString('tr-TR')} · dakikada bir yenilenir
        </div>
      )}
    </div>
  );
}
