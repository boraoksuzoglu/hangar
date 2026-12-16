import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { api, errorText, fmtBytes } from '../api.ts';
import { formatDate, formatList, formatNumber } from '../i18n/format.ts';
import {
  ask,
  Button,
  Dot,
  ErrorBox,
  Field,
  LoadGate,
  LogBox,
  Modal,
  Notice,
  OptionCards,
  SettingsSection,
  SettingsStack,
  Spinner,
  usePoll,
} from '../ui.tsx';

type Commit = { commit: string; date: string; author: string; subject: string };
type Version = {
  git: boolean;
  src: string;
  branch?: string;
  commit?: string;
  date?: string;
  subject?: string;
  version?: string | null;
  remote?: string;
  githubRepo?: string | null;
};
type Channel = 'main' | 'stable';
type ReleaseNote = { version: string; date: string | null; body: string; source: 'changelog' | 'release' | 'none' };
type Check = Version & {
  channel?: Channel;
  current?: { version: string; commit: string | null };
  available?: { version: string | null; commit: string; tag: string | null } | null;
  latestRelease?: string | null;
  behind: Commit[];
  ahead: number;
  dirty: string[];
  notes?: ReleaseNote[];
  // id 'other': the commits without an area (named here in the panel's language).
  groups?: { id?: string; title: string; commits: Commit[] }[];
  totalCommits?: number;
  compareUrl?: string | null;
  checkedAt: string;
};
type Build = { version: string; commit: string | null };
type HangarInfo = {
  version: string;
  commit: string | null;
  channel: Channel;
  lastUpdate: { at: string; from: Build; to: Build } | null;
};
type Cleanup = { freed: number; report: { step: string; freed: number; detail: string }[]; at: string };
type Disk = {
  docker: { type: string; total: number; active: number; bytes: number; reclaimable: number }[];
  disk: { total: number; free: number } | null;
};
type LogCleanup = { lines: number; otherDriver: number; problems: string[]; at: string };
type JoinedServer = {
  id: number;
  name: string;
  online: boolean;
  commit: string | null;
  version?: string | null;
  upToDate: boolean;
  disk: Disk | null;
  cleanup: Cleanup | null;
  logs?: LogCleanup | null;
};
type System = {
  version: Version | null;
  hangar?: HangarInfo;
  update: Check | null;
  disk: Disk | null;
  cleanup: Cleanup | null;
  logDays?: number; // 0: kept, only limited by size
  logs?: LogCleanup | null;
  mainName?: string | null; // null: the main server has no name of its own
  servers?: JoinedServer[];
};

const when = (iso?: string) => formatDate(iso, 'dayTime', '');
// A release date ("YYYY-MM-DD"), read at noon UTC so it is the same day everywhere.
const day = (iso?: string | null) =>
  iso ? formatDate(`${iso.slice(0, 10)}T12:00:00Z`, { day: 'numeric', month: 'short', year: 'numeric' }) : '';
const short = (c?: string | null) => (c ? c.slice(0, 7) : '');
// Cleanup steps (server ids) and Docker's `system df` types → their keys.
type Step = 'danglingImages' | 'oldImages' | 'appBuildCache' | 'buildCache' | 'buildLogs';
const STEPS: Record<string, Step> = {
  'dangling-images': 'danglingImages',
  'old-images': 'oldImages',
  'app-build-cache': 'appBuildCache',
  'build-cache': 'buildCache',
  'build-logs': 'buildLogs',
};
type DockerType = 'images' | 'containers' | 'volumes' | 'buildCache';
const TYPES: Record<string, DockerType> = {
  Images: 'images',
  Containers: 'containers',
  'Local Volumes': 'volumes',
  'Build Cache': 'buildCache',
};

function Section({
  title,
  desc,
  right,
  children,
}: {
  title: string;
  desc?: string;
  right?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <SettingsSection title={title} desc={desc} aside={right}>
      {children}
    </SettingsSection>
  );
}

// ---------------- markdown-lite (release notes, changelog) ----------------

