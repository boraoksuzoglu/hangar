// Memory and CPU limits of a project.

import { useEffect, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { api, errorText, fmtMem, type Project } from '../../lib/api.ts';
import { useAppState } from '../../lib/app-state.ts';
import { formatMb, formatNumber } from '../../i18n/format.ts';
import {
  Button,
  ErrorBox,
  LoadGate,
  Notice,
  OptionCards,
  SettingsSection,
  usePoll,
} from '../../components/ui/index.ts';

type Limits = { memory: Record<string, { value: string; default: string }>; cpus: string };

// The project's containers with a memory limit; `key` names the label
// (limits.services.<key>).
type ServiceKey =
  | 'db'
  | 'realtime'
  | 'storage'
  | 'rest'
  | 'auth'
  | 'meta'
  | 'apiGw'
  | 'studio'
  | 'functions'
  | 'imgproxy'
  | 'supavisor';
const SERVICES: { id: string; key: ServiceKey }[] = [
  { id: 'db', key: 'db' },
  { id: 'realtime', key: 'realtime' },
  { id: 'storage', key: 'storage' },
  { id: 'rest', key: 'rest' },
  { id: 'auth', key: 'auth' },
  { id: 'meta', key: 'meta' },
  { id: 'api-gw', key: 'apiGw' },
  { id: 'studio', key: 'studio' },
  { id: 'functions', key: 'functions' },
  { id: 'imgproxy', key: 'imgproxy' },
  { id: 'supavisor', key: 'supavisor' },
];
const IDS = SERVICES.map((x) => x.id);

// Presets: per-service memory. "" = the template default. `mb`: the total, roughly.
type PresetId = 'small' | 'default' | 'large';
const PRESETS: { id: PresetId; mb: number; memory: Record<string, string> }[] = [
  {
    id: 'small',
    mb: 1536,
    memory: {
      db: '512m',
      realtime: '256m',
      storage: '256m',
      rest: '256m',
      auth: '128m',
      meta: '128m',
      'api-gw': '128m',
      studio: '512m',
      functions: '512m',
    },
  },
  { id: 'default', mb: 3584, memory: {} },
  {
    id: 'large',
    mb: 7168,
    memory: {
      db: '4g',
      realtime: '1g',
      storage: '768m',
      rest: '768m',
      auth: '384m',
      meta: '384m',
      'api-gw': '384m',
      studio: '768m',
      functions: '1g',
    },
  },
];

const toMb = (s: string) => (s.endsWith('g') ? parseFloat(s) * 1024 : parseFloat(s));

export function LimitsSection({
  p,
  id,
}: {
  p: Project & { services?: Record<string, { memBytes: number }> };
  id?: string;
}) {
  const { t } = useTranslation(['projects', 'common']);
  const { state } = useAppState();
  const admin = state.user?.role === 'admin';
  const { data, error, reload } = usePoll(() => api<Limits>(`/projects/${p.slug}/limits`), 0, [p.slug]);
  const [mem, setMem] = useState<Record<string, string>>({});
  const [cpus, setCpus] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState(false);
  const [adv, setAdv] = useState(false);
  useEffect(() => {
    if (!data) return;
    setMem(Object.fromEntries(Object.entries(data.memory).map(([k, v]) => [k, v.value])));
    setCpus(data.cpus);
  }, [data]);
  if (!data) return <LoadGate error={error} onRetry={reload} variant="section" card />;
  const eff = (k: string) => mem[k] || data.memory[k].default;
  const total = IDS.filter(
    (k) =>
      !['functions', 'imgproxy', 'supavisor'].includes(k) ||
      (p.services && Object.keys(p.services).some((s) => s.includes(k))),
  ).reduce((a, k) => a + toMb(eff(k)), 0);
  const preset = PRESETS.find((x) => IDS.every((k) => (x.memory[k] ?? '') === (mem[k] ?? '')))?.id;
  const save = async () => {
    setBusy(true);
    setErr(null);
    setOk(false);
    try {
      await api(`/projects/${p.slug}/limits`, { method: 'PUT', body: { memory: mem, cpus } });
      setOk(true);
      reload();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsSection id={id} title={t('limits.title')} desc={t('limits.desc')}>
      <OptionCards
        label={t('limits.preset')}
        columns={3}
        compact
        disabled={!admin}
        value={preset ?? null}
        onChange={(id) => {
          const x = PRESETS.find((y) => y.id === id)!;
          setMem(Object.fromEntries(IDS.map((k) => [k, x.memory[k] ?? ''])));
        }}
        options={PRESETS.map((x) => ({
          id: x.id,
          label: t(`limits.presets.${x.id}.label`),
          hint: t(`limits.presets.${x.id}.hint`, { size: formatMb(x.mb) }),
        }))}
      />
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <span className="text-muted">{t('limits.cpu')}</span>
        <select value={cpus} disabled={!admin} onChange={(e) => setCpus(e.target.value)} className="!w-auto">
          <option value="">{t('common:values.unlimited')}</option>
          {['0.5', '1', '1.5', '2', '3', '4'].map((c) => (
            <option key={c} value={c}>
              {t('limits.cores', { count: Number(c), n: formatNumber(Number(c)) })}
            </option>
          ))}
        </select>
        <span className="text-muted">
          <Trans
            t={t}
            i18nKey="limits.total"
            values={{ size: formatMb(total) }}
            components={{ b: <b className="num text-[var(--text)]" /> }}
          />
        </span>
        <button type="button" className="text-xs text-muted underline" onClick={() => setAdv(!adv)}>
          {adv ? t('limits.hideDetails') : t('limits.showDetails')}
        </button>
      </div>
      {adv && (
        <table className="w-full text-sm">
          <thead className="text-xs text-muted">
            <tr>
              <th className="py-1 text-left font-normal">{t('limits.table.component')}</th>
              <th className="py-1 text-left font-normal">{t('limits.table.current')}</th>
              <th className="py-1 text-left font-normal">{t('limits.table.limit')}</th>
            </tr>
          </thead>
          <tbody>
            {SERVICES.map(({ id: k, key }) => {
              const used = p.services
                ? Object.entries(p.services).find(([s]) => s === k || (k === 'supavisor' && s === 'supavisor'))?.[1]
                    .memBytes
                : undefined;
              return (
                <tr key={k} className="border-t border-line">
                  <td className="py-1.5">{t(`limits.services.${key}`)}</td>
                  <td className="py-1.5 text-muted">{used ? fmtMem(used) : '—'}</td>
                  <td className="py-1.5">
                    <input
                      className="!w-28 !py-1 !text-xs"
                      disabled={!admin}
                      value={mem[k] ?? ''}
                      placeholder={data.memory[k].default}
                      onChange={(e) => setMem({ ...mem, [k]: e.target.value.trim().toLowerCase() })}
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <ErrorBox error={err} />
      {ok && <Notice tone="ok">{t('limits.applied')}</Notice>}
      {admin ? (
        <div className="flex justify-end">
          <Button variant="primary" loading={busy} onClick={save} disabled={p.status !== 'running'}>
            {t('common:actions.apply')}
          </Button>
        </div>
      ) : (
        <p className="text-xs text-muted">{t('limits.adminOnly')}</p>
      )}
    </SettingsSection>
  );
}
