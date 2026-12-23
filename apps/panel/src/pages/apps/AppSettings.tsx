// Settings: source, build, links and advanced.

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { useTranslation } from 'react-i18next';
import { api, errorText } from '../../lib/api.ts';
import { formatList, formatNumber } from '../../i18n/format.ts';
import {
  buttonClass,
  Field,
  Notice,
  SaveBar,
  SettingsStack,
  Toggle,
  usePoll,
  useSideNavSections,
} from '../../components/ui/index.ts';
import { BuildTypeOptions, type AppItem } from './Apps.tsx';
import { LinksSection } from './AppLinks.tsx';
import { cpuHint, useMyQuota } from '../../components/Quota.tsx';
import { type DomainState } from './detail.ts';
import { Section } from './AppSection.tsx';

// Deploy only after GitHub checks pass (per app).
type GatedApp = AppItem & { deployAfterChecks?: boolean; requiredChecks?: string[] };

type GithubChecksAccess = {
  connected: boolean;
  checks?: { app: boolean; events: boolean; installations: string[]; settingsUrl: string } | null;
};

// The settings form: every field below saves together through the save bar.
const formOf = (a: GatedApp) => ({
  name: a.name,
  repoUrl: a.repoUrl,
  branch: a.branch,
  rootDir: a.rootDir,
  outputDir: a.outputDir,
  buildType: a.buildType,
  containerPort: a.containerPort ? String(a.containerPort) : '',
  memory: a.memory,
  healthPath: a.healthPath,
  autoDeploy: a.autoDeploy,
  cleanUrls: a.cleanUrls ?? true,
  spa: a.spa ?? 'auto',
  catchAll: a.catchAll ?? false,
  watchPaths: (a.watchPaths ?? []).join('\n'),
  proxyTimeout: a.proxyTimeout ? String(a.proxyTimeout) : '',
  deployStrategy: a.deployStrategy ?? 'overlap',
  releaseCommand: a.releaseCommand ?? '',
  deployAfterChecks: a.deployAfterChecks ?? false,
  requiredChecks: (a.requiredChecks ?? []).join('\n'),
  // In the language's own decimal form ("0.5" · "0,5"); either separator is read back.
  cpus: a.cpus == null ? '' : formatNumber(a.cpus, { useGrouping: false, maximumFractionDigits: 3 }),
});

type SettingsForm = ReturnType<typeof formOf>;

// Which part of the page a field is in (the save bar and the side list say what changed).
type FieldGroup = 'source' | 'build' | 'static' | 'advanced';

const FIELD_GROUP: Record<keyof SettingsForm, FieldGroup> = {
  name: 'source',
  repoUrl: 'source',
  branch: 'source',
  rootDir: 'source',
  autoDeploy: 'source',
  watchPaths: 'source',
  deployAfterChecks: 'source',
  requiredChecks: 'source',
  buildType: 'build',
  outputDir: 'build',
  containerPort: 'build',
  memory: 'build',
  cleanUrls: 'static',
  spa: 'static',
  healthPath: 'advanced',
  deployStrategy: 'advanced',
  releaseCommand: 'advanced',
  proxyTimeout: 'advanced',
  cpus: 'advanced',
  catchAll: 'advanced',
};

type NavId = 'sourceAndBuild' | 'domains' | 'links' | 'advanced';

const NAV: { id: string; key: NavId; groups: FieldGroup[] }[] = [
  { id: 'set-source', key: 'sourceAndBuild', groups: ['source', 'build', 'static'] },
  { id: 'set-domains', key: 'domains', groups: [] },
  { id: 'set-links', key: 'links', groups: [] },
  { id: 'set-advanced', key: 'advanced', groups: ['advanced'] },
];

const FORM_ID = 'app-settings';

const RELEASE_EXAMPLE = { laravel: 'php artisan migrate --force', other: 'npx prisma migrate deploy' };

