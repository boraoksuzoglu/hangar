// Statistics tab of a project or an app: requests, errors, sizes.
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../lib/api.ts';
import { formatBytes, formatDate, formatNumber } from '../../i18n/format.ts';
import { Card, LoadGate, Notice, SettingsSection, usePoll } from '../../components/ui/index.ts';

type Point = { t: number; n: number; e4: number; e5: number; bytes: number };
type Stats = {
  range: string;
  step: number;
  series: Point[];
  total: { n: number; e4: number; e5: number; bytes: number };
  api: Record<string, number>;
  sizes: { ts: number; db: number; storage: number }[];
  latestSize: { db: number; storage: number } | null;
  collecting: boolean;
};

// Validated (dataviz validate_palette, dark): 4xx / 5xx.
const C4 = '#c4952a';
const C5 = '#dc3d43';
const ACCENT = 'var(--accent-line)';

// Counts: whole numbers below a thousand, then short ("1.2K", "12K", "1.2M" · "1,2 B", "12 B", "1,2 Mn").
const fmtN = (n: number) =>
  n < 1e3
    ? formatNumber(Math.round(n))
    : formatNumber(n, { notation: 'compact', maximumFractionDigits: n >= 1e4 && n < 1e6 ? 0 : 1 });
const fmtBytes = (n: number) => formatBytes(n);

type Line = { label: string; color: string; values: number[] };

