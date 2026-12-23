// Edge Functions of a project: editor, secrets, logs.

import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { api, errorText, fmtBytes, type Project } from '../../lib/api.ts';
import { formatDate, formatNumber, formatRelativeTime } from '../../i18n/format.ts';
import {
  Button,
  Card,
  CopyField,
  Dot,
  EmptyState,
  ErrorBox,
  Field,
  LoadGate,
  LogBox,
  Modal,
  Notice,
  OptionCards,
  SaveBar,
  SettingsSection,
  SettingsStack,
  Toggle,
  usePoll,
} from '../../components/ui/index.ts';
import {
  KeyValueEditor,
  kvReset,
  kvSecretRows,
  kvState,
  SECRET_RULES,
  type KvRow,
} from '../../components/KeyValueEditor.tsx';
import { CodeBlock } from '../../components/CodeBlock.tsx';

// The editor (CodeMirror) is loaded only when a function is opened.
const CodeEditor = lazy(() => import('../../components/CodeEditor.tsx'));

type Fn = {
  slug: string;
  version: number;
  entrypoint: string;
  created_at: number;
  updated_at: number;
  files: number;
  bytes: number;
};
type Status = {
  enabled: boolean;
  runtime: { state: string; status: string };
  verifyJwt: boolean;
  functions: Fn[];
  secrets: string[];
  baseUrl: string;
};
type File = { name: string; content: string };

type TemplateId = 'hello' | 'supabase' | 'webhook';

// Starter code for a new function; the label and hint come from functions:templates.<id>.
const TEMPLATES: { id: TemplateId; code: string }[] = [
  {
    id: 'hello',
    code: `// POST { "name": "Ada" }  ->  { "message": "Hello Ada!" }
Deno.serve(async (req) => {
  const { name } = await req.json().catch(() => ({ name: 'world' }));
  return Response.json({ message: \`Hello \${name}!\` });
});
`,
  },
  {
    id: 'supabase',
    code: `import { createClient } from 'npm:@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });

  // Hangar provides SUPABASE_URL and SUPABASE_ANON_KEY automatically.
  const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } },
  });
  const { data } = await supabase.auth.getUser();
  return Response.json({ user: data.user?.email ?? null }, { headers: cors });
});
`,
  },
  {
    id: 'webhook',
    code: `// Add WEBHOOK_SECRET to the secrets; the sender puts it in the x-signature header.
Deno.serve(async (req) => {
  if (req.headers.get('x-signature') !== Deno.env.get('WEBHOOK_SECRET')) {
    return new Response('unauthorized', { status: 401 });
  }
  const event = await req.json();
  console.log('webhook', event);
  return Response.json({ received: true });
});
`,
  },
];

// Environment variables every function gets from Hangar.
const BUILTIN_VARS = [
  'SUPABASE_URL',
  'SUPABASE_ANON_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_DB_URL',
  'SUPABASE_PUBLISHABLE_KEYS',
  'SUPABASE_SECRET_KEYS',
];

// "3 minutes ago" within a day, the date after that.
const ago = (ms: number) => (Date.now() - ms < 86_400_000 ? formatRelativeTime(ms) : formatDate(ms, 'date'));

// Title and text on the left, the content in a card on the right; `wide`
// (lists, logs): the title on top, the content at full width.
function Section({
  title,
  desc,
  children,
  right,
  wide = false,
}: {
  title: string;
  desc?: ReactNode;
  children: ReactNode;
  right?: ReactNode;
  wide?: boolean;
}) {
  return (
    <SettingsSection title={title} desc={desc} aside={right} wide={wide}>
      {children}
    </SettingsSection>
  );
}

