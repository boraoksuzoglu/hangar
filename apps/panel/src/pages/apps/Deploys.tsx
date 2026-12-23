// Deployments: list, checks and build log.

import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errorText } from '../../lib/api.ts';
import { formatDate, formatDuration } from '../../i18n/format.ts';
import {
  ask,
  Button,
  EmptyState,
  ErrorBox,
  LogBox,
  Notice,
  SettingsStack,
  usePoll,
} from '../../components/ui/index.ts';
import { AddressesSection } from '../domains/AddressesSection.tsx';
import { type Deployment, type Detail, type CheckItem, type ChecksState } from './detail.ts';
import { Section } from './AppSection.tsx';

const fmtDate = (s: string | null) => formatDate(s);

const duration = (d: Deployment) =>
  d.started_at && d.finished_at ? formatDuration(Date.parse(d.finished_at + 'Z') - Date.parse(d.started_at + 'Z')) : '';

const DEPLOY_STATUSES = [
  'waiting',
  'skipped',
  'queued',
  'building',
  'live',
  'failed',
  'superseded',
  'cancelled',
] as const satisfies readonly Deployment['status'][];

const isDeployStatus = (s: string): s is (typeof DEPLOY_STATUSES)[number] =>
  (DEPLOY_STATUSES as readonly string[]).includes(s);

const TRIGGERS = ['create', 'manual', 'push', 'rollback', 'env'] as const;

const isTrigger = (s: string): s is (typeof TRIGGERS)[number] => (TRIGGERS as readonly string[]).includes(s);

