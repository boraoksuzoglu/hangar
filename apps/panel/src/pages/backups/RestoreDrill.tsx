// Settings → Backups → “Restore drill”: start a restore drill (the
// private key is pasted for this run only, or the key kept for the weekly
// verification is used), follow it live, read the last report and the
// estimated recovery time. The work is done by the server (server backups/drill.ts).

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errorText, fmtBytes } from '../../lib/api.ts';
import { formatDate, formatDuration } from '../../i18n/format.ts';
import { Button, Dot, ErrorBox, Modal, Notice, SettingsSection, Toggle, usePoll } from '../../components/ui/index.ts';

type Level = 'ok' | 'warn' | 'error';
type Check = { name: string; level: Level; detail: string };
type Durations = { downloadMs: number; decryptMs: number; restoreMs: number };
type Item = {
  key: string;
  kind: 'registry' | 'project' | 'service' | 'app';
  slug: string;
  name: string;
  server: string;
  ranOn: string | null;
  source: string | null;
  backupAt: string | null;
  level: Level | 'skipped';
  checks: Check[];
  durations: Durations;
  bytes: number;
};
type EstimateServer = { name: string; main: boolean; ms: number; setupMs: number; dataMs: number; appsMs: number };
type Report = {
  id: string;
  trigger: 'manual' | 'monthly' | 'mcp';
  by: string | null;
  keySource: 'pasted' | 'stored';
  startedAt: string;
  finishedAt: string | null;
  level: Level | 'cancelled' | 'interrupted';
  durationMs: number;
  items: Item[];
  space: { server: string; free: number; needed: number; reserve: number; missingImages: string[] }[];
  estimate: { totalMs: number; servers: EstimateServer[] } | null;
  summary: string;
};
type Brief = {
  id: string;
  startedAt: string;
  level: Report['level'];
  trigger: Report['trigger'];
  durationMs: number;
  estimateMs: number | null;
  summary: string;
};
type View = {
  monthly: boolean;
  hasKey: boolean;
  nextMonthly: string | null;
  keepReports: number;
  runbookUrl: string;
  running: {
    id: string;
    startedAt: string;
    done: number;
    total: number;
    current: string | null;
    cancelling: boolean;
    items: Item[];
  } | null;
  last: Report | null;
  history: Brief[];
};

// Labels: `level.<level>`, `kinds.<kind>`, `trigger.<trigger>`.
const LEVEL: Record<Report['level'] | 'skipped', { color: string; mark: string }> = {
  ok: { color: 'var(--ok)', mark: '✓' },
  warn: { color: 'var(--warn)', mark: '!' },
  error: { color: 'var(--bad)', mark: '✗' },
  cancelled: { color: 'var(--muted)', mark: '–' },
  interrupted: { color: 'var(--warn)', mark: '–' },
  skipped: { color: 'var(--muted)', mark: '–' },
};
const CHECK_COLOR: Record<Level, string> = { ok: '', warn: 'text-[var(--warn)]', error: 'text-[var(--bad)]' };
const KEY_FILE = 'hangar-backup.agekey';

const when = (d: string | null) => formatDate(d, 'dayTime');
const dur = (ms: number) => formatDuration(ms);