export function FunctionsTab({ p }: { p: Project }) {
  const { t } = useTranslation(['functions', 'common']);
  const { data, error, reload } = usePoll(() => api<Status>(`/projects/${p.slug}/functions`), 10_000, [p.slug]);
  const [open, setOpen] = useState<{ name: string; files: File[]; isNew: boolean } | null>(null);
  const [newOpen, setNewOpen] = useState(false);

  if (!data) return <LoadGate error={error} onRetry={reload} />;
  if (open) return <Editor p={p} st={data} fn={open} onClose={() => (setOpen(null), reload())} />;
  const running = data.runtime.state === 'running';

  return (
    <SettingsStack>
      <SettingsSection
        wide
        plain
        title={t('list.title')}
        desc={t('list.desc')}
        aside={
          <Button variant="primary" onClick={() => setNewOpen(true)} disabled={p.status !== 'running'}>
            {t('list.new')}
          </Button>
        }
      >
        {data.functions.length === 0 ? (
          <EmptyState
            icon="bolt"
            title={t('list.empty')}
            description={t('list.emptyHint')}
            action={p.status === 'running' ? { label: t('list.new'), onClick: () => setNewOpen(true) } : undefined}
          />
        ) : (
          <div className="grid gap-3 sm:grid-cols-2 2xl:grid-cols-3">
            {data.functions.map((f) => (
              <button
                key={f.slug}
                onClick={async () => {
                  const full = await api<{ files: File[] }>(`/projects/${p.slug}/functions/${f.slug}`);
                  setOpen({ name: f.slug, files: full.files, isNew: false });
                }}
                className="glass group rounded-card p-4 text-left transition hover:-translate-y-0.5 hover:border-[var(--line-strong)]"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[15px] font-semibold">{f.slug}</span>
                  <span className="rounded-pill bg-surface-2 px-2 py-0.5 text-[11px] text-muted">
                    {t('list.version', { version: f.version })}
                  </span>
                </div>
                <div className="mt-3 flex items-center justify-between text-xs text-muted">
                  <span>
                    {t('list.files', { count: f.files })} · {fmtBytes(f.bytes)}
                  </span>
                  <span>{ago(f.updated_at)}</span>
                </div>
              </button>
            ))}
          </div>
        )}
      </SettingsSection>

      <Section title={t('runtime.title')} desc={t('runtime.desc')}>
        <div className="grid gap-4 sm:grid-cols-3">
          <div>
            <div className="eyebrow">{t('runtime.label')}</div>
            <div className="mt-1 flex items-center gap-2 text-sm">
              <Dot color={running ? 'var(--ok)' : 'var(--idle)'} />
              {running ? t('runtime.running') : data.enabled ? data.runtime.state : t('runtime.startsOnDeploy')}
            </div>
          </div>
          <div className="sm:col-span-2">
            <div className="eyebrow mb-1">{t('runtime.address')}</div>
            <CopyField value={`${data.baseUrl}/${t('runtime.urlPlaceholder')}`} />
          </div>
        </div>
        <JwtToggle p={p} on={data.verifyJwt} enabled={data.enabled} onChange={reload} />
      </Section>

      <Secrets p={p} names={data.secrets} onChange={reload} />
      <Logs p={p} />

      <NewFunction
        open={newOpen}
        onClose={() => setNewOpen(false)}
        taken={data.functions.map((f) => f.slug)}
        onCreate={(name, code) => {
          setNewOpen(false);
          setOpen({ name, files: [{ name: 'index.ts', content: code }], isNew: true });
        }}
      />
    </SettingsStack>
  );
}

function JwtToggle({ p, on, enabled, onChange }: { p: Project; on: boolean; enabled: boolean; onChange: () => void }) {
  const { t } = useTranslation('functions');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <div className="border-t border-line pt-4">
      <Toggle
        checked={on}
        onChange={async (v) => {
          setBusy(true);
          setErr(null);
          try {
            await api(`/projects/${p.slug}/functions-verify-jwt`, { method: 'PUT', body: { verifyJwt: v } });
            onChange();
          } catch (e) {
            setErr(errorText(e));
          } finally {
            setBusy(false);
          }
        }}
        label={busy ? t('jwt.labelBusy') : t('jwt.label')}
        hint={enabled ? t('jwt.hint') : t('jwt.hintNotDeployed')}
      />
      <ErrorBox error={err} />
    </div>
  );
}

