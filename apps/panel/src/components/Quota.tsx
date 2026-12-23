// Sharing a server: a member's quota (server: quotas.ts). Members see their
// usage ("Your quota"); admins set quotas and defaults on the Users page.

import i18n from 'i18next';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errorText } from '../lib/api.ts';
import { formatList, formatMb, formatNumber } from '../i18n/format.ts';
import { useAppState } from '../lib/app-state.ts';
import {
  Button,
  chipClass,
  Card,
  ErrorBox,
  Field,
  LoadGate,
  Notice,
  OptionCards,
  Toggle,
  usePoll,
} from './ui/index.ts';

export type Quota = {
  projects: number | null;
  apps: number | null;
  services: number | null;
  memoryMb: number | null;
  cpuMax: number | null;
  cpuTotal: number | null;
  diskGb: number | null;
  servers: number[] | null;
  domains: string[] | null;
  defaultDomain: boolean;
  preset: 'small' | 'medium' | 'large' | 'custom';
};
export type Usage = {
  projects: number;
  apps: number;
  services: number;
  memoryMb: number;
  cpuTotal: number;
  diskBytes: number | null;
  diskAt: string | null;
};
export type QuotaView = {
  unlimited: boolean;
  quota: Quota | null;
  usage: Usage | null;
  cpuDefault?: number | null;
  defaultDomain?: string | null;
  servers?: { id: number; name: string }[] | null;
};
export type Preset = Pick<Quota, 'projects' | 'apps' | 'services' | 'memoryMb' | 'cpuMax' | 'cpuTotal' | 'diskGb'> & {
  label: string;
};

/** Disk sizes count in decimal GB (10^9 bytes), as the server measures them. */
const fmtGb = (gb: number) => `${formatNumber(gb, { maximumFractionDigits: 1 })} ${i18n.t('common:units.gb')}`;
const fmtCpu = (c: number) => formatNumber(c, { maximumFractionDigits: 2 });
/** "1.5 cores": the plural follows the number. */
const cores = (c: number) => i18n.t('components:quota.cores', { count: c, value: fmtCpu(c) });

/** The signed-in member's quota (null for admins: unlimited). */
export function useMyQuota() {
  const { state } = useAppState();
  const member = state.user?.role === 'member';
  const { data } = usePoll(() => (member ? api<QuotaView>('/me/quota') : Promise.resolve(null)), 0, [member]);
  return data && !data.unlimited ? data : null;
}

/** The CPU field's hint for a member with a quota: `base` (a translated sentence), then the limit. */
export function cpuHint(q: QuotaView | null, base: string) {
  const max = q?.quota?.cpuMax ?? q?.quota?.cpuTotal ?? null;
  const limit = max
    ? i18n.t('components:quota.cpuHint.quota', { count: max, value: fmtCpu(max) })
    : i18n.t('components:quota.cpuHint.none');
  return `${base} ${limit}`;
}

function Meter({
  label,
  used,
  max,
  fmt = String,
  note,
}: {
  label: string;
  used: number;
  max: number | null;
  fmt?: (n: number) => string;
  note?: ReactNode;
}) {
  const { t } = useTranslation('components');
  const pct = max ? Math.min(100, (used / max) * 100) : 0;
  const full = max !== null && used >= max;
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-3 text-sm">
        <span className="text-muted">{label}</span>
        <span className="tabular-nums">
          {fmt(used)}
          <span className="text-muted"> / {max === null ? t('quota.meter.unlimited') : fmt(max)}</span>
        </span>
      </div>
      {max !== null && (
        <div className="h-1.5 overflow-hidden rounded-full bg-surface-3">
          <div
            className="h-full rounded-full transition-all"
            style={{
              width: `${pct}%`,
              background: full ? 'var(--bad)' : pct > 80 ? 'var(--warn)' : 'var(--accent-line)',
            }}
          />
        </div>
      )}
      {note && <div className="text-xs text-muted">{note}</div>}
    </div>
  );
}

