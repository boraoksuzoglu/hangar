// The e-mails a project's Auth sends: a list, and one e-mail's subject and
// HTML with a preview. The texts, defaults and checks are the agent's.
import { lazy, Suspense, useEffect, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { Link, useParams } from 'react-router';
import { api, errorText } from '../../lib/api.ts';
import { Segmented } from '../../components/Segmented.tsx';
import {
  ask,
  Button,
  chipClass,
  ErrorBox,
  Field,
  LoadGate,
  Notice,
  SaveBar,
  SettingsSection,
  SettingsStack,
  Switch,
} from '../../components/ui/index.ts';

const CodeEditor = lazy(() => import('../../components/CodeEditor.tsx'));

type MailType =
  | 'confirmation'
  | 'invite'
  | 'magic_link'
  | 'email_change'
  | 'recovery'
  | 'reauthentication'
  | 'password_changed'
  | 'email_changed'
  | 'phone_changed'
  | 'identity_linked'
  | 'identity_unlinked'
  | 'mfa_factor_enrolled'
  | 'mfa_factor_unenrolled';
type Template = {
  type: MailType;
  security: boolean;
  enabled?: boolean;
  customized: boolean;
  subject: string;
  body: string;
  default_subject: string;
  default_body: string;
  variables: string[];
};
type Change = { subject?: string; body?: string; enabled?: boolean };

export function EmailTemplates({ slug }: { slug: string }) {
  const { type } = useParams();
  const [list, setList] = useState<Template[] | null>(null);
  const [noSmtp, setNoSmtp] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    api<{ templates: Template[] }>(`/projects/${slug}/mail-templates`)
      .then((r) => {
        setList(r.templates);
        setError(null);
      })
      .catch((e) => setError(errorText(e)));
    api<{ settings: Record<string, string | boolean> }>(`/projects/${slug}/settings`)
      // The host a new project starts with: no such server runs.
      .then((r) => setNoSmtp(!r.settings.SMTP_HOST || r.settings.SMTP_HOST === 'supabase-mail'))
      .catch(() => {});
  }, [slug, attempt]);

  if (!list) return <LoadGate error={error} onRetry={() => (setError(null), setAttempt((n) => n + 1))} />;
  const save = async (templates: Record<string, Change>) => {
    const r = await api<{ templates: Template[] }>(`/projects/${slug}/mail-templates`, {
      method: 'PUT',
      body: { templates },
    });
    setList(r.templates);
  };
  return type ? (
    <Editor key={type} slug={slug} template={list.find((x) => x.type === type)} save={save} />
  ) : (
    <List slug={slug} list={list} noSmtp={noSmtp} save={save} />
  );
}

type Save = (templates: Record<string, Change>) => Promise<void>;