function NewFunction({
  open,
  onClose,
  taken,
  onCreate,
}: {
  open: boolean;
  onClose: () => void;
  taken: string[];
  onCreate: (name: string, code: string) => void;
}) {
  const { t } = useTranslation(['functions', 'common']);
  const [name, setName] = useState('');
  const [tpl, setTpl] = useState<TemplateId>('hello');
  const valid = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(name) && name !== 'main' && !taken.includes(name);
  return (
    <Modal open={open} onClose={onClose} title={t('create.title')}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) onCreate(name, TEMPLATES.find((x) => x.id === tpl)!.code);
        }}
      >
        <Field
          label={t('create.name')}
          hint={
            taken.includes(name)
              ? t('create.taken')
              : t('create.nameHint', { path: `/functions/v1/${t('runtime.urlPlaceholder')}` })
          }
        >
          <input
            value={name}
            onChange={(e) => setName(e.target.value.trim())}
            placeholder="send-email"
            autoFocus
            className="font-mono"
          />
        </Field>
        <Field label={t('create.template')} group>
          <OptionCards
            label={t('create.template')}
            value={tpl}
            onChange={setTpl}
            options={TEMPLATES.map((x) => ({
              id: x.id,
              label: t(`templates.${x.id}.label`),
              hint: t(`templates.${x.id}.hint`),
            }))}
          />
        </Field>
        <div className="flex justify-end gap-2">
          <Button type="button" onClick={onClose}>
            {t('common:actions.cancel')}
          </Button>
          <Button variant="primary" type="submit" disabled={!valid}>
            {t('create.submit')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function Editor({
  p,
  st,
  fn,
  onClose,
}: {
  p: Project;
  st: Status;
  fn: { name: string; files: File[]; isNew: boolean };
  onClose: () => void;
}) {
  const { t } = useTranslation(['functions', 'common']);
  const [files, setFiles] = useState<File[]>(fn.files.length ? fn.files : [{ name: 'index.ts', content: '' }]);
  const [active, setActive] = useState(
    files.findIndex((f) => f.name === 'index.ts') >= 0 ? files.findIndex((f) => f.name === 'index.ts') : 0,
  );
  const [saved, setSaved] = useState(!fn.isNew);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // The version that went live with the last deploy, for the notice.
  const [deployed, setDeployed] = useState<number | null>(null);
  const [del, setDel] = useState(false);
  const [newFile, setNewFile] = useState('');
  const cur = files[active];

  const deploy = async () => {
    setBusy('deploy');
    setErr(null);
    setDeployed(null);
    try {
      const r = await api<{ version: number }>(`/projects/${p.slug}/functions/${fn.name}`, {
        method: 'PUT',
        body: { files, entrypoint: 'index.ts' },
      });
      setSaved(true);
      setDeployed(r.version);
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  // ⌘S deploys.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void deploy();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  const edit = (content: string) => {
    setSaved(false);
    setFiles(files.map((f, i) => (i === active ? { ...f, content } : f)));
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <button className="text-sm text-muted hover:text-strong" onClick={onClose}>
            {t('editor.back')}
          </button>
          <span className="font-mono text-xl font-semibold">{fn.name}</span>
          {!saved && (
            <span className="rounded-pill bg-[var(--warn)]/15 px-2 py-0.5 text-[11px] text-[var(--warn)]">
              {t('editor.notDeployed')}
            </span>
          )}
        </div>
        <div className="flex gap-2">
          {!fn.isNew && (
            <Button variant="ghost" onClick={() => setDel(true)}>
              {t('common:actions.delete')}
            </Button>
          )}
          <Button variant="primary" onClick={deploy} loading={busy === 'deploy'}>
            {t('editor.deploy')} {/* i18n-ignore-next-line */}
            <kbd className="ml-1 rounded-code bg-[var(--accent-ink)]/15 px-1.5 text-[10px]">⌘S</kbd>
          </Button>
        </div>
      </div>
      <ErrorBox error={err} />
      {deployed !== null && (
        <Notice tone="ok">
          <Trans
            t={t}
            i18nKey="editor.deployed"
            values={{ version: deployed, url: `${st.baseUrl}/${fn.name}` }}
            components={{ url: <span className="font-mono text-xs" /> }}
          />
        </Notice>
      )}

      <div className="grid gap-4 lg:grid-cols-[1fr_340px]">
        <Card className="overflow-hidden">
          <div className="flex items-center gap-1 overflow-x-auto border-b border-line px-2 py-1.5">
            {files.map((f, i) => (
              <button
                key={f.name}
                onClick={() => setActive(i)}
                className={`group flex items-center gap-1.5 rounded-control-sm px-3 py-1.5 font-mono text-xs transition ${i === active ? 'bg-surface-3 text-strong' : 'text-muted hover:text-strong'}`}
              >
                {f.name}
                {f.name !== 'index.ts' && (
                  <span
                    className="hidden text-muted group-hover:inline hover:text-[var(--bad)]"
                    onClick={(e) => {
                      e.stopPropagation();
                      setFiles(files.filter((_, j) => j !== i));
                      setActive(0);
                      setSaved(false);
                    }}
                  >
                    ×
                  </span>
                )}
              </button>
            ))}
            <form
              className="ml-1 flex items-center"
              onSubmit={(e) => {
                e.preventDefault();
                const n = newFile.trim();
                if (!n || files.some((f) => f.name === n) || n.includes('..')) return;
                setFiles([...files, { name: n, content: '' }]);
                setActive(files.length);
                setNewFile('');
                setSaved(false);
              }}
            >
              <input
                value={newFile}
                onChange={(e) => setNewFile(e.target.value)}
                placeholder={t('editor.newFile')}
                className="!w-44 !rounded-control-sm !py-1 !text-xs font-mono"
              />
            </form>
          </div>
          <div className="flex h-[56vh] min-h-[360px] bg-code">
            {cur && (
              <Suspense fallback={<div className="flex-1 p-4 font-mono text-xs text-muted">{t('editor.loading')}</div>}>
                <CodeEditor
                  key={cur.name}
                  file={cur.name}
                  value={cur.content}
                  onChange={edit}
                  label={`${fn.name}/${cur.name}`}
                />
              </Suspense>
            )}
          </div>
        </Card>
        <div className="space-y-4">
          <Invoke p={p} name={fn.name} url={`${st.baseUrl}/${fn.name}`} disabled={fn.isNew && !saved} />
          <Card className="space-y-2 p-4 text-xs text-muted">
            <div className="text-sm font-medium text-[var(--text)]">{t('editor.builtinVars')}</div>
            <div className="font-mono leading-relaxed">{BUILTIN_VARS.join(', ')}</div>
            <div>
              <Trans t={t} i18nKey="editor.secretsNote" components={{ code: <span className="font-mono" /> }} />
            </div>
          </Card>
        </div>
      </div>

      <Modal open={del} onClose={() => setDel(false)} title={t('common:confirm.delete', { name: fn.name })}>
        <div className="space-y-4 text-sm">
          <p className="text-muted">{t('editor.deleteBody')}</p>
          <ErrorBox error={err} />
          <div className="flex justify-end gap-2">
            <Button onClick={() => setDel(false)}>{t('common:actions.cancel')}</Button>
            <Button
              variant="danger"
              loading={busy === 'delete'}
              onClick={async () => {
                setBusy('delete');
                try {
                  await api(`/projects/${p.slug}/functions/${fn.name}`, { method: 'DELETE' });
                  onClose();
                } catch (e) {
                  setErr(errorText(e));
                } finally {
                  setBusy(null);
                }
              }}
            >
              {t('common:actions.delete')}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

const isJson = (t: string) => {
  try {
    JSON.parse(t);
    return /^\s*[[{]/.test(t);
  } catch {
    return false;
  }
};
const pretty = (t: string) => (isJson(t) ? JSON.stringify(JSON.parse(t), null, 2) : t);
// The same call from a terminal; the anon key is on the project's General page.
const curl = (method: string, url: string, body: string) => {
  const data =
    method === 'GET'
      ? ''
      : ` \\\n  -H 'Content-Type: application/json' \\\n  -d '${(isJson(body) ? JSON.stringify(JSON.parse(body)) : body).replace(/'/g, `'\\''`)}'`;
  return `curl -X ${method} '${url}' \\\n  -H "Authorization: Bearer $SUPABASE_ANON_KEY"${data}`;
};

function Invoke({ p, name, url, disabled }: { p: Project; name: string; url: string; disabled: boolean }) {
  const { t } = useTranslation('functions');
  const [method, setMethod] = useState('POST');
  const [body, setBody] = useState('{\n  "name": "Hangar"\n}');
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<{ status: number; ms: number; body: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  return (
    <Card className="space-y-3 p-4">
      <div className="flex items-center justify-between">
        <div className="text-sm font-medium">{t('invoke.title')}</div>
        <select
          value={method}
          onChange={(e) => setMethod(e.target.value)}
          className="!w-24 !rounded-control-sm !py-1 text-xs"
        >
          {['POST', 'GET', 'PUT', 'PATCH', 'DELETE'].map((m) => (
            <option key={m}>{m}</option>
          ))}
        </select>
      </div>
      {method !== 'GET' && (
        <textarea
          value={body}
          onChange={(e) => setBody(e.target.value)}
          className="h-28 font-mono !text-xs"
          spellCheck={false}
        />
      )}
      <Button
        className="w-full"
        disabled={disabled}
        loading={busy}
        onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            setRes(
              await api(`/projects/${p.slug}/functions/${name}/invoke`, { method: 'POST', body: { method, body } }),
            );
          } catch (e) {
            setErr(errorText(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        {disabled ? t('invoke.deployFirst') : t('invoke.run')}
      </Button>
      <ErrorBox error={err} />
      {res && (
        <div className="space-y-1.5">
          <div className="flex items-center gap-2 text-xs">
            <Dot color={res.status < 300 ? 'var(--ok)' : res.status < 500 ? 'var(--warn)' : 'var(--bad)'} size={6} />
            <span className="font-medium">{res.status}</span>
            <span className="text-muted">
              {formatNumber(res.ms, { style: 'unit', unit: 'millisecond', unitDisplay: 'short' })}
            </span>
          </div>
          <CodeBlock
            lang={isJson(res.body) ? 'json' : 'text'}
            wrap
            maxHeight="14rem"
            code={pretty(res.body) || t('invoke.emptyBody')}
            copy={!!res.body}
          />
        </div>
      )}
      <p className="text-[11px] text-muted">{t('invoke.note')}</p>
      <CodeBlock lang="bash" title="curl" code={curl(method, url, body)} />
    </Card>
  );
}

function Secrets({ p, names, onChange }: { p: Project; names: string[]; onChange: () => void }) {
  const { t } = useTranslation('functions');
  const [rows, setRows] = useState<KvRow[]>(() => kvSecretRows(names));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const st = kvState(rows, SECRET_RULES);
  // The list follows the server (poll, another tab) while nothing is being edited.
  const namesKey = names.join('\n');
  useEffect(() => {
    if (!st.dirty) setRows(kvSecretRows(names));
  }, [namesKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = async () => {
    if (!st.valid) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ names: string[] }>(`/projects/${p.slug}/functions-secrets`, {
        method: 'PUT',
        body: { set: st.set, unset: st.unset },
      });
      setRows(kvSecretRows(r.names ?? names));
      setSaved(t('secrets.saved'));
      onChange();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title={t('secrets.title')} desc={t('secrets.desc')}>
      <KeyValueEditor
        rows={rows}
        onChange={(r) => {
          setSaved(null);
          setErr(null);
          setRows(r);
        }}
        rules={SECRET_RULES}
        noun={t('secrets.noun')}
        namePlaceholder="STRIPE_SECRET_KEY"
        disabled={busy}
        emptyHint={t('secrets.emptyHint')}
      />
      <SaveBar
        dirty={st.dirty}
        busy={busy}
        error={err ?? (st.valid ? null : t('secrets.invalid'))}
        saved={saved}
        changed={st.changed}
        onSave={save}
        saveDisabled={!st.valid}
        onReset={() => {
          setErr(null);
          setRows(kvReset(rows));
        }}
      />
    </Section>
  );
}

function Logs({ p }: { p: Project }) {
  const { t } = useTranslation(['functions', 'common']);
  const [open, setOpen] = useState(false);
  const { data } = usePoll(
    () =>
      open ? api<{ text: string }>(`/projects/${p.slug}/functions-logs?lines=300`) : Promise.resolve({ text: '' }),
    open ? 5000 : 0,
    [open],
  );
  return (
    <Section
      wide
      title={t('common:fields.logs')}
      desc={t('logs.desc')}
      right={
        <Button onClick={() => setOpen(!open)}>{open ? t('common:actions.close') : t('common:actions.show')}</Button>
      }
    >
      {open && <LogBox className="max-h-[50vh]">{data?.text || t('logs.empty')}</LogBox>}
    </Section>
  );
}