/** "Your quota": a member's usage against their limits. `bare`: without its own title. */
export function QuotaCard({ bare = false }: { bare?: boolean } = {}) {
  const { t } = useTranslation(['components', 'common']);
  const { state } = useAppState();
  const { data, error, reload } = usePoll(() => api<QuotaView>('/me/quota'), 30_000);
  if (state.user?.role !== 'member') return null;
  if (!data) return <LoadGate error={error} onRetry={reload} variant="section" card />;
  if (error) return <ErrorBox error={error} />;
  if (data.unlimited || !data.quota || !data.usage)
    return (
      <Card className="p-5">
        {!bare && <div className="font-medium">{t('quota.title')}</div>}
        <p className={`text-sm text-muted ${bare ? '' : 'mt-1'}`}>{t('quota.noLimits')}</p>
      </Card>
    );
  const q = data.quota;
  const u = data.usage;
  return (
    <Card className="p-5">
      {!bare && (
        <div className="mb-4 flex flex-wrap items-baseline justify-between gap-x-3">
          <div className="font-medium">{t('quota.title')}</div>
          <span className="text-xs text-muted">{t('quota.setByAdmin')}</span>
        </div>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <Meter label={t('quota.meter.projects')} used={u.projects} max={q.projects} fmt={formatNumber} />
        <Meter label={t('quota.meter.apps')} used={u.apps} max={q.apps} fmt={formatNumber} />
        <Meter label={t('quota.meter.services')} used={u.services} max={q.services} fmt={formatNumber} />
        <Meter label={t('quota.meter.memory')} used={u.memoryMb} max={q.memoryMb} fmt={formatMb} />
        <Meter
          label={t('quota.meter.cpu')}
          used={u.cpuTotal}
          max={q.cpuTotal}
          fmt={cores}
          note={q.cpuMax !== null ? t('quota.cpuMaxNote', { count: q.cpuMax, value: fmtCpu(q.cpuMax) }) : undefined}
        />
        {q.diskGb !== null && (
          <Meter
            label={t('quota.meter.disk')}
            used={(u.diskBytes ?? 0) / 1e9}
            max={q.diskGb}
            fmt={fmtGb}
            note={u.diskBytes === null ? t('quota.diskNotMeasured') : t('quota.diskOver')}
          />
        )}
      </div>
      <div className="mt-4 space-y-1 border-t border-line pt-3 text-xs text-muted">
        <div>
          {t('quota.servers', {
            list: data.servers
              ? formatList(data.servers.map((s) => s.name)) || t('common:values.none')
              : t('quota.all'),
          })}
        </div>
        <div>
          {t('quota.domains', {
            list: q.domains
              ? formatList([...q.domains, ...(data.defaultDomain ? [data.defaultDomain] : [])]) ||
                t('common:values.none')
              : t('quota.all'),
          })}
        </div>
      </div>
    </Card>
  );
}

/** One line for the Users table: "2/3 apps · 1.2/4 GB". */
export function UsageLine({ v }: { v: QuotaView & { role?: string } }) {
  const { t } = useTranslation(['components', 'common']);
  if (v.unlimited || !v.quota || !v.usage)
    return (
      <span className="text-muted">
        {v.role === 'admin' ? t('quota.usage.unlimitedAdmin') : t('common:values.unlimited')}
      </span>
    );
  const q = v.quota;
  const u = v.usage;
  // "2/3 apps": the noun agrees with the limit (or the count, when unlimited).
  const part = (n: number, m: number | null, key: 'projects' | 'apps' | 'services') => (
    <span className={`whitespace-nowrap ${m !== null && n >= m ? 'text-[var(--warn)]' : ''}`}>
      {t(`quota.usage.${key}`, {
        count: m ?? n,
        value: m !== null ? `${formatNumber(n)}/${formatNumber(m)}` : formatNumber(n),
      })}
    </span>
  );
  return (
    <span className="flex min-w-56 flex-wrap gap-x-3 gap-y-0.5 text-xs tabular-nums text-muted">
      {part(u.projects, q.projects, 'projects')}
      {part(u.apps, q.apps, 'apps')}
      {part(u.services, q.services, 'services')}
      <span className={q.memoryMb !== null && u.memoryMb >= q.memoryMb ? 'text-[var(--warn)]' : ''}>
        {formatMb(u.memoryMb)}
        {q.memoryMb !== null && ` / ${formatMb(q.memoryMb)}`}
      </span>
      {q.diskGb !== null && (
        <span className={(u.diskBytes ?? 0) > q.diskGb * 1e9 ? 'text-[var(--bad)]' : ''}>
          {t('quota.usage.disk', { used: u.diskBytes === null ? '?' : fmtGb(u.diskBytes / 1e9), max: fmtGb(q.diskGb) })}
        </span>
      )}
    </span>
  );
}

// ---------------- editor (admin) ----------------

type Form = {
  preset: Quota['preset'] | 'none';
  projects: string;
  apps: string;
  services: string;
  memoryGb: string;
  cpuMax: string;
  cpuTotal: string;
  diskGb: string;
  allServers: boolean;
  servers: number[];
  anyDomain: boolean;
  domains: string;
  defaultDomain: boolean;
};

// Numbers in the form use the language's decimal mark ("1.5" · "1,5"); both marks are read back.
const s = (n: number | null | undefined) =>
  n == null ? '' : formatNumber(n, { useGrouping: false, maximumFractionDigits: 20 });
const num = (v: string) => (v.trim() === '' ? null : Number(v.trim().replace(',', '.')));

function toForm(q: Quota | null): Form {
  return {
    preset: q ? q.preset : 'none',
    projects: s(q?.projects),
    apps: s(q?.apps),
    services: s(q?.services),
    memoryGb: q?.memoryMb == null ? '' : s(Math.round((q.memoryMb / 1024) * 100) / 100),
    cpuMax: s(q?.cpuMax),
    cpuTotal: s(q?.cpuTotal),
    diskGb: s(q?.diskGb),
    allServers: !q?.servers,
    servers: q?.servers ?? [0],
    anyDomain: !q?.domains,
    domains: (q?.domains ?? []).join('\n'),
    defaultDomain: q?.defaultDomain ?? true,
  };
}

function fromPreset(f: Form, p: Preset): Form {
  return {
    ...f,
    projects: s(p.projects),
    apps: s(p.apps),
    services: s(p.services),
    memoryGb: p.memoryMb == null ? '' : s(p.memoryMb / 1024),
    cpuMax: s(p.cpuMax),
    cpuTotal: s(p.cpuTotal),
    diskGb: s(p.diskGb),
  };
}

/** The body for PUT /users/:id/quota (null = no quota: unlimited). */
function toBody(f: Form) {
  if (f.preset === 'none') return null;
  const gb = num(f.memoryGb);
  return {
    projects: num(f.projects),
    apps: num(f.apps),
    services: num(f.services),
    memoryMb: gb === null ? null : Math.round(gb * 1024),
    cpuMax: num(f.cpuMax),
    cpuTotal: num(f.cpuTotal),
    diskGb: num(f.diskGb),
    servers: f.allServers ? null : f.servers,
    domains: f.anyDomain
      ? null
      : f.domains
          .split(/[\s,]+/)
          .map((x) => x.trim())
          .filter(Boolean),
    defaultDomain: f.defaultDomain,
  };
}

export type QuotaMeta = {
  presets: Record<'small' | 'medium' | 'large', Preset>;
  servers: { id: number; name: string }[];
  domainSuffix: string | null;
};

/** Presets as cards, then every limit (empty = unlimited). */
export function QuotaEditor({
  initial,
  meta,
  onSave,
  onCancel,
  saveLabel,
}: {
  initial: Quota | null;
  meta: QuotaMeta;
  onSave: (body: unknown) => Promise<void>;
  onCancel: () => void;
  saveLabel?: string;
}) {
  const { t } = useTranslation(['components', 'common']);
  const [f, setF] = useState<Form>(() => toForm(initial));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => setF(toForm(initial)), [initial]);
  const set = <K extends keyof Form>(k: K, v: Form[K]) =>
    setF((x) => ({
      ...x,
      [k]: v,
      ...(['projects', 'apps', 'services', 'memoryGb', 'cpuMax', 'cpuTotal', 'diskGb'].includes(k) &&
      x.preset !== 'none'
        ? { preset: 'custom' as const }
        : {}),
    }));
  const p = meta.presets;
  const presetHint = (x: Preset) =>
    formatList(
      [
        formatMb(x.memoryMb ?? 0),
        cores(x.cpuMax ?? 0),
        t('common:counts.app', { count: x.apps ?? 0 }),
        t('common:counts.service', { count: x.services ?? 0 }),
        t('common:counts.project', { count: x.projects ?? 0 }),
        t('quota.editor.presetDisk', { size: fmtGb(x.diskGb ?? 0) }),
      ],
      'unit',
    );
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      await onSave(toBody(f));
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const limitField = (
    k: 'projects' | 'apps' | 'services' | 'memoryGb' | 'cpuMax' | 'cpuTotal' | 'diskGb',
    label: string,
    hint?: string,
  ) => (
    <Field label={label} hint={hint}>
      <input
        inputMode="decimal"
        value={f[k]}
        onChange={(e) => set(k, e.target.value.replace(/[^\d.,]/g, ''))}
        placeholder={t('quota.editor.unlimited')}
      />
    </Field>
  );
  return (
    <div className="space-y-4">
      <OptionCards
        label={t('quota.editor.label')}
        columns={1}
        compact
        value={f.preset}
        onChange={(id) =>
          id === 'none'
            ? setF({ ...f, preset: 'none' })
            : id === 'custom'
              ? setF({ ...f, preset: 'custom' })
              : setF({ ...fromPreset(f, p[id]), preset: id })
        }
        options={[
          // The presets' names come from the server in one language: named here by id.
          { id: 'small', label: t('quota.editor.presets.small'), hint: presetHint(p.small) },
          { id: 'medium', label: t('quota.editor.presets.medium'), hint: presetHint(p.medium) },
          { id: 'large', label: t('quota.editor.presets.large'), hint: presetHint(p.large) },
          { id: 'custom', label: t('quota.editor.presets.custom'), hint: t('quota.editor.customHint') },
          { id: 'none', label: t('quota.editor.presets.none'), hint: t('quota.editor.noneHint') },
        ]}
      />
      {f.preset !== 'none' && (
        <>
          <div className="grid gap-3 sm:grid-cols-3">
            {limitField('projects', t('quota.editor.fields.projects'))}
            {limitField('apps', t('quota.editor.fields.apps'))}
            {limitField('services', t('quota.editor.fields.services'))}
            {limitField('memoryGb', t('quota.editor.fields.memory'), t('quota.editor.fields.memoryHint'))}
            {limitField('cpuMax', t('quota.editor.fields.cpuMax'), t('quota.editor.fields.cpuMaxHint'))}
            {limitField('cpuTotal', t('quota.editor.fields.cpuTotal'), t('quota.editor.fields.cpuTotalHint'))}
            {limitField('diskGb', t('quota.editor.fields.disk'), t('quota.editor.fields.diskHint'))}
          </div>
          {meta.servers.length > 1 && (
            <Field label={t('quota.editor.servers')} group>
              <Toggle
                checked={f.allServers}
                onChange={(v) => set('allServers', v)}
                label={t('quota.editor.allServers')}
              />
              {!f.allServers && (
                <div className="flex flex-wrap gap-1.5 pt-1 text-sm">
                  {meta.servers.map((sv) => {
                    const on = f.servers.includes(sv.id);
                    return (
                      <button
                        key={sv.id}
                        type="button"
                        aria-pressed={on}
                        onClick={() =>
                          set('servers', on ? f.servers.filter((x) => x !== sv.id) : [...f.servers, sv.id])
                        }
                        className={chipClass(on)}
                      >
                        {sv.name}
                      </button>
                    );
                  })}
                </div>
              )}
            </Field>
          )}
          <Field label={t('quota.editor.domains')} group>
            <Toggle
              checked={f.anyDomain}
              onChange={(v) => set('anyDomain', v)}
              label={t('quota.editor.anyDomain')}
              hint={t('quota.editor.anyDomainHint')}
            />
            {!f.anyDomain && (
              <div className="space-y-3 pt-1">
                <textarea
                  rows={2}
                  value={f.domains}
                  onChange={(e) => set('domains', e.target.value)}
                  placeholder="*.friends.example.com"
                  aria-label={t('quota.editor.allowedDomains')}
                />
                {meta.domainSuffix && (
                  <Toggle
                    checked={f.defaultDomain}
                    onChange={(v) => set('defaultDomain', v)}
                    label={t('quota.editor.defaultDomain', { suffix: meta.domainSuffix })}
                  />
                )}
              </div>
            )}
          </Field>
        </>
      )}
      <ErrorBox error={err} />
      <div className="flex justify-end gap-2">
        <Button type="button" onClick={onCancel}>
          {t('common:actions.cancel')}
        </Button>
        <Button variant="primary" type="button" loading={busy} onClick={save}>
          {saveLabel ?? t('common:actions.save')}
        </Button>
      </div>
    </div>
  );
}

/** What a quota does, for the Users page. */
export function QuotaNote() {
  const { t } = useTranslation('components');
  return <Notice>{t('quota.note')}</Notice>;
}