export function Settings({
  a,
  redirectStatus,
  catchAllStatus,
  reload,
}: {
  a: GatedApp;
  redirectStatus: Record<string, DomainState>;
  catchAllStatus: DomainState;
  reload: () => void;
}) {
  const { t } = useTranslation(['apps', 'common']);
  const gh = usePoll(
    () => (a.githubRepo ? api<GithubChecksAccess>('/github/status').catch(() => null) : Promise.resolve(null)),
    0,
    [a.githubRepo],
  );
  const base = formOf(a);
  const baseKey = JSON.stringify(base);
  const [f, setF] = useState<SettingsForm>(base);
  // The saved values the form last matched: when the app changes on the
  // server (poll, another tab) the form follows it, unless it is being edited.
  const synced = useRef(baseKey);
  useEffect(() => {
    if (JSON.stringify(f) === synced.current) setF(JSON.parse(baseKey));
    synced.current = baseKey;
  }, [baseKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const myQuota = useMyQuota();
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const changed = [
    ...new Set((Object.keys(f) as (keyof SettingsForm)[]).filter((k) => f[k] !== base[k]).map((k) => FIELD_GROUP[k])),
  ];
  const dirty = changed.length > 0;
  const set = (k: keyof SettingsForm, v: string | boolean) => {
    setSaved(null);
    setErr(null);
    setF({ ...f, [k]: v });
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!dirty) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ app: GatedApp }>(`/apps/${a.slug}`, {
        method: 'PATCH',
        body: {
          ...f,
          containerPort: f.containerPort ? Number(f.containerPort) : null,
          proxyTimeout: f.proxyTimeout ? Number(f.proxyTimeout) : null,
          deployStrategy: f.deployStrategy,
          releaseCommand: f.releaseCommand,
          // Only when changed (a member's quota checks every change).
          cpus: undefined,
          ...(f.cpus.trim().replace(',', '.') !== (a.cpus == null ? '' : String(a.cpus))
            ? { cpus: f.cpus.trim() ? Number(f.cpus.trim().replace(',', '.')) : null }
            : {}),
          requiredChecks: f.requiredChecks
            .split(/[\n,]+/)
            .map((x) => x.trim())
            .filter(Boolean),
          watchPaths: f.watchPaths
            .split(/[\n,]+/)
            .map((x) => x.trim())
            .filter(Boolean),
        },
      });
      // The server's form of the values (trimmed, lower-cased…) is the new saved state.
      const next = formOf(r.app);
      synced.current = JSON.stringify(next);
      setF(next);
      setSaved(t('settings.saved'));
      reload();
    } catch (e2) {
      setErr(errorText(e2));
    } finally {
      setBusy(false);
    }
  };
  const reset = () => {
    setF(base);
    setErr(null);
  };
  // The page's sections are listed under "Settings" in the side navigation
  // (wide screens), marked while they have unsaved changes.
  useSideNavSections(
    NAV.map((n) => ({
      label: t(`settings.nav.${n.key}`),
      anchor: n.id,
      dot: n.groups.some((g) => changed.includes(g)),
    })),
  );
  return (
    <div>
      {/* The form element holds no fields: sections that save on their own sit between
          the form's sections, and their buttons must not submit it. Fields reach it
          through the save bar's Save (form attribute) and Enter (below). */}
      <form id={FORM_ID} onSubmit={submit} hidden />
      <div
        className="min-w-0"
        onKeyDown={(e) => {
          const el = e.target as HTMLElement;
          // Enter in a form field saves, as in a form; not in a modal (portal) or a section that saves on its own.
          if (
            e.key !== 'Enter' ||
            el.tagName !== 'INPUT' ||
            !e.currentTarget.contains(el) ||
            el.closest('[data-own-save]')
          )
            return;
          e.preventDefault();
          if (dirty && !busy) (document.getElementById(FORM_ID) as HTMLFormElement | null)?.requestSubmit();
        }}
      >
        <SettingsStack>
          <Section id="set-source" title={t('settings.source.title')} desc={t('settings.source.desc')}>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t('common:fields.name')}>
                <input value={f.name} onChange={(e) => set('name', e.target.value)} />
              </Field>
              <Field label={t('build.gitRepo')} hint={t('settings.source.gitRepoHint')}>
                <input
                  value={f.repoUrl}
                  onChange={(e) => set('repoUrl', e.target.value)}
                  placeholder={t('uploadedCode')}
                />
              </Field>
              <Field label={t('build.branch')}>
                <input value={f.branch} onChange={(e) => set('branch', e.target.value)} />
              </Field>
              <Field label={t('build.rootDir')}>
                <input
                  value={f.rootDir}
                  onChange={(e) => set('rootDir', e.target.value)}
                  placeholder={t('settings.source.rootDirPlaceholder')}
                />
              </Field>
            </div>
            {a.githubRepo && (
              <Toggle
                checked={f.autoDeploy}
                onChange={(v) => set('autoDeploy', v)}
                label={t('settings.source.autoDeploy')}
                hint={`github.com/${a.githubRepo} · ${f.branch}`}
              />
            )}
            {a.repoUrl && (
              <Field
                label={t('settings.source.watchPaths')}
                hint={t('settings.source.watchPathsHint', {
                  fallback: f.rootDir.trim()
                    ? t('settings.source.watchPathsRoot', { dir: f.rootDir.trim().replace(/^\/+|\/+$/g, '') })
                    : t('settings.source.watchPathsAll'),
                })}
              >
                <textarea
                  rows={2}
                  value={f.watchPaths}
                  onChange={(e) => set('watchPaths', e.target.value)}
                  placeholder={f.rootDir.trim() || 'backend'}
                />
              </Field>
            )}
            {a.githubRepo && f.autoDeploy && (
              <Toggle
                checked={f.deployAfterChecks}
                onChange={(v) => set('deployAfterChecks', v)}
                label={t('settings.source.deployAfterChecks')}
                hint={t('settings.source.deployAfterChecksHint')}
              />
            )}
            {a.githubRepo && f.autoDeploy && f.deployAfterChecks && (
              <>
                <Field label={t('settings.source.requiredChecks')} hint={t('settings.source.requiredChecksHint')}>
                  <textarea
                    rows={2}
                    value={f.requiredChecks}
                    onChange={(e) => set('requiredChecks', e.target.value)}
                    placeholder={t('settings.source.requiredChecksPlaceholder')}
                  />
                </Field>
                {gh.data?.checks &&
                  (!gh.data.checks.app || !gh.data.checks.events || gh.data.checks.installations.length > 0) && (
                    <Notice tone="warn">
                      {t('settings.checksAccess.cannotRead')}{' '}
                      {(!gh.data.checks.app || !gh.data.checks.events) && `${t('settings.checksAccess.permissions')} `}
                      {gh.data.checks.installations.length > 0 &&
                        `${t('settings.checksAccess.approve', { accounts: gh.data.checks.installations.join(', ') })} `}
                      <a href={gh.data.checks.settingsUrl} target="_blank" rel="noreferrer" className="underline">
                        {t('settings.checksAccess.open')}
                      </a>
                    </Notice>
                  )}
              </>
            )}
          </Section>
          <Section title={t('settings.build.title')} desc={t('settings.build.desc')}>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t('build.buildType')}>
                <select value={f.buildType} onChange={(e) => set('buildType', e.target.value)}>
                  <BuildTypeOptions />
                </select>
              </Field>
              <Field label={t('settings.build.outputDir')} hint={t('settings.build.outputDirHint')}>
                <input value={f.outputDir} onChange={(e) => set('outputDir', e.target.value)} />
              </Field>
              {!a.static && (
                <>
                  <Field label={t('build.port')} hint={t('build.portHint')}>
                    <input
                      value={f.containerPort}
                      onChange={(e) => set('containerPort', e.target.value.replace(/\D/g, ''))}
                    />
                  </Field>
                  <Field label={t('settings.build.memory')} hint={t('settings.build.memoryHint')}>
                    <input value={f.memory} onChange={(e) => set('memory', e.target.value)} />
                  </Field>
                </>
              )}
            </div>
            {a.static && <p className="text-sm text-muted">{t('settings.build.staticNote')}</p>}
          </Section>
          {(a.static || f.buildType === 'static') && (
            <Section
              title={t('settings.static.title')}
              desc={
                a.site
                  ? t('settings.static.rules', {
                      list: formatList([
                        t('settings.static.redirects', { count: a.site.redirects }),
                        t('settings.static.headers', { count: a.site.headers }),
                        ...(a.site.has404 ? ['404.html'] : []),
                      ]),
                    })
                  : t('settings.static.rulesHint')
              }
            >
              <Toggle
                checked={f.cleanUrls}
                onChange={(v) => set('cleanUrls', v)}
                label={t('settings.static.cleanUrls')}
                hint={t('settings.static.cleanUrlsHint')}
              />
              <Field label={t('settings.static.spa')} hint={t('settings.static.spaHint')}>
                <select value={f.spa} onChange={(e) => set('spa', e.target.value)}>
                  <option value="auto">
                    {!a.site
                      ? t('build.types.auto')
                      : a.site.spa
                        ? t('settings.static.spaAutoOn')
                        : t('settings.static.spaAutoOff')}
                  </option>
                  <option value="on">{t('common:values.on')}</option>
                  <option value="off">{t('common:values.off')}</option>
                </select>
              </Field>
            </Section>
          )}
          <Section
            id="set-domains"
            title={t('settings.domains.title')}
            desc={t('settings.domains.desc')}
            right={
              <Link to={`/domains?resource=app:${a.slug}`} className={buttonClass('secondary')}>
                {t('settings.domains.manage')}
              </Link>
            }
          >
            {Object.entries(redirectStatus).some(([, st]) => st && st.state !== 'ok') &&
              Object.entries(redirectStatus)
                .filter(([, st]) => st && st.state !== 'ok')
                .map(([d, st]) => (
                  <Notice key={d} tone="warn">
                    {st!.state === 'pending'
                      ? t('settings.domains.pending', { domain: d, message: st!.message })
                      : t('settings.domains.problem', { domain: d, message: st!.message })}
                  </Notice>
                ))}
          </Section>
          <LinksSection
            id="set-links"
            slug={a.slug}
            server={a.server ?? null}
            value={{
              supabaseProject: a.supabaseProject ?? '',
              supabaseSecret: a.supabaseSecret,
              services: a.services ?? [],
            }}
            reload={reload}
          />
          <Section id="set-advanced" title={t('common:fields.advanced')} desc={t('settings.advanced.desc')}>
            {!a.static && (
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label={t('settings.advanced.healthPath')} hint={t('settings.advanced.healthPathHint')}>
                  <input value={f.healthPath} onChange={(e) => set('healthPath', e.target.value)} />
                </Field>
                <Field label={t('settings.advanced.strategy')} hint={t('settings.advanced.strategyHint')}>
                  <select value={f.deployStrategy} onChange={(e) => set('deployStrategy', e.target.value)}>
                    <option value="overlap">{t('settings.advanced.overlap')}</option>
                    <option value="single">{t('settings.advanced.single')}</option>
                  </select>
                </Field>
                <div className="sm:col-span-2">
                  <Field label={t('settings.advanced.releaseCommand')} hint={t('settings.advanced.releaseCommandHint')}>
                    <input
                      className="font-mono"
                      value={f.releaseCommand}
                      onChange={(e) => set('releaseCommand', e.target.value)}
                      placeholder={RELEASE_EXAMPLE[a.framework === 'laravel' ? 'laravel' : 'other']}
                    />
                  </Field>
                </div>
                <Field label={t('settings.advanced.proxyTimeout')} hint={t('settings.advanced.proxyTimeoutHint')}>
                  <input
                    value={f.proxyTimeout}
                    onChange={(e) => set('proxyTimeout', e.target.value.replace(/\D/g, ''))}
                    placeholder={t('settings.advanced.proxyTimeoutPlaceholder')}
                  />
                </Field>
                <Field label={t('settings.advanced.cpus')} hint={cpuHint(myQuota, t('settings.advanced.cpusHint'))}>
                  <input
                    inputMode="decimal"
                    value={f.cpus}
                    onChange={(e) => set('cpus', e.target.value.replace(/[^\d.,]/g, ''))}
                    placeholder={t('settings.advanced.cpusPlaceholder')}
                  />
                </Field>
              </div>
            )}
            <Toggle
              checked={f.catchAll}
              onChange={(v) => set('catchAll', v)}
              label={t('settings.advanced.catchAll')}
              hint={t('settings.advanced.catchAllHint')}
            />
            {a.catchAll && catchAllStatus && catchAllStatus.state !== 'ok' && (
              <Notice tone="warn">
                {catchAllStatus.state === 'pending'
                  ? t('settings.advanced.catchAllPending', { message: catchAllStatus.message })
                  : t('settings.advanced.catchAllProblem', { message: catchAllStatus.message })}
              </Notice>
            )}
          </Section>
        </SettingsStack>
      </div>
      <SaveBar
        dirty={dirty}
        busy={busy}
        error={err}
        saved={saved}
        changed={changed.map((g) => t(`settings.groups.${g}`))}
        formId={FORM_ID}
        onReset={reset}
      />
    </div>
  );
}
