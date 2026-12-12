// i18n-pending: functions — strings here are not translated yet; translate them, then delete this line.
import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { api, fmtBytes, type Project } from '../api.ts';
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
} from '../ui.tsx';
import { KeyValueEditor, kvReset, kvSecretRows, kvState, SECRET_RULES, type KvRow } from '../KeyValueEditor.tsx';
import { CodeBlock } from '../CodeBlock.tsx';

// The editor (CodeMirror) is loaded only when a function is opened.
const CodeEditor = lazy(() => import('../CodeEditor.tsx'));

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

const TEMPLATES: { id: string; label: string; hint: string; code: string }[] = [
  {
    id: 'hello',
    label: 'Merhaba dünya',
    hint: 'JSON alır, JSON döner.',
    code: `// POST { "name": "Ada" }  ->  { "message": "Merhaba Ada!" }
Deno.serve(async (req) => {
  const { name } = await req.json().catch(() => ({ name: 'dünya' }));
  return Response.json({ message: \`Merhaba \${name}!\` });
});
`,
  },
  {
    id: 'supabase',
    label: 'Supabase istemcisiyle',
    hint: 'Giriş yapan kullanıcıyı okur. Tarayıcıdan çağrılabilir.',
    code: `import { createClient } from 'npm:@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });

  // SUPABASE_URL ve SUPABASE_ANON_KEY Hangar tarafından otomatik verilir.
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
    label: 'Webhook',
    hint: 'Gelen isteği imzayla doğrular. JWT doğrulaması kapalı olmalı.',
    code: `// Secret'lardan WEBHOOK_SECRET'ı ekle; gönderen x-signature başlığına koysun.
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

const ago = (ms: number) => {
  const s = Math.max(1, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s} sn önce`;
  if (s < 3600) return `${Math.round(s / 60)} dk önce`;
  if (s < 86400) return `${Math.round(s / 3600)} saat önce`;
  return new Date(ms).toLocaleDateString('tr-TR');
};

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
        title="Edge Functions"
        desc="TypeScript fonksiyonları. Kod ve çağrı şekli supabase.com ile aynı."
        aside={
          <Button variant="primary" onClick={() => setNewOpen(true)} disabled={p.status !== 'running'}>
            + Yeni fonksiyon
          </Button>
        }
      >
        {data.functions.length === 0 ? (
          <EmptyState
            icon="bolt"
            title="Henüz fonksiyon yok"
            description="Hazır bir şablonla başla."
            action={p.status === 'running' ? { label: '+ Yeni fonksiyon', onClick: () => setNewOpen(true) } : undefined}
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
                  <span className="rounded-pill bg-surface-2 px-2 py-0.5 text-[11px] text-muted">v{f.version}</span>
                </div>
                <div className="mt-3 flex items-center justify-between text-xs text-muted">
                  <span>
                    {f.files} dosya · {fmtBytes(f.bytes)}
                  </span>
                  <span>{ago(f.updated_at)}</span>
                </div>
              </button>
            ))}
          </div>
        )}
      </SettingsSection>

      <Section title="Çalışma ortamı" desc="Fonksiyonların ortak adresi ve istek doğrulaması.">
        <div className="grid gap-4 sm:grid-cols-3">
          <div>
            <div className="eyebrow">Çalışma ortamı</div>
            <div className="mt-1 flex items-center gap-2 text-sm">
              <Dot color={running ? 'var(--ok)' : 'var(--idle)'} />
              {running ? 'Çalışıyor' : data.enabled ? data.runtime.state : 'İlk deploy ile başlar'}
            </div>
          </div>
          <div className="sm:col-span-2">
            <div className="eyebrow mb-1">Adres</div>
            <CopyField value={`${data.baseUrl}/<fonksiyon-adı>`} />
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
            setErr((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
        label={`JWT doğrulaması${busy ? '…' : ''}`}
        hint={
          enabled
            ? 'Her çağrıda geçerli bir anahtar ya da oturum gerekir. Webhook gibi dış çağrılar için kapat. Tüm fonksiyonlar için geçerlidir.'
            : 'İlk deploy ile açılır. Tüm fonksiyonlar için geçerlidir.'
        }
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
  const [name, setName] = useState('');
  const [tpl, setTpl] = useState('hello');
  const valid = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(name) && name !== 'main' && !taken.includes(name);
  return (
    <Modal open={open} onClose={onClose} title="Yeni Edge Function">
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) onCreate(name, TEMPLATES.find((t) => t.id === tpl)!.code);
        }}
      >
        <Field
          label="Ad"
          hint={taken.includes(name) ? 'Bu adla bir fonksiyon var.' : 'Harf, rakam, - ve _. Adres: /functions/v1/<ad>'}
        >
          <input
            value={name}
            onChange={(e) => setName(e.target.value.trim())}
            placeholder="send-email"
            autoFocus
            className="font-mono"
          />
        </Field>
        <Field label="Şablon" group>
          <OptionCards
            label="Şablon"
            value={tpl}
            onChange={setTpl}
            options={TEMPLATES.map((t) => ({ id: t.id, label: t.label, hint: t.hint }))}
          />
        </Field>
        <div className="flex justify-end gap-2">
          <Button type="button" onClick={onClose}>
            Vazgeç
          </Button>
          <Button variant="primary" type="submit" disabled={!valid}>
            Düzenleyicide aç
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
  const [files, setFiles] = useState<File[]>(fn.files.length ? fn.files : [{ name: 'index.ts', content: '' }]);
  const [active, setActive] = useState(
    files.findIndex((f) => f.name === 'index.ts') >= 0 ? files.findIndex((f) => f.name === 'index.ts') : 0,
  );
  const [saved, setSaved] = useState(!fn.isNew);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [del, setDel] = useState(false);
  const [newFile, setNewFile] = useState('');
  const cur = files[active];

  const deploy = async () => {
    setBusy('deploy');
    setErr(null);
    setMsg(null);
    try {
      const r = await api<{ version: number }>(`/projects/${p.slug}/functions/${fn.name}`, {
        method: 'PUT',
        body: { files, entrypoint: 'index.ts' },
      });
      setSaved(true);
      setMsg(`v${r.version} yayında.`);
    } catch (e) {
      setErr((e as Error).message);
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
            ← Fonksiyonlar
          </button>
          <span className="font-mono text-xl font-semibold">{fn.name}</span>
          {!saved && (
            <span className="rounded-pill bg-[var(--warn)]/15 px-2 py-0.5 text-[11px] text-[var(--warn)]">
              deploy edilmedi
            </span>
          )}
        </div>
        <div className="flex gap-2">
          {!fn.isNew && (
            <Button variant="ghost" onClick={() => setDel(true)}>
              Sil
            </Button>
          )}
          <Button variant="primary" onClick={deploy} loading={busy === 'deploy'}>
            Deploy <kbd className="ml-1 rounded-code bg-[var(--accent-ink)]/15 px-1.5 text-[10px]">⌘S</kbd>
          </Button>
        </div>
      </div>
      <ErrorBox error={err} />
      {msg && (
        <Notice tone="ok">
          {msg} Adres:{' '}
          <span className="font-mono text-xs">
            {st.baseUrl}/{fn.name}
          </span>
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
                placeholder="+ dosya (ör. lib/util.ts)"
                className="!w-44 !rounded-control-sm !py-1 !text-xs font-mono"
              />
            </form>
          </div>
          <div className="flex h-[56vh] min-h-[360px] bg-code">
            {cur && (
              <Suspense fallback={<div className="flex-1 p-4 font-mono text-xs text-muted">Editör yükleniyor…</div>}>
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
            <div className="text-sm font-medium text-[var(--text)]">Hazır değişkenler</div>
            <div className="font-mono leading-relaxed">
              SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_DB_URL, SUPABASE_PUBLISHABLE_KEYS,
              SUPABASE_SECRET_KEYS
            </div>
            <div>
              Kendi secret'ların da <span className="font-mono">Deno.env.get('AD')</span> ile okunur. npm: ve jsr:
              paketleri doğrudan import edilebilir.
            </div>
          </Card>
        </div>
      </div>

      <Modal open={del} onClose={() => setDel(false)} title={`“${fn.name}” silinsin mi?`}>
        <div className="space-y-4 text-sm">
          <p className="text-muted">Kod silinir, adres 404 döner. Eski sürümler yedeklerde kalır.</p>
          <ErrorBox error={err} />
          <div className="flex justify-end gap-2">
            <Button onClick={() => setDel(false)}>Vazgeç</Button>
            <Button
              variant="danger"
              loading={busy === 'delete'}
              onClick={async () => {
                setBusy('delete');
                try {
                  await api(`/projects/${p.slug}/functions/${fn.name}`, { method: 'DELETE' });
                  onClose();
                } catch (e) {
                  setErr((e as Error).message);
                } finally {
                  setBusy(null);
                }
              }}
            >
              Sil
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
// The same call from a terminal; the anon key is on the project's Genel page.
const curl = (method: string, url: string, body: string) => {
  const data =
    method === 'GET'
      ? ''
      : ` \\\n  -H 'Content-Type: application/json' \\\n  -d '${(isJson(body) ? JSON.stringify(JSON.parse(body)) : body).replace(/'/g, `'\\''`)}'`;
  return `curl -X ${method} '${url}' \\\n  -H "Authorization: Bearer $SUPABASE_ANON_KEY"${data}`;
};

