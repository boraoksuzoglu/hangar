// Left: how the server is doing, and what its memory is used for.

import { useTranslation } from 'react-i18next';
import { fmtMem } from '../../lib/api.ts';
import { formatNumber } from '../../i18n/format.ts';
import { isReadyApp } from '../../components/ui/index.ts';
import { KIND, pct, type Hub } from './model.ts';
import { Panel, Spark, Vital } from './Vitals.tsx';

const gb = (b: number) => formatNumber(b / 1024 ** 3, { minimumFractionDigits: 1, maximumFractionDigits: 1 });

export function ServerPanel({
  shown,
  title,
  uptimeText,
  hours,
  setHours,
}: {
  shown: Hub;
  title: string;
  uptimeText: string;
  hours: number;
  setHours: (hours: number) => void;
}) {
  const { t } = useTranslation(['overview', 'common']);
  const h = shown.host;
  const memP = pct(h.memUsed, h.memTotal);
  const diskP = pct(h.diskUsed, h.diskTotal);
  const groupMem: Record<string, number> = { supabase: 0, app: 0, service: 0, hangar: 0, other: 0 };
  for (const g of shown.groups) {
    const t = g.type === 'vpn' || (g.type === 'service' && isReadyApp(g)) ? 'app' : g.type;
    groupMem[t] = (groupMem[t] ?? 0) + g.memBytes;
  }
  const osMem = Math.max(0, h.memUsed - Object.values(groupMem).reduce((a, b) => a + b, 0));
  const comp = [
    ...(['supabase', 'app', 'service', 'hangar', 'other'] as const).map((k) => ({
      k: k as keyof typeof KIND,
      bytes: groupMem[k],
    })),
    { k: 'os' as const, bytes: osMem },
  ].filter((x) => x.bytes > 0);

  return (
    <div className="order-5 mt-3 space-y-3 lg:absolute lg:top-0 lg:left-0 lg:mt-0 lg:w-[274px] xl:w-[274px] min-[1360px]:w-[316px]">
      <div className="hidden lg:block">
        <h1 className="px-1 pb-1 text-[44px] leading-[1.02] font-light tracking-tight">
          Hangar
          <br />
          <span className="text-muted">{t('title')}</span>
        </h1>
        <div className="px-1 pb-1 text-[12px] text-muted">{uptimeText}</div>
      </div>
      <Panel className="space-y-5">
        <div className="flex items-center justify-between">
          <span className="text-sm font-medium">{title}</span>
          <div className="flex gap-0.5 rounded-control-sm bg-surface-2 p-0.5 text-[11px]">
            {[1, 24, 168].map((x) => (
              <button
                key={x}
                onClick={() => setHours(x)}
                className={`rounded-code px-2.5 py-1 transition ${hours === x ? 'bg-tab font-semibold text-tab-ink' : 'text-muted hover:text-strong'}`}
              >
                {t(x === 1 ? 'range.h1' : x === 24 ? 'range.h24' : 'range.d7')}
              </button>
            ))}
          </div>
        </div>
        <Vital
          label={t('cpu')}
          value={formatNumber(h.cpuPercent, { maximumFractionDigits: 0 })}
          unit="%"
          sub={t('vitals.cpuSub', {
            count: h.cpus,
            load: formatNumber(h.load[0], { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
          })}
          warn={h.cpuPercent > 85}
        >
          <Spark points={shown.history} value={(p) => p.cpu} color="var(--accent-line)" />
        </Vital>
        <Vital
          label={t('common:fields.memory')}
          value={formatNumber(memP, { maximumFractionDigits: 0 })}
          unit="%"
          sub={`${gb(h.memUsed)} / ${gb(h.memTotal)} ${t('common:units.gb')}`}
          warn={memP >= 90}
        >
          <Spark points={shown.history} value={(p) => p.mem} color="var(--cyan)" />
        </Vital>
        <Vital
          label={t('vitals.disk')}
          value={formatNumber(diskP, { maximumFractionDigits: 0 })}
          unit="%"
          sub={t('vitals.free', { size: fmtMem(h.diskFree) })}
          warn={diskP >= 85}
        >
          <div className="h-1.5 overflow-hidden rounded-full bg-surface-3">
            <div className="h-full rounded-full bg-[var(--text)]/60" style={{ width: `${diskP}%` }} />
          </div>
        </Vital>
      </Panel>
      <Panel className="space-y-3">
        <div className="flex items-baseline justify-between">
          <span className="text-sm font-medium">{t('memory.title')}</span>
          <span className="text-[11px] text-muted">
            {t('vitals.free', { size: fmtMem(Math.max(0, h.memTotal - h.memUsed)) })}
          </span>
        </div>
        <div className="flex h-2.5 gap-[2px] overflow-hidden rounded-full">
          {comp.map((c) => (
            <div
              key={c.k}
              title={t('memory.segment', { label: t(`kinds.${c.k}`), size: fmtMem(c.bytes) })}
              style={{ width: `${pct(c.bytes, h.memTotal)}%`, background: KIND[c.k].color }}
            />
          ))}
          <div className="flex-1 bg-surface-2" />
        </div>
        {/* As many columns as fit whole: a label and its value never wrap or cut. */}
        <div className="grid grid-cols-[repeat(auto-fill,minmax(10.5rem,1fr))] gap-x-3 gap-y-1.5 text-[11.5px]">
          {comp.map((c) => (
            <div key={c.k} className="flex min-w-0 items-center gap-1.5">
              <span className="h-2 w-2 shrink-0 rounded-[3px]" style={{ background: KIND[c.k].color }} />
              <span className="truncate text-muted">{t(`kinds.${c.k}`)}</span>
              <span className="ml-auto shrink-0 whitespace-nowrap tabular-nums">{fmtMem(c.bytes)}</span>
            </div>
          ))}
        </div>
      </Panel>
    </div>
  );
}
