// Version, updates and what is new.

import { useEffect, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { api, errorText } from '../../../lib/api.ts';
import { formatDate, formatList } from '../../../i18n/format.ts';
import { Button, Dot, ErrorBox, LogBox, Modal, Notice, OptionCards, Spinner } from '../../../components/ui/index.ts';
import {
  type Channel,
  type Version,
  type HangarInfo,
  type Check,
  Section,
  when,
  type JoinedServer,
} from './shared.tsx';
import { Markdown } from './Markdown.tsx';

// A release date ("YYYY-MM-DD"), read at noon UTC so it is the same day everywhere.
const day = (iso?: string | null) =>
  iso ? formatDate(`${iso.slice(0, 10)}T12:00:00Z`, { day: 'numeric', month: 'short', year: 'numeric' }) : '';

const short = (c?: string | null) => (c ? c.slice(0, 7) : '');

const CHANNELS: Channel[] = ['stable', 'main'];

export function UpdateSection({
  v,
  info,
  last,
  reload,
}: {
  v: Version | null;
  info: HangarInfo | null;
  last: Check | null;
  reload: () => void;
}) {
  const { t } = useTranslation(['settings-system', 'common']);
  const [check, setCheck] = useState<Check | null>(last && last.commit === v?.commit ? last : null);
  const [channel, setChannel] = useState<Channel>(info?.channel ?? 'main');
  const [busy, setBusy] = useState<'check' | 'update' | 'channel' | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [log, setLog] = useState<{ text: string; running: boolean } | null>(null);
  const [done, setDone] = useState(false);
  const [notesOpen, setNotesOpen] = useState(true);
  const [changelog, setChangelog] = useState<string | null>(null);
  const [pastLog, setPastLog] = useState<string | null>(null);
  const boot = useRef<string | null>(null);
  const logRef = useRef<HTMLPreElement>(null);

  // While an update runs: follow its log; when the core comes back with a
  // new boot id, the new version is live.
  useEffect(() => {
    if (!log?.running && busy !== 'update') return;
    let alive = true;
    const timer = setInterval(async () => {
      try {
        const s = await api<{ bootId: string }>('/state');
        if (boot.current && s.bootId !== boot.current) {
          setDone(true);
          setTimeout(() => location.reload(), 2500);
        }
        const l = await api<{ text: string; running: boolean }>('/system/update-log');
        if (alive) setLog(l);
      } catch {
        /* the core is restarting */
      }
    }, 2000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [log?.running, busy]);
  useEffect(() => {
    logRef.current?.scrollTo(0, logRef.current.scrollHeight);
  }, [log?.text]);

  const doCheck = async () => {
    setBusy('check');
    setErr(null);
    try {
      setCheck(await api<Check>('/system/update-check', { method: 'POST' }));
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const changeChannel = async (c: Channel) => {
    if (c === channel) return;
    setBusy('channel');
    setErr(null);
    try {
      await api('/system/update-channel', { method: 'PUT', body: { channel: c } });
      setChannel(c);
      setCheck(null);
      setBusy(null);
      // What the new channel offers.
      if (v?.git) await doCheck();
    } catch (e) {
      setErr(errorText(e));
      setBusy(null);
    }
  };
  const doUpdate = async () => {
    setBusy('update');
    setErr(null);
    try {
      boot.current = (await api<{ bootId: string }>('/state')).bootId;
      const r = await api<{ started: boolean; reason?: string }>('/system/update', { method: 'POST' });
      if (!r.started) {
        setErr(r.reason === 'up to date' ? t('version.alreadyUpToDate') : (r.reason ?? t('version.notStarted')));
        setBusy(null);
        return;
      }
      setLog({ text: '', running: true });
    } catch (e) {
      setErr(errorText(e));
      setBusy(null);
    }
  };
  const openChangelog = async () => {
    setErr(null);
    try {
      // The releases only: no title and intro, no empty Unreleased section.
      const text = (await api<{ text: string }>('/system/changelog')).text;
      const from = text.search(/^## /m);
      const releases = (from >= 0 ? text.slice(from) : text)
        .replace(/^## \[?Unreleased\]?[ \t]*\n\s*(?=## |$)/i, '')
        .trim();
      setChangelog(releases || t('version.noChangelog'));
    } catch (e) {
      setErr(errorText(e));
    }
  };
  const openPastLog = async () => {
    setErr(null);
    try {
      setPastLog((await api<{ text: string }>('/system/update-log')).text || t('version.noUpdateLog'));
    } catch (e) {
      setErr(errorText(e));
    }
  };

  const current = info?.version ?? check?.current?.version ?? v?.version ?? null;
  const currentCommit = v?.commit ?? info?.commit ?? null;
  const avail = check
    ? (check.available ??
      (check.channel ? null : check.behind[0] ? { version: null, commit: check.behind[0].commit, tag: null } : null))
    : null;
  const blocked = !!check && (check.dirty.length > 0 || check.ahead > 0);
  const stable = channel === 'stable';
  const versionChanges = !!avail?.version && avail.version !== current;
  const lastUpdate = info?.lastUpdate ?? null;

  return (
    <Section
      title={t('version.title')}
      desc={t('version.desc')}
      right={
        <>
          {v?.git && !log && (
            <Button onClick={doCheck} loading={busy === 'check'} disabled={busy === 'channel'}>
              {t('version.check')}
            </Button>
          )}
          <Button variant="ghost" onClick={openChangelog}>
            {t('version.changelog')}
          </Button>
        </>
      }
    >
      <div className="grid gap-4 sm:grid-cols-3">
        <div>
          <div className="eyebrow">{t('version.running')}</div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="text-2xl font-light tracking-tight">{current ?? '—'}</span>
            {currentCommit && <span className="font-mono text-xs text-muted">{short(currentCommit)}</span>}
          </div>
          {v?.date && <div className="text-xs text-muted">{when(v.date)}</div>}
        </div>
        <div className="sm:col-span-2">
          <div className="eyebrow">{t('version.lastUpdate')}</div>
          {lastUpdate ? (
            <div className="mt-1 text-sm">
              {when(lastUpdate.at)}
              <span className="text-muted">
                {' '}
                ·{' '}
                {lastUpdate.from.version === lastUpdate.to.version
                  ? `${short(lastUpdate.from.commit)} → ${short(lastUpdate.to.commit)}`
                  : `${lastUpdate.from.version} → ${lastUpdate.to.version}`}
              </span>
            </div>
          ) : (
            <div className="mt-1 text-sm text-muted">{t('version.noLastUpdate')}</div>
          )}
          <div className="flex flex-wrap items-center gap-x-3 text-xs text-muted">
            {v?.git && (
              <span>
                {v.githubRepo ? `github.com/${v.githubRepo}` : v.remote} · {v.branch}
              </span>
            )}
            <button type="button" className="text-[var(--accent)] hover:underline" onClick={openPastLog}>
              {t('version.updateLog')}
            </button>
          </div>
        </div>
      </div>

      {!v ? (
        <Notice tone="warn">{t('version.unknown')}</Notice>
      ) : !v.git ? (
        <Notice tone="warn">
          <Trans
            t={t}
            i18nKey="version.notGit"
            values={{ src: v.src }}
            components={{ code: <span className="font-mono text-xs" /> }}
          />
        </Notice>
      ) : (
        <>
          <div className="space-y-2">
            <div className="eyebrow">{t('channel.title')}</div>
            <OptionCards
              label={t('channel.title')}
              options={CHANNELS.map((id) => ({
                id,
                label: t(`channel.${id}.label`),
                hint: t(`channel.${id}.hint`),
              }))}
              value={channel}
              onChange={changeChannel}
              columns={2}
              disabled={!!log || busy === 'channel' || busy === 'update'}
            />
          </div>

          {done ? (
            <Notice tone="ok">{t('update.done')}</Notice>
          ) : log ? (
            <div className="space-y-2">
              <div className="flex items-center gap-2 text-sm">
                {log.running ? <Spinner /> : <Dot color="var(--ok)" />}
                {log.running ? t('update.running') : t('update.finished')}
              </div>
              <LogBox ref={logRef} className="max-h-72">
                {log.text || '…'}
              </LogBox>
              {!log.running && (
                <Button
                  onClick={() => {
                    setLog(null);
                    setBusy(null);
                    reload();
                  }}
                >
                  {t('common:actions.close')}
                </Button>
              )}
            </div>
          ) : busy === 'check' && !check ? (
            <div className="flex items-center gap-2 text-sm text-muted">
              <Spinner /> {t('version.checking')}
            </div>
          ) : check && !avail ? (
            <Notice tone="ok">
              {t('version.upToDate')}{' '}
              {stable &&
                `${
                  check.latestRelease
                    ? t('version.latestStable', { version: check.latestRelease })
                    : t('version.noStableYet')
                } `}
              {t('version.lastChecked', { time: when(check.checkedAt) })}
            </Notice>
          ) : check && avail ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex items-center gap-2 text-sm font-medium">
                    <Dot color="var(--accent)" pulse />
                    {stable || versionChanges
                      ? t('update.availableVersion', { version: avail.version })
                      : t('update.availableChanges', { count: check.totalCommits || check.behind.length })}
                  </div>
                  <div className="font-mono text-xs text-muted">
                    {current ?? '?'} ({short(check.commit)}) → {avail.version ?? current ?? '?'} ({short(avail.commit)})
                  </div>
                </div>
                <div className="flex gap-2">
                  <Button variant="ghost" onClick={() => setNotesOpen((x) => !x)} aria-expanded={notesOpen}>
                    {t('update.whatsNew')} {notesOpen ? '▴' : '▾'}
                  </Button>
                  <Button variant="primary" onClick={doUpdate} loading={busy === 'update'} disabled={blocked}>
                    {t('common:actions.update')}
                  </Button>
                </div>
              </div>
              {blocked && (
                <Notice tone="warn">
                  {t(stable ? 'update.blockedStable' : 'update.blockedMain', {
                    list: formatList([
                      ...check.dirty.slice(0, 3),
                      ...(check.ahead ? [t('update.commits', { count: check.ahead })] : []),
                    ]),
                  })}
                </Notice>
              )}
              {notesOpen && <WhatsNew check={check} stable={stable} />}
            </div>
          ) : (
            <p className="text-sm text-muted">{t('version.daily')}</p>
          )}
        </>
      )}
      <ErrorBox error={err} />
      <Modal
        open={changelog !== null}
        onClose={() => setChangelog(null)}
        title={current ? t('version.changelogOf', { version: current }) : t('version.changelog')}
      >
        <Markdown text={changelog ?? ''} skipTitle />
      </Modal>
      <Modal open={pastLog !== null} onClose={() => setPastLog(null)} title={t('version.updateLog')}>
        <LogBox>{pastLog}</LogBox>
      </Modal>
    </Section>
  );
}

/** "What's new?": release notes (stable) or the new commits grouped by area (main). */
function WhatsNew({ check, stable }: { check: Check; stable: boolean }) {
  const { t } = useTranslation(['settings-system', 'common']);
  const groups = check.groups ?? [{ title: '', commits: check.behind }];
  const shown = groups.reduce((a, g) => a + g.commits.length, 0);
  const total = check.totalCommits || check.behind.length;
  return (
    <div className="max-h-[28rem] space-y-4 overflow-y-auto rounded-inner border border-line bg-surface-0 p-4">
      {stable && check.notes?.length ? (
        check.notes.map((n) => (
          <div key={n.version} className="space-y-2">
            <div className="flex items-baseline gap-2">
              <span className="text-[15px] font-semibold tracking-tight">{n.version}</span>
              {n.date && <span className="text-xs text-muted">{day(n.date)}</span>}
            </div>
            {n.body ? <Markdown text={n.body} /> : <p className="text-sm text-muted">{t('whatsNew.noNotes')}</p>}
          </div>
        ))
      ) : stable ? (
        <p className="text-sm text-muted">{t('whatsNew.noReleaseNotes')}</p>
      ) : (
        groups.map((g) => (
          <div key={g.title} className="space-y-1">
            <div className="eyebrow">
              {g.id === 'other' ? t('whatsNew.other') : !g.title ? t('whatsNew.changes') : g.title}
            </div>
            {g.commits.map((c) => (
              <div
                key={c.commit}
                className="flex items-baseline gap-3 rounded-row px-2 py-1 text-sm hover:bg-surface-1"
              >
                <span className="font-mono text-xs text-[var(--accent)]">{short(c.commit)}</span>
                <span className="min-w-0 flex-1">
                  {c.subject.replace(new RegExp(`^${g.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\s*`), '')}
                </span>
                <span className="shrink-0 text-xs text-muted">{when(c.date)}</span>
              </div>
            ))}
          </div>
        ))
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3 text-xs text-muted">
        <span>
          {!stable &&
            (total > shown ? t('whatsNew.showing', { count: total, shown }) : t('whatsNew.total', { count: total }))}
        </span>
        {check.compareUrl && (
          <a
            href={check.compareUrl}
            target="_blank"
            rel="noreferrer noopener"
            className="text-[var(--accent)] hover:underline"
          >
            {t('whatsNew.compare')} ↗
          </a>
        )}
      </div>
    </div>
  );
}

// Joined servers follow the main server's version: they update themselves when
// they connect with an older one; here they can be nudged and their logs read.
export function ServersVersions({
  servers,
  main,
  info,
  reload,
}: {
  servers: JoinedServer[];
  main: Version | null;
  info: HangarInfo | null;
  reload: () => void;
}) {
  const { t } = useTranslation(['settings-system', 'common']);
  const [busy, setBusy] = useState<number | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [log, setLog] = useState<{ id: number; text: string; running: boolean } | null>(null);
  const update = async (id: number) => {
    setBusy(id);
    setErr(null);
    try {
      await api(`/servers/${id}/update`, { method: 'POST' });
      reload();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const showLog = async (id: number) =>
    setLog({ id, ...(await api<{ text: string; running: boolean }>(`/system/update-log?server=${id}`)) });
  const mainLabel = [info?.version, short(main?.commit)].filter(Boolean).join(' · ');
  return (
    <Section title={t('servers.title')} desc={t('servers.desc')}>
      <div className="divide-y divide-[var(--line)]">
        {servers.map((s) => (
          <div key={s.id} className="flex flex-wrap items-center justify-between gap-3 py-2 text-sm">
            <span className="flex flex-wrap items-center gap-2">
              <Dot color={!s.online ? 'var(--idle)' : s.upToDate ? 'var(--ok)' : 'var(--warn)'} />
              <span className="font-medium">{s.name}</span>
              {s.version && <span className="text-sm">{s.version}</span>}
              <span className="font-mono text-xs text-muted">{short(s.commit) || '—'}</span>
              <span className="text-xs text-muted">
                {!s.online
                  ? t('servers.offline')
                  : s.upToDate
                    ? t('servers.upToDate')
                    : t('servers.main', { version: mainLabel })}
              </span>
            </span>
            <span className="flex gap-2">
              {s.online && (
                <Button variant="ghost" onClick={() => showLog(s.id).catch((e) => setErr(errorText(e)))}>
                  {t('servers.log')}
                </Button>
              )}
              {s.online && !s.upToDate && (
                <Button loading={busy === s.id} onClick={() => update(s.id)}>
                  {t('common:actions.update')}
                </Button>
              )}
            </span>
          </div>
        ))}
      </div>
      <ErrorBox error={err} />
      {log && (
        <LogBox className="max-h-72">
          {servers.find((x) => x.id === log.id)?.name}: {log.running ? `${t('servers.updating')}\n` : ''}
          {log.text || t('version.noUpdateLog')}
        </LogBox>
      )}
    </Section>
  );
}
