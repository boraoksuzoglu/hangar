// Public status page (/status): no sign-in, only the monitors marked public.
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState, ErrorState, Loading, Logo } from '../../components/ui/index.ts';
import { useAppState } from '../../lib/app-state.ts';
import { useSystemTheme } from '../../lib/theme.tsx';
import { formatDate, formatPercent } from '../../i18n/format.ts';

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
  const { t } = useTranslation('status');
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
          title={
            d.uptime === undefined
              ? t('bar.noData', { date: formatDate(d.day, 'date') })
              : t('bar.uptime', { date: formatDate(d.day, 'date'), percent: formatPercent(d.uptime, 2) })
          }
        />
      ))}
    </div>
  );
}

export function StatusPage() {
  const { t } = useTranslation('status');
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
      ? { text: t('overall.ok'), color: 'var(--ok)' }
      : s.overall === 'checking'
        ? { text: t('overall.checking'), color: 'var(--muted)' }
        : s.overall === 'partial'
          ? { text: t('overall.partial'), color: 'var(--warn)' }
          : { text: t('overall.down'), color: 'var(--bad)' };
  return (
    <div className="mx-auto w-full max-w-3xl space-y-8 px-5 py-12">
      <div className="flex items-center gap-3">
        <Logo />
        <span className="text-lg font-medium">{s?.title ?? t('title')}</span>
      </div>
      {closed && (
        <EmptyState
          icon="shield"
          title={t('closed.title')}
          description={state.user?.role === 'admin' ? t('closed.descAdmin') : t('closed.desc')}
          action={state.user?.role === 'admin' ? { label: t('closed.action'), to: '/settings/uptime' } : undefined}
        />
      )}
      {err && !s && !closed && (
        <ErrorState title={t('error.title')} error={t('error.body')} onRetry={() => location.reload()} />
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
          {s.items.length === 0 && <EmptyState size="compact" icon="clock" title={t('empty')} />}
          {s.items.map((i) => (
            <div key={i.name} className="space-y-2">
              <div className="flex items-center justify-between gap-3 text-sm">
                <span className="font-medium">{i.name}</span>
                <span className="flex items-center gap-2 text-xs text-muted">
                  {i.uptime90 !== null && (
                    <span className="num">{t('uptime90', { percent: formatPercent(i.uptime90, 2) })}</span>
                  )}
                  <span
                    style={{
                      color: i.state === 'up' ? 'var(--accent-text)' : i.state === 'down' ? 'var(--bad)' : undefined,
                    }}
                  >
                    {i.state === 'unknown' ? '○' : '●'} {t(`state.${i.state}`)}
                  </span>
                </span>
              </div>
              <UptimeBars days={i.days} />
            </div>
          ))}
          <div className="flex flex-wrap justify-between gap-2 text-xs text-muted">
            <span>{t('legend.start')}</span>
            <span className="flex gap-3">
              <span>
                <i className="mr-1 inline-block size-2 rounded-sm" style={{ background: 'var(--ok)' }} />
                {t('legend.ok')}
              </span>
              <span>
                <i className="mr-1 inline-block size-2 rounded-sm" style={{ background: 'var(--warn)' }} />
                {t('legend.partial')}
              </span>
              <span>
                <i className="mr-1 inline-block size-2 rounded-sm" style={{ background: 'var(--bad)' }} />
                {t('legend.down')}
              </span>
            </span>
            <span>{t('legend.end')}</span>
          </div>
        </div>
      )}
      {s && (
        <div className="text-center text-xs text-muted">{t('updated', { time: formatDate(s.updatedAt, 'time') })}</div>
      )}
    </div>
  );
}