function Invoke({ p, name, url, disabled }: { p: Project; name: string; url: string; disabled: boolean }) {
  const [method, setMethod] = useState('POST');
  const [body, setBody] = useState('{\n  "name": "Hangar"\n}');
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<{ status: number; ms: number; body: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  return (
    <Card className="space-y-3 p-4">
      <div className="flex items-center justify-between">
        <div className="text-sm font-medium">Test et</div>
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
            setErr((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        {disabled ? 'Önce deploy et' : 'Çalıştır'}
      </Button>
      <ErrorBox error={err} />
      {res && (
        <div className="space-y-1.5">
          <div className="flex items-center gap-2 text-xs">
            <Dot color={res.status < 300 ? 'var(--ok)' : res.status < 500 ? 'var(--warn)' : 'var(--bad)'} size={6} />
            <span className="font-medium">{res.status}</span>
            <span className="text-muted">{res.ms} ms</span>
          </div>
          <CodeBlock
            lang={isJson(res.body) ? 'json' : 'text'}
            wrap
            maxHeight="14rem"
            code={pretty(res.body) || '(boş)'}
            copy={!!res.body}
          />
        </div>
      )}
      <p className="text-[11px] text-muted">Anon anahtarla, tarayıcıdan gelen bir istek gibi çağrılır.</p>
      <CodeBlock lang="bash" title="curl" code={curl(method, url, body)} />
    </Card>
  );
}

function Secrets({ p, names, onChange }: { p: Project; names: string[]; onChange: () => void }) {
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
      setSaved('Kaydedildi. Fonksiyonlar yeni değerleri kullanıyor.');
      onChange();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title="Secret'lar" desc="Fonksiyonlara ortam değişkeni olarak verilir; Deno.env.get('AD') ile okunur.">
      <KeyValueEditor
        rows={rows}
        onChange={(r) => {
          setSaved(null);
          setErr(null);
          setRows(r);
        }}
        rules={SECRET_RULES}
        noun="secret"
        namePlaceholder="STRIPE_SECRET_KEY"
        disabled={busy}
        emptyHint="API anahtarları ve webhook imzaları gibi değerler için."
      />
      <SaveBar
        dirty={st.dirty}
        busy={busy}
        error={err ?? (st.valid ? null : 'Kaydetmeden önce işaretli satırları düzelt.')}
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
      title="Loglar"
      desc="Fonksiyon çıktıları ve istekler."

      right={<Button onClick={() => setOpen(!open)}>{open ? 'Kapat' : 'Göster'}</Button>}
    >
      {open && <LogBox className="max-h-[50vh]">{data?.text || 'Log yok.'}</LogBox>}
    </Section>
  );
}