function LineChart({
  times,
  lines,
  fmt = fmtN,
  height = 160,
  stepLabel,
}: {
  times: number[];
  lines: Line[];
  fmt?: (n: number) => string;
  height?: number;
  stepLabel: (t: number) => string;
}) {
  const ref = useRef<SVGSVGElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const W = 720;
  const H = height;
  const pad = { l: 44, r: 12, t: 10, b: 22 };
  const max = Math.max(1, ...lines.flatMap((l) => l.values));
  const nice = (() => {
    const p = 10 ** Math.floor(Math.log10(max));
    const top = Math.ceil(max / p) * p;
    // Counts are whole numbers: an odd top below 10 (1 when every count is 0)
    // would put the middle line at 0.5 or 1.5, labelled "1" or "2".
    return fmt === fmtN && top < 10 && top % 2 ? top + 1 : top;
  })();
  const x = (i: number) => pad.l + (i / Math.max(1, times.length - 1)) * (W - pad.l - pad.r);
  const y = (v: number) => pad.t + (1 - v / nice) * (H - pad.t - pad.b);
  const path = (vals: number[]) => vals.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('');
  const onMove = (e: React.MouseEvent) => {
    const r = ref.current!.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * W;
    const i = Math.round(((px - pad.l) / (W - pad.l - pad.r)) * (times.length - 1));
    setHover(i >= 0 && i < times.length ? i : null);
  };
  const ticks = [0, 0.5, 1].map((f) => nice * f);
  const labelsAt = [0, Math.floor(times.length / 2), times.length - 1];
  return (
    <div className="relative">
      <svg
        ref={ref}
        viewBox={`0 0 ${W} ${H}`}
        className="w-full"
        onMouseMove={onMove}
        onMouseLeave={() => setHover(null)}
        role="img"
      >
        {ticks.map((v) => (
          <g key={v}>
            <line x1={pad.l} x2={W - pad.r} y1={y(v)} y2={y(v)} stroke="var(--chart-grid)" />
            <text x={pad.l - 6} y={y(v) + 4} textAnchor="end" fontSize="10" fill="var(--muted)">
              {fmt(v)}
            </text>
          </g>
        ))}
        {labelsAt.map((i) => (
          <text
            key={i}
            x={x(i)}
            y={H - 6}
            textAnchor={i === 0 ? 'start' : i === times.length - 1 ? 'end' : 'middle'}
            fontSize="10"
            fill="var(--muted)"
          >
            {stepLabel(times[i])}
          </text>
        ))}
        {lines.map((l) => (
          <path
            key={l.label}
            d={path(l.values)}
            fill="none"
            stroke={l.color}
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        ))}
        {hover !== null && (
          <g>
            <line x1={x(hover)} x2={x(hover)} y1={pad.t} y2={H - pad.b} stroke="var(--chart-cursor)" />
            {lines.map((l) => (
              <circle
                key={l.label}
                cx={x(hover)}
                cy={y(l.values[hover])}
                r={4}
                fill={l.color}
                stroke="var(--chart-dot-ring)"
                strokeWidth={2}
              />
            ))}
          </g>
        )}
        {/* Hit area larger than the marks */}
        <rect x={pad.l} y={0} width={W - pad.l - pad.r} height={H} fill="transparent" />
      </svg>
      {hover !== null && (
        <div
          className="glass-strong pointer-events-none absolute top-0 rounded-row px-3 py-2 text-xs"
          style={{ left: `${(x(hover) / W) * 100}%`, transform: `translateX(${x(hover) > W * 0.7 ? '-105%' : '8px'})` }}
        >
          <div className="mb-1 text-muted">{formatDate(times[hover] * 1000)}</div>
          {lines.map((l) => (
            <div key={l.label} className="flex items-center gap-2">
              <i className="inline-block h-0.5 w-3" style={{ background: l.color }} />
              {l.label}: <b className="num">{fmt(l.values[hover])}</b>
            </div>
          ))}
        </div>
      )}
      {lines.length > 1 && (
        <div className="mt-1 flex gap-4 text-xs text-muted">
          {lines.map((l) => (
            <span key={l.label} className="flex items-center gap-1.5">
              <i className="inline-block h-0.5 w-3" style={{ background: l.color }} />
              {l.label}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function Tile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <Card className="p-4">
      <div className="eyebrow">{label}</div>
      <div className="num mt-1 text-3xl font-light">{value}</div>
      {sub && <div className="text-xs text-muted">{sub}</div>}
    </Card>
  );
}

// Supabase product names: the same in every language.
const API_LABEL: Record<string, string> = {
  rest: 'Data API',
  auth: 'Auth',
  storage: 'Storage',
  realtime: 'Realtime',
  functions: 'Edge Functions',
  graphql: 'GraphQL',
};

export function StatsTab({ path, sizes = true }: { path: string; sizes?: boolean }) {
  const { t } = useTranslation('components');
  const [range, setRange] = useState<'24h' | '7d' | '30d'>('24h');
  const { data, error, reload } = usePoll(() => api<Stats>(`${path}/stats?range=${range}`), 60_000, [path, range]);
  if (!data) return <LoadGate error={error} onRetry={reload} />;
  const times = data.series.map((p) => p.t);
  const stepLabel = (ts: number) => formatDate(ts * 1000, range === '24h' ? 'hourMinute' : 'dayMonth');
  const errRate = data.total.n ? (data.total.e5 + data.total.e4) / data.total.n : 0;
  const rateDigits = errRate < 0.01 ? 2 : 1;
  const apiTotal = Object.values(data.api).reduce((a, b) => a + b, 0);
  return (
    <SettingsSection
      wide
      plain
      title={t('stats.title')}
      desc={t('stats.desc')}
      aside={
        <div className="flex gap-1" role="group" aria-label={t('stats.range')}>
          {(['24h', '7d', '30d'] as const).map((r) => (
            <button
              key={r}
              type="button"
              aria-pressed={range === r}
              onClick={() => setRange(r)}
              className={`rounded-control-sm px-3 py-1 text-xs ${range === r ? 'bg-tab text-tab-ink' : 'text-muted hover:text-strong'}`}
            >
              {t(`stats.ranges.${r}`)}
            </button>
          ))}
        </div>
      }
    >
      <div className="space-y-6">
        {!data.collecting && <Notice>{t('stats.notCollecting')}</Notice>}
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Tile
            label={t('stats.requests')}
            value={fmtN(data.total.n)}
            sub={t('stats.sent', { size: formatBytes(data.total.bytes) })}
          />
          <Tile
            label={t('stats.errorRate')}
            value={formatNumber(errRate, {
              style: 'percent',
              minimumFractionDigits: rateDigits,
              maximumFractionDigits: rateDigits,
            })}
            sub={t('stats.errorSplit', { client: fmtN(data.total.e4), server: fmtN(data.total.e5) })}
          />
          {sizes && (
            <Tile label={t('stats.database')} value={formatBytes(data.latestSize?.db)} sub={t('stats.hourly')} />
          )}
          {sizes && (
            <Tile label={t('stats.storage')} value={formatBytes(data.latestSize?.storage)} sub={t('stats.hourly')} />
          )}
        </div>
        <Card className="p-5">
          <div className="mb-3 font-medium">{t('stats.requestsChart')}</div>
          <LineChart
            times={times}
            lines={[{ label: t('stats.requests'), color: ACCENT, values: data.series.map((p) => p.n) }]}
            stepLabel={stepLabel}
          />
        </Card>
        <Card className="p-5">
          <div className="mb-3 font-medium">{t('stats.errors')}</div>
          <LineChart
            times={times}
            height={130}
            lines={[
              { label: t('stats.clientErrors'), color: C4, values: data.series.map((p) => p.e4) },
              { label: t('stats.serverErrors'), color: C5, values: data.series.map((p) => p.e5) },
            ]}
            stepLabel={stepLabel}
          />
        </Card>
        {apiTotal > 0 && (
          <Card className="space-y-2 p-5">
            <div className="mb-1 font-medium">{t('stats.byApi')}</div>
            {Object.entries(data.api)
              .sort((a, b) => b[1] - a[1])
              .map(([k, v]) => (
                <div key={k} className="grid grid-cols-[140px_1fr_60px] items-center gap-3 text-sm">
                  <span className="text-muted">{API_LABEL[k] ?? k}</span>
                  <div className="h-2 rounded-full bg-surface-2">
                    <div
                      className="h-2 rounded-full"
                      style={{ width: `${(v / apiTotal) * 100}%`, background: ACCENT }}
                    />
                  </div>
                  <span className="num text-right">{fmtN(v)}</span>
                </div>
              ))}
          </Card>
        )}
        {sizes && data.sizes.length > 1 && (
          <Card className="p-5">
            <div className="mb-3 font-medium">{t('stats.databaseSize')}</div>
            <LineChart
              times={data.sizes.map((s) => s.ts)}
              height={120}
              fmt={fmtBytes}
              lines={[{ label: t('stats.database'), color: ACCENT, values: data.sizes.map((s) => s.db) }]}
              stepLabel={stepLabel}
            />
          </Card>
        )}
      </div>
    </SettingsSection>
  );
}