/** Saving, its error and the "saved" text, the same for the list and one e-mail. */
function useSave(save: Save) {
  const { t } = useTranslation('projects');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const run = async (templates: Record<string, Change>, done: () => void) => {
    setBusy(true);
    setError(null);
    setSaved(null);
    try {
      await save(templates);
      done();
      setSaved(t('emails.saved'));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, saved, run, clear: () => setError(null) };
}

function List({ slug, list, noSmtp, save }: { slug: string; list: Template[]; noSmtp: boolean; save: Save }) {
  const { t } = useTranslation('projects');
  const [draft, setDraft] = useState<Partial<Record<MailType, boolean>>>({});
  const s = useSave(save);
  const rows = (items: Template[]) => (
    <div className="-my-2 divide-y divide-[var(--line)]">
      {items.map((x) => {
        const name = t(`emails.types.${x.type}.name`);
        return (
          <div key={x.type} className="flex items-center gap-3 py-1">
            <Link
              to={`/projects/${slug}/emails/${x.type}`}
              className="-mx-3 flex min-w-0 flex-1 items-center gap-3 rounded-row px-3 py-2.5 transition hover:bg-surface-2"
            >
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium">{name}</span>
                <span className="block text-xs text-muted">{t(`emails.types.${x.type}.desc`)}</span>
              </span>
              {x.customized && (
                <span className="shrink-0 rounded-pill bg-surface-3 px-2 py-0.5 text-[11px] text-muted">
                  {t('emails.customized')}
                </span>
              )}
              <span className="text-muted" aria-hidden>
                ›
              </span>
            </Link>
            {x.security && (
              <Switch
                label={t('emails.send', { name })}
                checked={draft[x.type] ?? !!x.enabled}
                onChange={(on) =>
                  setDraft((d) => {
                    const { [x.type]: _, ...rest } = d;
                    return on === !!x.enabled ? rest : { ...rest, [x.type]: on };
                  })
                }
              />
            )}
          </div>
        );
      })}
    </div>
  );
  return (
    <>
      <SettingsStack>
        {noSmtp && (
          <Notice tone="warn">
            <Trans
              t={t}
              i18nKey="emails.noSmtp"
              components={{ link: <Link className="font-medium underline" to={`/projects/${slug}/auth`} /> }}
            />
          </Notice>
        )}
        <SettingsSection title={t('emails.signin.title')} desc={t('emails.signin.desc')}>
          {rows(list.filter((x) => !x.security))}
        </SettingsSection>
        <SettingsSection title={t('emails.security.title')} desc={t('emails.security.desc')}>
          {rows(list.filter((x) => x.security))}
        </SettingsSection>
      </SettingsStack>
      <SaveBar
        dirty={Object.keys(draft).length > 0}
        busy={s.busy}
        error={s.error}
        saved={s.saved}
        changed={(Object.keys(draft) as MailType[]).map((x) => t(`emails.types.${x}.name`))}
        onSave={() =>
          s.run(Object.fromEntries(Object.entries(draft).map(([k, enabled]) => [k, { enabled }])), () =>
            setDraft((d) => Object.fromEntries(Object.entries(d).filter(([k, v]) => v !== draft[k as MailType]))),
          )
        }
        onReset={() => {
          setDraft({});
          s.clear();
        }}
      />
    </>
  );
}

function Editor({ slug, template, save }: { slug: string; template: Template | undefined; save: Save }) {
  const { t } = useTranslation(['projects', 'common']);
  const [draft, setDraft] = useState<{ subject?: string; body?: string }>({});
  const [view, setView] = useState<'edit' | 'preview'>('edit');
  const [copied, setCopied] = useState('');
  const s = useSave(save);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(''), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  const back = (
    <Link to={`/projects/${slug}/emails`} className="text-sm text-muted hover:text-strong">
      {t('emails.back')}
    </Link>
  );
  if (!template)
    return (
      <div className="space-y-4">
        {back}
        <ErrorBox error={t('emails.unknown')} />
      </div>
    );
  const name = t(`emails.types.${template.type}.name`);
  const subject = draft.subject ?? template.subject;
  const body = draft.body ?? template.body;
  const set = (k: 'subject' | 'body', v: string) =>
    setDraft((d) => {
      const { [k]: _, ...rest } = d;
      return v === template[k] ? rest : { ...rest, [k]: v };
    });
  const isDefault = subject === template.default_subject && body === template.default_body;
  const reset = async () => {
    if (!(await ask({ title: t('emails.resetTitle'), body: t('emails.resetBody'), confirm: t('emails.reset') })))
      return;
    set('subject', template.default_subject);
    set('body', template.default_body);
  };
  return (
    <>
      <div className="space-y-4">
        {back}
        <SettingsSection
          wide
          title={name}
          desc={t(`emails.types.${template.type}.desc`)}
          aside={
            <Button variant="ghost" onClick={reset} disabled={isDefault}>
              {t('emails.reset')}
            </Button>
          }
        >
          <Field label={t('emails.subject')}>
            <input value={subject} maxLength={300} onChange={(e) => set('subject', e.target.value)} />
          </Field>
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-medium">{t('emails.body')}</span>
              <Segmented
                size="sm"
                label={t('emails.view')}
                value={view}
                onChange={setView}
                options={[
                  { id: 'edit', label: t('emails.edit') },
                  { id: 'preview', label: t('emails.preview') },
                ]}
              />
            </div>
            <div className="flex h-[44vh] min-h-[300px] overflow-hidden rounded-inner border border-line bg-code">
              {view === 'edit' ? (
                <Suspense fallback={<div className="p-4 font-mono text-xs text-muted">{t('common:loading')}</div>}>
                  <CodeEditor
                    file={`${template.type}.html`}
                    value={body}
                    onChange={(v) => set('body', v)}
                    label={t('emails.body')}
                  />
                </Suspense>
              ) : (
                // No scripts, no forms, no access to the panel.
                <iframe title={t('emails.preview')} sandbox="" srcDoc={preview(body)} className="h-full w-full" />
              )}
            </div>
            {view === 'preview' && (
              <div className="text-xs text-muted">
                <Trans
                  t={t}
                  i18nKey="emails.previewHint"
                  values={{ block: '{{ if }}' }}
                  components={{ code: <code /> }}
                />
              </div>
            )}
          </div>
          <div className="space-y-2">
            <div className="text-xs text-muted">{t('emails.variables')}</div>
            <div className="flex flex-wrap gap-1.5">
              {template.variables.map((v) => {
                const text = `{{ .${v} }}`;
                return (
                  <button
                    key={v}
                    type="button"
                    className={`${chipClass(copied === v)} font-mono`}
                    onClick={() => navigator.clipboard.writeText(text).then(() => setCopied(v))}
                  >
                    {copied === v ? t('emails.copied') : text}
                  </button>
                );
              })}
            </div>
          </div>
        </SettingsSection>
      </div>
      <SaveBar
        dirty={Object.keys(draft).length > 0}
        busy={s.busy}
        error={s.error}
        saved={s.saved}
        changed={(['subject', 'body'] as const).filter((k) => k in draft).map((k) => t(`emails.${k}`))}
        // What was typed while it was saving stays.
        onSave={() =>
          s.run({ [template.type]: draft }, () =>
            setDraft((d) =>
              Object.fromEntries(Object.entries(d).filter(([k, v]) => v !== draft[k as 'subject' | 'body'])),
            ),
          )
        }
        onReset={() => {
          setDraft({});
          s.clear();
        }}
      />
    </>
  );
}

const SAMPLE: Record<string, string> = {
  ConfirmationURL: 'https://example.com/confirm',
  Token: '123456',
  TokenHash: 'example',
  SiteURL: 'https://example.com',
  RedirectTo: 'https://example.com/welcome',
  Email: 'user@example.com',
  NewEmail: 'new@example.com',
  OldEmail: 'old@example.com',
  SendingTo: 'new@example.com',
  Phone: '+15555550100',
  OldPhone: '+15555550199',
  Provider: 'google',
  FactorType: 'totp',
};

/** The body with sample values; other template actions are left out. Mail clients show a light page. */
function preview(body: string) {
  const html = body
    .replace(/\{\{-?\s*\.(\w+)\s*-?\}\}/g, (_, k: string) => SAMPLE[k] ?? k)
    .replace(/\{\{-?\s*\.Data\.(\w+)\s*-?\}\}/g, (_, k: string) => `[${k}]`)
    .replace(/\{\{[\s\S]*?\}\}/g, '');
  return `<!doctype html><meta charset="utf-8"><style>html{background:#fff;color:#111;font:15px/1.5 sans-serif}body{margin:20px}</style>${html}`;
}