// **bold**, `code` and [links](https://…); other link targets stay plain text.
function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /\*\*([^*]+)\*\*|`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const k = out.length;
    if (m[1] !== undefined)
      out.push(
        <strong key={k} className="font-semibold text-[var(--text)]">
          {m[1]}
        </strong>,
      );
    else if (m[2] !== undefined)
      out.push(
        <code key={k} className="rounded-code bg-surface-3 px-1 py-px font-mono text-[0.92em]">
          {m[2]}
        </code>,
      );
    else if (/^https?:\/\//.test(m[4]))
      out.push(
        <a
          key={k}
          href={m[4]}
          target="_blank"
          rel="noreferrer noopener"
          className="text-[var(--accent)] hover:underline"
        >
          {m[3]}
        </a>,
      );
    else out.push(m[3]);
    last = re.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Headings, bullet lists and paragraphs: enough for CHANGELOG.md (no raw HTML). */
function Markdown({ text, skipTitle = false }: { text: string; skipTitle?: boolean }) {
  type Block = { t: 'h'; level: number; text: string } | { t: 'ul'; items: string[] } | { t: 'p'; text: string };
  const blocks: Block[] = [];
  let list: string[] | null = null;
  let para: string[] = [];
  const flush = () => {
    if (para.length) blocks.push({ t: 'p', text: para.join(' ') });
    if (list) blocks.push({ t: 'ul', items: list });
    para = [];
    list = null;
  };
  for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.trimEnd();
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    const li = /^\s*[-*]\s+(.*)$/.exec(line);
    if (/^\[[^\]]+\]:\s*\S+$/.test(line)) continue; // link definitions
    if (h) {
      flush();
      if (!(skipTitle && h[1].length === 1))
        blocks.push({ t: 'h', level: h[1].length, text: h[2].replace(/^\[([^\]]+)\]/, '$1') });
    } else if (li) {
      if (para.length) flush();
      (list ??= []).push(li[1]);
    } else if (!line.trim()) flush();
    else if (list && /^\s+\S/.test(raw)) list[list.length - 1] += ` ${line.trim()}`;
    else {
      if (list) flush();
      para.push(line.trim());
    }
  }
  flush();
  return (
    <div className="space-y-2 text-sm leading-relaxed text-[var(--text)]/85">
      {blocks.map((b, i) =>
        b.t === 'h' ? (
          b.level <= 2 ? (
            <h3 key={i} className={`text-[15px] font-semibold tracking-tight text-[var(--text)] ${i ? 'pt-4' : ''}`}>
              {inline(b.text)}
            </h3>
          ) : (
            <h4 key={i} className="pt-1 text-xs font-semibold tracking-wide text-muted">
              {inline(b.text)}
            </h4>
          )
        ) : b.t === 'ul' ? (
          <ul key={i} className="list-disc space-y-1 pl-5 marker:text-muted">
            {b.items.map((x, j) => (
              <li key={j}>{inline(x)}</li>
            ))}
          </ul>
        ) : (
          <p key={i} className="text-muted">
            {inline(b.text)}
          </p>
        ),
      )}
    </div>
  );
}

// ---------------- page ----------------

export function SystemPage() {
  const { t } = useTranslation(['settings-system', 'common']);
  const { data, error, reload } = usePoll(() => api<System>('/system'), 0);
  if (!data) return <LoadGate error={error} onRetry={reload} />;
  return (
    <SettingsStack>
      <UpdateSection v={data.version} info={data.hangar ?? null} last={data.update} reload={reload} />
      {!!data.servers?.length && (
        <ServersVersions servers={data.servers} main={data.version} info={data.hangar ?? null} reload={reload} />
      )}
      <DiskSection
        name={data.servers?.length ? (data.mainName ?? t('disk.mainServer')) : null}
        server={0}
        disk={data.disk}
        cleanup={data.cleanup}
        reload={reload}
      />
      {data.servers?.map((s) =>
        s.online ? (
          <DiskSection key={s.id} name={s.name} server={s.id} disk={s.disk} cleanup={s.cleanup} reload={reload} />
        ) : (
          <Notice key={s.id} tone="warn">
            {t('disk.offline', { name: s.name })}
          </Notice>
        ),
      )}
      <LogsSection data={data} reload={reload} />
    </SettingsStack>
  );
}

const LOG_DAYS = [7, 14, 30, 60, 90, 180, 365];

/** For how many days container logs are kept, on every server. */
function LogsSection({ data, reload }: { data: System; reload: () => void }) {
  const { t } = useTranslation(['settings-system', 'common']);
  const saved = data.logDays ?? 0;
  const [days, setDays] = useState(saved);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const label = (n: number) => t('logs.days', { count: n, n: formatNumber(n) });
  const save = async () => {
    // Keeping longer, or everything, deletes nothing.
    const deletes = days > 0 && (saved === 0 || days < saved);
    if (
      deletes &&
      !(await ask({
        title: t('logs.askTitle', { days: label(days) }),
        body: t('logs.askBody'),
        confirm: t('common:actions.delete'),
      }))
    )
      return;
    setBusy(true);
    setErr(null);
    try {
      await api('/system/log-retention', { method: 'PUT', body: { days } });
      reload();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const main = data.mainName ?? t('disk.mainServer');
  const runs = [{ name: main, r: data.logs }, ...(data.servers ?? []).map((s) => ({ name: s.name, r: s.logs }))];
  return (
    <Section title={t('logs.title')} desc={t('logs.desc')}>
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-56 flex-1">
          <Field label={t('logs.label')}>
            <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
              <option value={0}>{t('logs.off')}</option>
              {[...new Set([...LOG_DAYS, ...(saved ? [saved] : [])])]
                .sort((a, b) => a - b)
                .map((n) => (
                  <option key={n} value={n}>
                    {label(n)}
                  </option>
                ))}
            </select>
          </Field>
        </div>
        <Button variant="primary" onClick={save} loading={busy} disabled={days === saved}>
          {t('common:actions.save')}
        </Button>
      </div>
      <p className="text-xs text-muted">{t('logs.hint')}</p>
      <ErrorBox error={err} />
      {saved > 0 &&
        runs.map(
          ({ name, r }) =>
            r && (
              <div key={name} className="space-y-1 text-xs text-muted">
                <div>
                  {runs.length > 1 && `${name} · `}
                  <Trans
                    t={t}
                    i18nKey="logs.last"
                    values={{ time: when(r.at), lines: formatNumber(r.lines) }}
                    components={{ b: <b /> }}
                  />
                </div>
                {r.otherDriver > 0 && <div>{t('logs.otherDriver', { n: formatNumber(r.otherDriver) })}</div>}
                {r.problems.length > 0 && (
                  <div className="text-[var(--warn-text)]">
                    {t('logs.problems')} {r.problems.join(' · ')}
                  </div>
                )}
              </div>
            ),
        )}
    </Section>
  );
}

const CHANNELS: Channel[] = ['stable', 'main'];

function UpdateSection({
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
function ServersVersions({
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

function DiskSection({
  name,
  server,
  disk,
  cleanup,
  reload,
}: {
  name: string | null;
  server: number;
  disk: Disk | null;
  cleanup: Cleanup | null;
  reload: () => void;
}) {
  const { t } = useTranslation(['settings-system', 'common']);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [result, setResult] = useState<Cleanup | null>(null);
  const d = disk;
  const reclaim = d?.docker.reduce((a, x) => a + x.reclaimable, 0) ?? 0;
  const last = result ?? cleanup;
  const run = async () => {
    setBusy(true);
    setErr(null);
    try {
      setResult(await api<Cleanup>(`/system/cleanup?server=${server}`, { method: 'POST' }));
      reload();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const used = d?.disk ? d.disk.total - d.disk.free : 0;
  return (
    <Section
      title={name ? t('disk.titleOf', { name }) : t('disk.title')}
      desc={t('disk.desc')}
      right={
        <Button onClick={run} loading={busy}>
          {t('disk.cleanNow')}
        </Button>
      }
    >
      {d?.disk && (
        <div className="space-y-1.5">
          <div className="flex items-baseline justify-between text-sm">
            <span>
              <span className="num text-3xl">{fmtBytes(used)}</span>{' '}
              <span className="text-muted">{t('disk.ofTotal', { total: fmtBytes(d.disk.total) })}</span>
            </span>
            <span className="text-xs text-muted">{t('disk.free', { size: fmtBytes(d.disk.free) })}</span>
          </div>
          <div className="h-2 overflow-hidden rounded-full bg-surface-3">
            <div
              className="h-full rounded-full bg-[var(--text)]/60"
              style={{ width: `${(100 * used) / d.disk.total}%` }}
            />
          </div>
        </div>
      )}
      {d && (
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-muted">
            <tr className="border-b border-line">
              <th className="py-1.5">{t('disk.table.docker')}</th>
              <th className="py-1.5 text-right">{t('disk.table.count')}</th>
              <th className="py-1.5 text-right">{t('disk.table.size')}</th>
              <th className="py-1.5 text-right">{t('disk.table.reclaimable')}</th>
            </tr>
          </thead>
          <tbody>
            {d.docker.map((x) => (
              <tr key={x.type} className="border-b border-line last:border-0">
                <td className="py-1.5">{Object.hasOwn(TYPES, x.type) ? t(`disk.types.${TYPES[x.type]}`) : x.type}</td>
                <td className="py-1.5 text-right tabular-nums text-muted">
                  {x.active}/{x.total}
                </td>
                <td className="py-1.5 text-right tabular-nums">{fmtBytes(x.bytes)}</td>
                <td className="py-1.5 text-right tabular-nums text-muted">{fmtBytes(x.reclaimable)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {d && <p className="text-xs text-muted">{t('disk.reclaimNote', { size: fmtBytes(reclaim) })}</p>}
      {last && (
        <div className="space-y-1.5 rounded-inner bg-surface-1 p-4">
          <div className="text-sm">
            <Trans
              t={t}
              i18nKey="disk.lastCleanup"
              values={{ time: when(last.at), size: fmtBytes(last.freed) }}
              components={{
                b: <span className="font-medium" />,
                freed: <span className="text-[var(--accent-text)]" />,
              }}
            />
          </div>
          {last.report.map((r) => (
            <div key={r.step} className="flex items-baseline justify-between gap-3 text-xs">
              <span className="text-muted">
                {Object.hasOwn(STEPS, r.step) ? t(`disk.steps.${STEPS[r.step]}`) : r.step}
              </span>
              <span className="tabular-nums">{fmtBytes(r.freed)}</span>
            </div>
          ))}
        </div>
      )}
      <ErrorBox error={err} />
    </Section>
  );
}
