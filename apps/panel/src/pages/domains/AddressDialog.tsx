// Adding an address.

import { useState, type FormEvent, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { api, errorText } from '../../lib/api.ts';
import { useAppState } from '../../lib/app-state.ts';
import { DomainCheck } from '../../components/DomainCheck.tsx';
import { Button, ErrorBox, Field, KindIcon, Notice, OptionCards, Toggle, usePoll } from '../../components/ui/index.ts';
import { type Kind, type Overview, type Row, KIND_HUE, KIND_ICON, type HostGroup } from './model.ts';
import { readAddress, readUrl } from './read-address.ts';

type AddResult = {
  address: string;
  host: string;
  action: string;
  message: string;
  server: string | null;
  dnsServer: string;
};

// ---------------- add / edit ----------------

type Mode = 'show' | 'redirect';

type Pick = { kind: Kind; slug: string } | null;

export function AddressDialog({
  o,
  edit,
  prefill,
  onDone,
  onClose,
}: {
  o: Overview;
  edit?: Row;
  prefill?: string;
  onDone: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation(['domains', 'common']);
  const { state } = useAppState();
  const [step, setStep] = useState<1 | 2>(edit ? 2 : 1);
  const [address, setAddress] = useState(edit?.address ?? prefill ?? '');
  const [mode, setMode] = useState<Mode | ''>(edit ? (edit.url ? 'redirect' : 'show') : '');
  const [pick, setPick] = useState<Pick>(edit?.target ? { kind: edit.target.kind, slug: edit.target.slug } : null);
  const [search, setSearch] = useState('');
  const [strip, setStrip] = useState(edit?.strip ?? true);
  const [timeout, setTimeoutS] = useState(String(edit?.timeout ?? 60));
  const [advanced, setAdvanced] = useState(false);
  const [makeMain, setMakeMain] = useState(false);
  const [url, setUrl] = useState(edit?.url ?? '');
  const [permanent, setPermanent] = useState(edit?.permanent ?? true);
  const [keepPath, setKeepPath] = useState<boolean | null>(edit?.url ? !!edit.keepPath : null);
  const [server, setServer] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<(AddResult & { newHost: boolean }) | null>(null);

  const a = readAddress(address, state.domainSuffix);
  const isPath = !!a.path;
  const text = `${a.host}${a.path ? a.path.replace(/\/$/, '') : ''}`;
  const group = o.hosts.find((g) => g.host === a.host);
  const root = group?.rows.find((r) => !r.path);
  const exists = !edit && group?.rows.some((r) => r.address === `${a.host}${a.path ?? ''}`);
  const many = o.servers.length > 1;
  const keep = keepPath ?? !isPath;
  const u = readUrl(url, keep);

  const all = [
    ...o.targets.apps.map((t) => ({ ...t, kind: 'app' as Kind })),
    ...o.targets.services.map((t) => ({ ...t, kind: 'service' as Kind })),
    ...o.targets.projects.map((t) => ({ ...t, kind: 'project' as Kind })),
  ];
  const target = pick ? all.find((x) => x.kind === pick.kind && x.slug === pick.slug) : undefined;
  const unusable = (x: (typeof all)[number]) =>
    isPath ? (x.kind !== 'app' ? t('dialog.wholeOnly') : x.static ? t('dialog.staticNoPath') : null) : null;
  const needle = search.trim().toLowerCase();
  const shown = all.filter(
    (x) =>
      !needle || x.name.toLowerCase().includes(needle) || x.slug.includes(needle) || (x.domain ?? '').includes(needle),
  );

  // What will happen, in one line (the server decides the same way).
  let summary: ReactNode = null;
  let blocked: string | null = null;
  if (a.host && !a.error && mode === 'redirect') {
    if (isPath && root && (root.type === 'supabase' || root.type === 'service'))
      blocked = t(root.type === 'supabase' ? 'blocked.redirectOnProject' : 'blocked.redirectOnService', {
        host: a.host,
      });
    if (u.url && !u.error)
      summary = t(
        permanent
          ? keep
            ? 'summary.permanentKeep'
            : 'summary.permanent'
          : keep
            ? 'summary.temporaryKeep'
            : 'summary.temporary',
        { from: text, to: u.url },
      );
  } else if (a.host && !a.error && mode === 'show' && target) {
    if (isPath) {
      if (target.kind !== 'app') blocked = t('blocked.pathNotApp');
      else if (target.static) blocked = t('blocked.staticPath');
      else if (root && !(root.type === 'main' && root.target?.kind === 'app') && !(edit && edit.type === 'path'))
        blocked = t(root.url || root.type === 'redirect' ? 'blocked.pathOnRedirect' : 'blocked.pathOnResource', {
          host: a.host,
        });
      summary = (
        <>
          {text} → {target.name}
          {strip ? ` (${a.path}users → /users)` : ''}
        </>
      );
    } else if (!target.domain || target.domain === a.host)
      summary = t('summary.becomesMain', { from: text, name: target.name });
    else if (target.kind === 'project')
      summary = makeMain
        ? t('summary.projectMain', { from: text, name: target.name, domain: target.domain })
        : t('summary.projectExtra', { from: text, name: target.name });
    else
      summary = makeMain
        ? t('summary.appMain', { from: text, name: target.name, domain: target.domain })
        : t('summary.redirectsTo', { from: text, domain: target.domain });
  }

  const changed =
    !edit ||
    (mode === 'redirect'
      ? !edit.url || u.url !== edit.url || permanent !== edit.permanent || keep !== edit.keepPath
      : !!edit.url ||
        pick?.slug !== edit.target?.slug ||
        pick?.kind !== edit.target?.kind ||
        (edit.type === 'path' && (strip !== edit.strip || Number(timeout) !== edit.timeout)));
  const ready =
    !!a.host &&
    !a.error &&
    !blocked &&
    changed &&
    (mode === 'redirect' ? !!u.url && !u.error : mode === 'show' ? !!target && !unusable(target) : false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setErr(null);
    try {
      const addr = edit ? edit.address : address;
      const body =
        mode === 'redirect'
          ? {
              address: addr,
              type: 'redirect',
              url: u.url,
              permanent,
              keepPath: keep,
              ...(server ? { server: Number(server) } : {}),
            }
          : {
              address: addr,
              type: pick!.kind,
              slug: pick!.slug,
              ...(isPath ? { stripPrefix: strip, timeoutS: Number(timeout) || 60 } : {}),
              ...(makeMain ? { makeMain: true } : {}),
            };
      if (edit) {
        // In place where it can be: a redirect's target, a path's app and settings.
        const patch =
          mode === 'redirect' && edit.url
            ? { address: edit.address, url: u.url, permanent, keepPath: keep }
            : mode === 'show' && edit.type === 'path'
              ? { address: edit.address, slug: pick!.slug, stripPrefix: strip, timeoutS: Number(timeout) || 60 }
              : body;
        const r = await api<{ message: string }>('/domains', { method: 'PATCH', body: patch });
        setDone({
          address: edit.address,
          host: edit.host,
          action: 'edit',
          message: r.message,
          server: null,
          dnsServer: '',
          newHost: false,
        });
      } else setDone({ ...(await api<AddResult>('/domains', { method: 'POST', body })), newHost: !group });
      onDone();
    } catch (e2) {
      setErr(errorText(e2));
    } finally {
      setBusy(false);
    }
  };

  if (done) return <AddedView r={done} o={o} onClose={onClose} />;

  if (step === 1)
    return (
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (a.host && !a.error && !exists) setStep(2);
        }}
      >
        <StepHead n={1} title={t('common:fields.address')} />
        <Field label={t('common:fields.address')} hint={t('dialog.addressHint')}>
          <input
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder={t('dialog.addressPlaceholder')}
            autoFocus
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            inputMode="url"
          />
        </Field>
        {address.trim() && (
          <div className="space-y-1 text-[13px]">
            {a.error ? (
              <div className="text-[var(--warn)]">{t(`validate.${a.error}`)}</div>
            ) : (
              a.host && (
                <>
                  <div>
                    <Trans
                      t={t}
                      i18nKey={a.path ? 'dialog.pathOf' : 'dialog.whole'}
                      values={{ host: a.host, path: a.path?.replace(/\/$/, '') }}
                      components={{ mono: <span className="font-mono" /> }}
                    />
                  </div>
                  <div className="text-xs text-muted">
                    {exists
                      ? t('dialog.exists')
                      : group
                        ? root
                          ? root.url || !root.target
                            ? t('dialog.rootRedirect', { host: a.host })
                            : t('dialog.rootTarget', { host: a.host, name: root.target.name })
                          : t('dialog.pathsOnly', { host: a.host })
                        : t('dialog.newHost', { host: a.host })}
                  </div>
                </>
              )
            )}
          </div>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" onClick={onClose}>
            {t('common:actions.cancel')}
          </Button>
          <Button variant="primary" type="submit" disabled={!a.host || !!a.error || !!exists}>
            {t('dialog.continue')}
          </Button>
        </div>
      </form>
    );

  return (
    <form className="space-y-4" onSubmit={submit}>
      <div className="flex items-baseline justify-between gap-3">
        <div className="min-w-0">
          {!edit && <StepHead n={2} title={t('dialog.what')} />}
          <div className="mt-1 truncate font-mono text-[13px] text-muted" title={text}>
            {text}
          </div>
        </div>
        {!edit && (
          <button
            type="button"
            className="shrink-0 text-xs text-muted underline-offset-2 hover:text-strong hover:underline"
            onClick={() => setStep(1)}
          >
            {t('dialog.change')}
          </button>
        )}
      </div>
      <OptionCards
        label={t('dialog.what')}
        columns={2}
        value={mode}
        onChange={(v) => {
          setMode(v);
          setErr(null);
        }}
        options={[
          {
            id: 'show',
            label: t('dialog.show'),
            hint: t('dialog.showHint'),
          },
          {
            id: 'redirect',
            label: t('dialog.redirect'),
            hint: t('dialog.redirectHint'),
          },
        ]}
      />

      {mode === 'show' && (
        <div className="space-y-3">
          {all.length > 6 && (
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t('dialog.search')}
              aria-label={t('dialog.searchLabel')}
            />
          )}
          <div
            role="radiogroup"
            aria-label={t('dialog.resource')}
            className="max-h-60 space-y-0.5 overflow-y-auto rounded-inner border border-line p-1"
          >
            {shown.length === 0 && (
              <div className="px-3 py-4 text-center text-xs text-muted">
                {all.length ? t('dialog.noMatch') : t('dialog.noResources')}
              </div>
            )}
            {shown.map((x) => {
              const why = unusable(x);
              const on = pick?.kind === x.kind && pick.slug === x.slug;
              return (
                <button
                  key={`${x.kind}:${x.slug}`}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  disabled={!!why}
                  onClick={() => {
                    setPick({ kind: x.kind, slug: x.slug });
                    setMakeMain(false);
                  }}
                  className={`flex w-full items-center gap-2.5 rounded-row px-2.5 py-2 text-left text-sm transition disabled:cursor-not-allowed disabled:opacity-40 ${on ? 'bg-[var(--accent)]/10 ring-1 ring-[var(--focus-ring)]' : 'hover:bg-surface-2'}`}
                >
                  <span className="shrink-0" style={{ color: KIND_HUE[x.kind] }}>
                    <KindIcon kind={KIND_ICON[x.kind]} size={15} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{x.name}</span>
                    <span className="block truncate text-xs text-muted">
                      {why ?? x.domain ?? t('dialog.noAddress')}
                      {many ? ` · ${x.serverName}` : ''}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
          {isPath && <p className="text-xs text-muted">{t('dialog.pathNote')}</p>}
          {!isPath && target?.domain && target.domain !== a.host && !edit && (
            <Toggle
              checked={makeMain}
              onChange={setMakeMain}
              label={t('dialog.makeMain')}
              hint={
                target.kind === 'project'
                  ? t('dialog.makeMainProject', { domain: target.domain })
                  : t('dialog.makeMainOther', { domain: target.domain })
              }
            />
          )}
          {isPath && (
            <div className="space-y-3">
              <Toggle
                checked={strip}
                onChange={setStrip}
                label={t('dialog.strip')}
                hint={t('dialog.stripHint', {
                  from: `${a.host}${a.path}users`,
                  to: strip ? '/users' : `${a.path}users`,
                })}
              />
              <button
                type="button"
                className="text-xs text-muted underline-offset-2 hover:text-strong hover:underline"
                onClick={() => setAdvanced((v) => !v)}
                aria-expanded={advanced}
              >
                {advanced ? '▾' : '▸'} {t('common:fields.advanced')}
              </button>
              {advanced && (
                <Field label={t('dialog.timeout')} hint={t('dialog.timeoutHint')}>
                  <input
                    value={timeout}
                    onChange={(e) => setTimeoutS(e.target.value.replace(/\D/g, ''))}
                    inputMode="numeric"
                    className="w-32"
                  />
                </Field>
              )}
            </div>
          )}
        </div>
      )}

      {mode === 'redirect' && (
        <div className="space-y-3">
          <Field label={t('dialog.target')}>
            <input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://example.com"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              inputMode="url"
              autoFocus={!edit}
            />
          </Field>
          {u.error && url.trim() && (
            <div className="-mt-1.5 text-xs text-[var(--warn)]">{t(`validate.${u.error}`)}</div>
          )}
          <OptionCards
            label={t('dialog.redirectType')}
            columns={2}
            compact
            value={permanent ? '301' : '302'}
            onChange={(v) => setPermanent(v === '301')}
            options={[
              { id: '301', label: t('dialog.permanent'), tag: '301', hint: t('dialog.permanentHint') },
              { id: '302', label: t('dialog.temporary'), tag: '302', hint: t('dialog.temporaryHint') },
            ]}
          />
          <Toggle
            checked={keep}
            onChange={setKeepPath}
            label={t('dialog.keepPath')}
            hint={`${a.host}${a.path ?? '/'}a?x=1 → ${keep ? `${(u.url && !u.error ? u.url : 'https://example.com').replace(/\/+$/, '')}/a?x=1` : u.url && !u.error ? u.url : 'https://example.com'}`}
          />
          {many && !group && !edit && (
            <Field label={t('common:fields.server')} hint={t('dialog.serverHint')}>
              <select value={server} onChange={(e) => setServer(e.target.value)}>
                {o.servers.map((s) => (
                  <option key={s.id} value={s.id ? String(s.id) : ''}>
                    {s.name}
                  </option>
                ))}
              </select>
            </Field>
          )}
        </div>
      )}

      {blocked && <Notice tone="warn">{blocked}</Notice>}
      {/* Proxy mode none: nothing serves what is saved here until the user's own proxy does. */}
      {o.proxyMode === 'none' && mode && !blocked && (
        <Notice>
          {t(mode === 'redirect' ? 'dialog.ownProxyRedirect' : isPath ? 'dialog.ownProxyPath' : 'dialog.ownProxy')}
        </Notice>
      )}
      {summary && !blocked && (
        <div className="rounded-row border border-line bg-code px-3 py-2 font-mono text-[12.5px] [overflow-wrap:anywhere]">
          {summary}
        </div>
      )}
      <ErrorBox error={err} />
      <div className="flex justify-end gap-2">
        <Button type="button" onClick={edit ? onClose : () => setStep(1)}>
          {edit ? t('common:actions.cancel') : t('common:actions.back')}
        </Button>
        <Button variant="primary" type="submit" loading={busy} disabled={!ready}>
          {edit ? t('common:actions.save') : t('common:actions.add')}
        </Button>
      </div>
    </form>
  );
}

function StepHead({ n, title }: { n: number; title: string }) {
  return (
    <div className="flex items-center gap-2 text-[13px]">
      <span className="grid h-5 w-5 place-items-center rounded-full bg-surface-3 text-[11px] font-semibold">{n}</span>
      <span className="font-medium">{title}</span>
      <span className="text-xs text-muted">/ 2</span>
    </div>
  );
}

// After saving: what was done, the DNS record for a new host and the certificate, live.
function AddedView({ r, o, onClose }: { r: AddResult & { newHost: boolean }; o: Overview; onClose: () => void }) {
  const { t } = useTranslation(['domains', 'common']);
  const live = usePoll(() => api<{ hosts: HostGroup[]; proxyMode?: string }>('/domains'), 4000);
  const g = (live.data?.hosts ?? o.hosts).find((x) => x.host === r.host);
  const tls = g?.tls ?? null;
  return (
    <div className="space-y-4">
      <Notice tone="ok">{r.message}</Notice>
      {o.proxyMode === 'none' && <Notice>{t('added.ownProxy')}</Notice>}
      {r.action !== 'edit' && (
        <>
          {r.newHost && (
            <div className="space-y-1.5">
              <div className="eyebrow">{t('added.dns')}</div>
              {o.cloudflare && <div className="text-xs text-muted">{t('added.cloudflare')}</div>}
              <DomainCheck domain={r.host} server={r.dnsServer} />
            </div>
          )}
          {o.proxyMode !== 'none' && (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="eyebrow">{t('added.certificate')}</span>
              <span
                className="text-[13px]"
                style={{
                  color: tls?.state === 'ok' ? 'var(--ok)' : tls?.state === 'error' ? 'var(--bad)' : 'var(--warn)',
                }}
              >
                {tls?.state === 'ok'
                  ? t('host.httpsReady')
                  : tls?.state === 'error'
                    ? t('added.failed')
                    : t('added.pending')}
              </span>
              {tls?.state && tls.state !== 'ok' && <span className="text-xs text-muted">{tls.message}</span>}
            </div>
          )}
        </>
      )}
      <div className="flex justify-end">
        <Button variant="primary" onClick={onClose}>
          {t('common:actions.ok')}
        </Button>
      </div>
    </div>
  );
}