/** `configured`: backup storage is set up (else there is nothing to drill yet). */
export function RestoreDrillSection({ configured = true }: { configured?: boolean }) {
  const { t } = useTranslation(['settings-backups', 'common']);
  const [poll, setPoll] = useState(0);
  const { data, reload } = usePoll(() => api<View>('/restore-drill'), poll);
  const [modal, setModal] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  if (!data) return null;
  if (data.running && poll === 0) setPoll(3000);
  if (!data.running && poll !== 0) setPoll(0);
  const act = async (what: string, fn: () => Promise<unknown>) => {
    setBusy(what);
    setErr(null);
    try {
      await fn();
      reload();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const r = data.running;
  return (
    <SettingsSection
      id="tatbikat"
      title={t('drill.title')}
      desc={t('drill.desc')}
      aside={
        <a
          href={data.runbookUrl}
          target="_blank"
          rel="noreferrer"
          className="text-xs text-[var(--accent)] hover:underline"
        >
          {t('drill.runbook')} ↗
        </a>
      }
    >
      {r ? (
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-3 text-sm">
            <span className="flex min-w-0 items-center gap-2">
              <Dot color="var(--warn)" pulse />
              <span className="truncate">
                {r.cancelling
                  ? t('drill.cancelling')
                  : r.current
                    ? t('drill.restoring', { name: r.current })
                    : t('drill.preparing')}
              </span>
            </span>
            <span className="shrink-0 text-xs text-muted">
              {r.done}/{r.total}
            </span>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-[var(--line)]">
            <div
              className="h-full rounded-full bg-[var(--accent)] transition-all"
              style={{ width: `${r.total ? Math.round((r.done / r.total) * 100) : 0}%` }}
            />
          </div>
          {r.items.length > 0 && <ItemList items={r.items} />}
        </div>
      ) : data.last ? (
        <ReportView r={data.last} />
      ) : (
        <p className="text-sm text-muted">{t('drill.empty')}</p>
      )}
      <Toggle
        checked={data.monthly}
        onChange={(v) => act('monthly', () => api('/restore-drill/settings', { method: 'PUT', body: { monthly: v } }))}
        label={t('drill.monthly')}
        hint={
          data.hasKey
            ? [t('drill.monthlyHint'), data.nextMonthly ? t('drill.monthlyNext', { time: when(data.nextMonthly) }) : '']
                .filter(Boolean)
                .join(' ')
            : t('drill.monthlyNoKey')
        }
      />
      {data.monthly && !data.hasKey && <Notice tone="warn">{t('drill.monthlyKeyMissing')}</Notice>}
      {!configured && !r && <Notice>{t('notSetUp')}</Notice>}
      <ErrorBox error={err} />
      <div className="flex flex-wrap justify-end gap-2">
        {r ? (
          <Button
            loading={busy === 'cancel'}
            disabled={r.cancelling}
            onClick={() => act('cancel', () => api('/restore-drill/cancel', { method: 'POST' }))}
          >
            {t('drill.cancel')}
          </Button>
        ) : (
          <Button variant="primary" disabled={!configured} onClick={() => setModal(true)}>
            {t('drill.start')}
          </Button>
        )}
      </div>
      {data.history.length > 1 && <History items={data.history.slice(1)} keep={data.keepReports} />}
      <StartModal
        open={modal}
        hasKey={data.hasKey}
        onClose={() => setModal(false)}
        onStarted={() => {
          setModal(false);
          reload();
        }}
      />
    </SettingsSection>
  );
}

function ReportView({ r }: { r: Report }) {
  const { t } = useTranslation(['settings-backups', 'common']);
  const lv = LEVEL[r.level];
  const missing = r.space.filter((s) => s.missingImages.length);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-2 text-sm font-medium">
          <Dot color={lv.color} />
          {t(`level.${r.level}`)}
        </span>
        <span className="text-xs text-muted">
          {when(r.startedAt)} · {t(`trigger.${r.trigger}`)}
          {r.durationMs ? ` · ${t('report.took', { duration: dur(r.durationMs) })}` : ''}
        </span>
      </div>
      {r.estimate && r.level !== 'cancelled' && (
        <div className="rounded-row border border-line px-3.5 py-3">
          <div className="eyebrow">{t('report.estimate')}</div>
          <div className="mt-1 text-2xl font-light tracking-tight">~{dur(r.estimate.totalMs)}</div>
          {r.estimate.servers.length > 0 && (
            <ul className="mt-2 space-y-1 text-xs text-muted">
              {r.estimate.servers.map((s) => (
                <li key={s.name}>
                  {t(s.appsMs ? 'report.estimateServerApps' : 'report.estimateServer', {
                    name: s.name,
                    total: dur(s.ms),
                    setup: dur(s.setupMs),
                    data: dur(s.dataMs),
                    apps: dur(s.appsMs),
                  })}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {r.level === 'interrupted' || r.level === 'cancelled' ? <p className="text-xs text-muted">{r.summary}</p> : null}
      {missing.length > 0 && (
        <p className="text-xs text-muted">
          {t('report.missingImages', {
            list: missing.map((s) => `${s.server}: ${s.missingImages.join(', ')}`).join(' · '),
          })}
        </p>
      )}
      {r.items.length > 0 && <ItemList items={r.items} />}
    </div>
  );
}

function ItemList({ items }: { items: Item[] }) {
  const { t } = useTranslation(['settings-backups', 'common']);
  const servers = new Set(items.map((i) => i.server));
  return (
    <div className="space-y-1.5">
      {items.map((it) => {
        const lv = LEVEL[it.level];
        const d = it.durations;
        const total = d.downloadMs + d.decryptMs + d.restoreMs;
        return (
          <details
            key={it.key}
            open={it.level === 'error'}
            className="rounded-row border border-line px-3 py-2 text-sm"
          >
            <summary className="flex cursor-pointer items-center justify-between gap-3">
              <span className="flex min-w-0 items-center gap-2">
                <span
                  className="w-3 shrink-0 text-center font-semibold"
                  style={{ color: lv.color }}
                  aria-label={t(`level.${it.level}`)}
                >
                  {lv.mark}
                </span>
                <span className="truncate">{it.kind === 'registry' ? t('item.registry') : it.name}</span>
                <span className="shrink-0 text-xs text-muted">
                  {t(`kinds.${it.kind}`)}
                  {servers.size > 1 ? ` · ${it.server}` : ''}
                </span>
              </span>
              <span className="shrink-0 text-xs text-muted">
                {total ? dur(total) : it.level === 'skipped' ? t('item.skipped') : ''}
              </span>
            </summary>
            <ul className="mt-2 space-y-1 text-xs">
              {it.source && (
                <li className="text-muted">
                  {t('item.source', { source: it.source })}
                  {it.backupAt ? ` (${when(it.backupAt)})` : ''}
                  {it.bytes ? ` · ${fmtBytes(it.bytes)}` : ''}
                  {it.ranOn && it.ranOn !== it.server ? ` · ${t('item.ranOn', { server: it.ranOn })}` : ''}
                </li>
              )}
              {total > 0 && (
                <li className="text-muted">
                  {t('item.durations', {
                    download: dur(d.downloadMs),
                    decrypt: dur(d.decryptMs),
                    restore: dur(d.restoreMs),
                  })}
                </li>
              )}
              {it.checks.map((c, i) => (
                <li key={i} className={CHECK_COLOR[c.level]}>
                  {c.level === 'ok' ? '✓' : c.level === 'warn' ? '!' : '✗'} {c.name}: {c.detail}
                </li>
              ))}
            </ul>
          </details>
        );
      })}
    </div>
  );
}

function History({ items, keep }: { items: Brief[]; keep: number }) {
  const { t } = useTranslation(['settings-backups', 'common']);
  return (
    <details className="text-sm">
      <summary className="cursor-pointer text-xs text-muted">{t('history.title', { count: keep })}</summary>
      <ul className="mt-2 space-y-1 text-xs">
        {items.map((h) => (
          <li key={h.id} className="flex items-center justify-between gap-3">
            <span className="flex items-center gap-2">
              <Dot color={LEVEL[h.level].color} size={6} />
              {when(h.startedAt)} · {t(`history.level.${h.level}`)} · {t(`trigger.${h.trigger}`)}
            </span>
            <span className="text-muted">{h.estimateMs ? `~${dur(h.estimateMs)}` : ''}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

function StartModal({
  open,
  hasKey,
  onClose,
  onStarted,
}: {
  open: boolean;
  hasKey: boolean;
  onClose: () => void;
  onStarted: () => void;
}) {
  const { t } = useTranslation(['settings-backups', 'common']);
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const close = () => {
    setKey('');
    setErr(null);
    onClose();
  };
  const start = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api('/restore-drill/run', { method: 'POST', body: { identity: key || undefined } });
      setKey('');
      onStarted();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} onClose={close} title={t('drill.start')}>
      <div className="space-y-4 text-sm">
        <p className="text-muted">{t('start.body')}</p>
        <div className="space-y-2">
          <textarea
            rows={3}
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder={hasKey ? t('start.keyStored') : t('verify.keyPlaceholder', { file: KEY_FILE })}
            className="font-mono text-xs"
            autoComplete="off"
            spellCheck={false}
          />
          <input
            type="file"
            accept=".agekey,.txt"
            onChange={async (e) => e.target.files?.[0] && setKey(await e.target.files[0].text())}
            className="text-xs"
          />
          <p className="text-xs text-muted">{t('start.keyNote')}</p>
        </div>
        <ErrorBox error={err} />
        <div className="flex justify-end gap-2">
          <Button onClick={close}>{t('common:actions.cancel')}</Button>
          <Button variant="primary" loading={busy} disabled={!key && !hasKey} onClick={start}>
            {t('common:actions.start')}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