export function Deploys({ d, reload }: { d: Detail; reload: () => void }) {
  const { t } = useTranslation(['apps', 'common']);
  const a = d.app;
  const [logFor, setLogFor] = useState<number | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const act = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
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
  const running = d.deployments.find((x) => x.status === 'building' || x.status === 'queued');
  const upd = usePoll(() => api<{ apps: Record<string, { image: string }[]> }>('/app-updates'), 0);
  const outdated = upd.data?.apps[a.slug] ?? [];
  useEffect(() => {
    if (running && logFor === null) setLogFor(running.id);
  }, [running?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="space-y-6">
      {a.moving && (
        <Notice tone="warn">
          {t(a.moving.stopped ? 'deploys.movingStopped' : 'deploys.moving', { server: a.moving.to })}
        </Notice>
      )}
      {d.domainStatus && d.domainStatus.state !== 'ok' && (
        <Notice tone="warn">
          {d.domainStatus.state === 'pending'
            ? t('deploys.domainPending', { message: d.domainStatus.message })
            : t('deploys.domainProblem', { message: d.domainStatus.message })}
        </Notice>
      )}
      {a.secretFilesPending && !running && (
        <Notice tone="warn">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>{t('deploys.secretFilesChanged')}</span>
            <Button
              loading={busy === 'files'}
              onClick={() => act('files', () => api(`/apps/${a.slug}/deploy`, { method: 'POST' }))}
            >
              {t('redeploy')}
            </Button>
          </div>
        </Notice>
      )}
      {outdated.length > 0 && !running && (
        <Notice tone="warn">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>{t('deploys.baseImageUpdated')}</span>
            <Button
              loading={busy === 'upd'}
              onClick={() => act('upd', () => api(`/apps/${a.slug}/deploy`, { method: 'POST' }))}
            >
              {t('redeploy')}
            </Button>
          </div>
        </Notice>
      )}
      <SettingsStack>
        <AddressesSection
          kind="app"
          slug={a.slug}
          localAddress={a.localAddress}
          localAddresses={a.localAddresses}
          serverName={a.serverName}
        />
      </SettingsStack>
      <Section
        wide
        title={t('deploys.title')}
        desc={t('deploys.desc')}
        right={
          <Button
            variant="primary"
            loading={busy === 'deploy'}
            onClick={() => act('deploy', () => api(`/apps/${a.slug}/deploy`, { method: 'POST' }))}
          >
            {t('deployNow')}
          </Button>
        }
      >
        <ErrorBox error={err} />
        {!d.deployments.length ? (
          <EmptyState size="compact" icon="layers" title={t('deploys.empty')} description={t('deploys.emptyHint')} />
        ) : (
          <div className="-mx-1 overflow-x-auto px-1">
            <table className="w-full min-w-[30rem] text-sm">
              <tbody>
                {d.deployments.map((x) => (
                  <tr
                    key={x.id}
                    className={`border-b border-line last:border-0 ${x.id === a.liveDeploymentId ? 'bg-brand-500/5' : ''}`}
                  >
                    <td className="py-2 pr-3 align-top whitespace-nowrap">
                      #{x.id} {isDeployStatus(x.status) ? t(`deploys.status.${x.status}`) : x.status}
                    </td>
                    <td className="py-2 pr-3 align-top">
                      <div className="truncate">
                        {x.commit_sha ? <code className="text-xs">{x.commit_sha.slice(0, 7)}</code> : null}{' '}
                        {x.commit_message || <span className="text-muted">—</span>}
                      </div>
                      <div className="text-xs text-muted">
                        {isTrigger(x.trigger) ? t(`deploys.trigger.${x.trigger}`) : x.trigger} · {fmtDate(x.created_at)}{' '}
                        {duration(x) && `· ${duration(x)}`} {x.kind && `· ${x.kind}`}
                      </div>
                      {(x.status === 'failed' || x.status === 'skipped') && x.error && (
                        <div className="mt-1 text-xs text-[var(--bad)]">{x.error}</div>
                      )}
                      {x.status === 'cancelled' && x.error && <div className="mt-1 text-xs text-muted">{x.error}</div>}
                      {x.checks && <ChecksList c={x.checks} waiting={x.status === 'waiting'} />}
                    </td>
                    <td className="py-2 text-right align-top whitespace-nowrap">
                      {x.status !== 'waiting' && x.status !== 'skipped' && (
                        <Button variant="ghost" onClick={() => setLogFor(x.id)}>
                          {t('deploys.log')}
                        </Button>
                      )}
                      {x.status === 'superseded' && x.image && (
                        <Button
                          variant="ghost"
                          loading={busy === `rb-${x.id}`}
                          onClick={async () =>
                            (await ask({
                              title: t('deploys.rollbackTitle', { id: x.id }),
                              body: t('deploys.rollbackBody'),
                              confirm: t('deploys.rollback'),
                              danger: false,
                            })) && act(`rb-${x.id}`, () => api(`/apps/${a.slug}/rollback/${x.id}`, { method: 'POST' }))
                          }
                        >
                          {t('deploys.rollback')}
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>
      <BuildLog slug={a.slug} id={logFor} live={!!running && running.id === logFor} onClose={() => setLogFor(null)} />
    </div>
  );
}

const CHECK_COLOR: Record<CheckItem['state'], string> = {
  pending: 'var(--warn)',
  success: 'var(--ok)',
  failure: 'var(--bad)',
};

// Same rule as the server: "test" also matches matrix jobs like "test (20)".
const matchesCheck = (name: string, req: string) =>
  name.toLowerCase() === req.toLowerCase() || name.toLowerCase().startsWith(`${req.toLowerCase()} (`);

function ChecksList({ c, waiting }: { c: ChecksState; waiting: boolean }) {
  const { t } = useTranslation('apps');
  if (!waiting) return c.note ? <div className="mt-1 text-xs text-muted">{c.note}</div> : null;
  const shown = c.required.length ? c.items.filter((i) => c.required.some((r) => matchesCheck(i.name, r))) : c.items;
  const missing = c.required.filter((r) => !c.items.some((i) => matchesCheck(i.name, r)));
  return (
    <div className="mt-1.5 space-y-0.5 text-xs">
      {!shown.length && !missing.length && (
        <div className="text-muted">
          {c.busySuites.length ? t('checks.running', { names: c.busySuites.join(', ') }) : t('checks.noneYet')}
        </div>
      )}
      {shown.map((i) => (
        <div key={`${i.kind}:${i.name}`} className="flex items-center gap-2">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: CHECK_COLOR[i.state] }} />
          {i.url ? (
            <a href={i.url} target="_blank" rel="noreferrer" className="hover:underline">
              {i.name}
            </a>
          ) : (
            <span>{i.name}</span>
          )}
          <span className="text-muted">{t(`checks.state.${i.state}`)}</span>
        </div>
      ))}
      {missing.map((r) => (
        <div key={`missing:${r}`} className="flex items-center gap-2 text-muted">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--text)]/30" />
          {r} <span>{t('checks.notStarted')}</span>
        </div>
      ))}
      {c.error && <div className="text-[var(--warn)]">{t('checks.unreachable', { error: c.error })}</div>}
    </div>
  );
}

function BuildLog({
  slug,
  id,
  live,
  onClose,
}: {
  slug: string;
  id: number | null;
  live: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation(['apps', 'common']);
  const [text, setText] = useState('');
  const offset = useRef(0);
  const box = useRef<HTMLPreElement>(null);
  useEffect(() => {
    setText('');
    offset.current = 0;
    if (id === null) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        const r = await api<{ text: string; offset: number }>(
          `/apps/${slug}/deployments/${id}/log?offset=${offset.current}`,
        );
        if (!alive) return;
        if (r.text) {
          offset.current = r.offset;
          setText((prev) => (prev + r.text).slice(-400_000));
          requestAnimationFrame(() => box.current && (box.current.scrollTop = box.current.scrollHeight));
        }
      } catch {
        /* keep polling */
      }
      if (alive) timer = setTimeout(tick, 1500);
    };
    tick();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [slug, id]);
  if (id === null) return null;
  return (
    <Section
      wide
      title={t('buildLog.title', { id })}
      desc={live ? t('buildLog.live') : undefined}
      right={<Button onClick={onClose}>{t('common:actions.close')}</Button>}
    >
      <LogBox ref={box} className="max-h-[55vh]">
        {text || t('buildLog.waiting')}
      </LogBox>
    </Section>
  );
}
