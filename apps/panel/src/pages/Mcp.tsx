// i18n-pending: settings-ai — strings here are not translated yet; translate them, then delete this line.
// Ayarlar → AI: connect an AI tool to Hangar's MCP server, and the tokens it
// uses. The server speaks Streamable HTTP at <panel>/mcp and takes a static
// "Authorization: Bearer hgr_…" header (no OAuth), so every client below is
// set up with that header. The snippets follow each client's own docs (as of
// December 2026):
//   Claude Code   code.claude.com/docs/en/mcp
//   Claude        claude.com/docs/connectors/custom/remote-mcp (request headers)
//                 github.com/geelen/mcp-remote (local bridge for Claude Desktop)
//   Grok Build (Cursor until 30 Nov 2026)  cursor.com/docs/context/mcp, docs.x.ai/build/features/mcp-servers
//   VS Code       code.visualstudio.com/docs/agents/reference/mcp-configuration
//   Devin Desktop (Windsurf until June 2026)  docs.devin.ai/windsurf/plugins/cascade/mcp, devin.ai/blog/windsurf-is-now-devin-desktop
//   Codex         learn.chatgpt.com/docs/extend/mcp, …/config-file/config-reference
//   Gemini CLI    geminicli.com/docs/tools/mcp-server; Antigravity antigravity.google/docs/mcp
// A token is shown only once, right after it is created; until the page is
// left it is filled into the snippets, otherwise they carry <TOKEN>.
import { useState, type FormEvent, type ReactNode } from 'react';
import { api, type Project } from '../api.ts';
import { BrandLogo } from '../brands.tsx';
import { CodeBlock } from '../CodeBlock.tsx';
import {
  Button,
  Card,
  CopyField,
  EmptyState,
  ErrorBox,
  Field,
  LoadGate,
  Modal,
  Notice,
  OptionCards,
  SettingsSection,
  SettingsStack,
  Toggle,
  usePoll,
  type OptionCard,
} from '../ui.tsx';

type Token = {
  id: number;
  name: string;
  projectSlug: string | null;
  readOnly: boolean;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  expired: boolean;
  noDestructive: boolean;
};

type ClientId = 'claude-code' | 'claude' | 'cursor' | 'vscode' | 'windsurf' | 'codex' | 'gemini' | 'other';
type Ctx = { url: string; token: string };

const PLACEHOLDER = '<TOKEN>';
const SAVED = 'hangar.mcp.client';

// Logos without a Simple Icons entry: a small glyph in the text colour.
const Glyph = ({ d }: { d: string }) => (
  <svg
    width="18"
    height="18"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden
  >
    <path d={d} />
  </svg>
);
const ICONS: Record<ClientId, ReactNode> = {
  'claude-code': <BrandLogo id="claude" />,
  claude: <BrandLogo id="claude" />,
  cursor: <BrandLogo id="cursor" />,
  vscode: <Glyph d="M8 7l-5 5 5 5M16 7l5 5-5 5M13.5 4l-3 16" />,
  windsurf: <Glyph d="M3 5h18v11H3zM8 20h8M12 16v4" />,
  codex: <Glyph d="M4 6l5 5-5 5M12 18h8" />,
  gemini: <BrandLogo id="gemini" />,
  other: (
    <Glyph d="M8 4H7a2 2 0 0 0-2 2v4a2 2 0 0 1-2 2 2 2 0 0 1 2 2v4a2 2 0 0 0 2 2h1M16 4h1a2 2 0 0 1 2 2v4a2 2 0 0 0 2 2 2 2 0 0 0-2 2v4a2 2 0 0 1-2 2h-1" />
  ),
};

const CLIENTS: { id: ClientId; label: string; hint: string }[] = [
  { id: 'claude-code', label: 'Claude Code', hint: 'Terminal' },
  { id: 'claude', label: 'Claude', hint: 'Web, masaüstü, mobil' },
  { id: 'cursor', label: 'Grok Build', hint: 'Eski adı Cursor' },
  { id: 'vscode', label: 'VS Code', hint: 'GitHub Copilot' },
  { id: 'windsurf', label: 'Devin Desktop', hint: 'Eski adı Windsurf' },
  { id: 'codex', label: 'Codex', hint: 'OpenAI' },
  { id: 'gemini', label: 'Gemini', hint: 'Antigravity, Gemini CLI' },
  { id: 'other', label: 'Diğer', hint: 'Her MCP istemcisi' },
];

const json = (x: unknown) => JSON.stringify(x, null, 2);

function Steps({ children }: { children: ReactNode }) {
  return <ol className="space-y-5 [counter-reset:step]">{children}</ol>;
}

function Step({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <li className="grid grid-cols-[1.5rem_minmax(0,1fr)] gap-x-3 [counter-increment:step]">
      <span
        aria-hidden
        className="mt-px grid h-6 w-6 place-items-center rounded-full border border-line bg-surface-2 text-xs font-semibold text-muted before:content-[counter(step)]"
      />
      <div className="min-w-0 pt-0.5 text-sm leading-relaxed">{title}</div>
      {/* On a phone the code takes the full width, under the number too. */}
      {children && <div className="col-span-2 mt-2.5 min-w-0 space-y-2.5 sm:col-span-1 sm:col-start-2">{children}</div>}
    </li>
  );
}

/** A second way to set the same client up, under the main steps. */
function Alt({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-2.5 border-t border-line pt-5">
      <div className="text-sm font-medium">{title}</div>
      {children}
    </div>
  );
}

const C = ({ children }: { children: ReactNode }) => (
  <code className="rounded-code bg-surface-3 px-1 py-px font-mono text-[0.9em]">{children}</code>
);
const Hint = ({ children }: { children: ReactNode }) => (
  <p className="text-xs leading-relaxed text-muted">{children}</p>
);

function Setup({ client, ctx }: { client: ClientId; ctx: Ctx }) {
  const { url, token } = ctx;
  const bearer = `Bearer ${token}`;
  const remote = { url, headers: { Authorization: bearer } };

  switch (client) {
    case 'claude-code':
      return (
        <>
          <Steps>
            <Step title="Terminalde çalıştır. Hangar tüm projelerinde açılır.">
              <CodeBlock
                lang="bash"
                wrap
                code={`claude mcp add --transport http --scope user hangar ${url} --header "Authorization: ${bearer}"`}
              />
            </Step>
            <Step
              title={
                <>
                  Claude Code'da <C>/mcp</C> yaz: hangar bağlı görünür.
                </>
              }
            />
          </Steps>
          <Alt title="Ekiple paylaşılan proje ayarı">
            <Hint>
              Projenin kökündeki <C>.mcp.json</C> Git'e girer: token'ı yazma, herkes kendi <C>HANGAR_TOKEN</C> ortam
              değişkenini tanımlasın.
            </Hint>
            <CodeBlock
              lang="json"
              title=".mcp.json"
              code={json({
                mcpServers: { hangar: { type: 'http', url, headers: { Authorization: 'Bearer ${HANGAR_TOKEN}' } } },
              })}
            />
          </Alt>
        </>
      );
    case 'claude': {
      const u = new URL(url);
      const unreachable =
        u.protocol !== 'https:' ||
        (u.port !== '' && u.port !== '443') ||
        /^(localhost|127\.|10\.|192\.168\.|\[)/.test(u.hostname);
      return (
        <>
          {unreachable && (
            <Notice tone="warn">
              Claude bu adrese Anthropic'in bulutundan bağlanır: adres internetten HTTPS ve 443 portuyla açık olmalı.{' '}
              {u.host} böyle görünmüyor; aşağıdaki yerel köprüyü kullan.
            </Notice>
          )}
          <Steps>
            <Step
              title={
                <>
                  claude.ai'de <b>Customize → Connectors → Add → Add custom connector</b>. Team ve Enterprise'da bunu
                  organizasyon sahibi <b>Organization settings → Connectors</b> altından ekler.
                </>
              }
            />
            <Step title="Adres olarak gir:">
              <CopyField value={url} />
            </Step>
            <Step
              title={
                <>
                  Giriş yöntemi olarak <b>API key</b> seç, <b>Send as</b> için <b>Authorization: Bearer</b>. Anahtar:
                </>
              }
            >
              <CopyField value={token} />
              <Hint>
                Pencerede bunun yerine <b>Request headers</b> varsa: ad <C>authorization</C>, değer <C>{bearer}</C>.
              </Hint>
            </Step>
            <Step
              title={
                <>
                  <b>Add</b>, sonra <b>Connect</b>. Bağlayıcı claude.ai, Claude Desktop ve mobil uygulamalarda birlikte
                  çalışır.
                </>
              }
            />
          </Steps>
          <Alt title="Claude Desktop, yerel köprüyle">
            <Hint>
              Panel internetten açık değilse. Node.js gerekir. Dosya: macOS'ta{' '}
              <C>~/Library/Application Support/Claude/</C>, Windows'ta <C>%APPDATA%\Claude\</C>. Kaydedip Claude
              Desktop'ı yeniden başlat.
            </Hint>
            <CodeBlock
              lang="json"
              title="claude_desktop_config.json"
              code={json({
                mcpServers: {
                  hangar: {
                    command: 'npx',
                    args: ['-y', 'mcp-remote', url, '--header', 'Authorization:${AUTH_HEADER}', '--no-oauth'],
                    env: { AUTH_HEADER: bearer },
                  },
                },
              })}
            />
          </Alt>
        </>
      );
    }
    case 'cursor':
      return (
        <Steps>
          <Step
            title={
              <>
                <C>~/.cursor/mcp.json</C> dosyasına ekle; tüm projelerde açılır. Tek proje için projedeki{' '}
                <C>.cursor/mcp.json</C>.
              </>
            }
          >
            <CodeBlock lang="json" title="~/.cursor/mcp.json" code={json({ mcpServers: { hangar: remote } })} />
            <Hint>
              Dosyada başka sunucular varsa yalnızca "hangar" girdisini mcpServers'a ekle. Cursor'ın adı Grok Build
              oldu; dosya yolu aynı.
            </Hint>
          </Step>
          <Step title="MCP ayarlarında hangar'ın açık olduğunu ve araçlarının listelendiğini kontrol et." />
        </Steps>
      );
    case 'vscode':
      return (
        <>
          <Steps>
            <Step
              title={
                <>
                  <C>~/.copilot/mcp-config.json</C> dosyasına ekle; tüm çalışma alanlarında açılır.
                </>
              }
            >
              <CodeBlock
                lang="json"
                title="~/.copilot/mcp-config.json"
                code={json({ mcpServers: { hangar: { type: 'http', ...remote } } })}
              />
              <Hint>
                Tek çalışma alanı için kökteki <C>.mcp.json</C>, aynı biçimde. Git'e giriyorsa token yerine{' '}
                <C>{'Bearer ${HANGAR_TOKEN}'}</C> yaz.
              </Hint>
            </Step>
            <Step title={<>Copilot sohbetinde araçlar menüsünden hangar'ı aç.</>} />
          </Steps>
          <Alt title="Eski biçim: .vscode/mcp.json">
            <Hint>VS Code token'ı ilk bağlanışta sorar ve güvenli saklar. Bu biçim Şubat 2027'de kaldırılıyor.</Hint>
            <CodeBlock
              lang="json"
              title=".vscode/mcp.json"
              code={json({
                inputs: [{ type: 'promptString', id: 'hangar-token', description: 'Hangar MCP token', password: true }],
                servers: { hangar: { type: 'http', url, headers: { Authorization: 'Bearer ${input:hangar-token}' } } },
              })}
            />
          </Alt>
        </>
      );
    case 'windsurf':
      return (
        <Steps>
          <Step
            title={
              <>
                <C>mcp_config.json</C> dosyasını aç ve <C>hangar</C> girdisini ekle.
              </>
            }
          >
            <CodeBlock
              lang="json"
              title="mcp_config.json"
              code={json({ mcpServers: { hangar: { serverUrl: url, headers: { Authorization: bearer } } } })}
            />
            <Hint>
              Dosya: macOS ve Linux'ta <C>~/.config/devin/mcp_config.json</C>, Windows'ta{' '}
              <C>%AppData%\devin\mcp_config.json</C>. Eski sürümlerde <C>~/.codeium/windsurf/mcp_config.json</C>.
            </Hint>
          </Step>
          <Step title="Cascade'in MCP listesinde yenile; hangar'ın araçları görünür." />
        </Steps>
      );
    case 'codex':
      return (
        <Steps>
          <Step
            title={
              <>
                <C>~/.codex/config.toml</C> dosyasına ekle. Codex CLI, IDE eklentisi ve uygulama aynı dosyayı okur.
              </>
            }
          >
            <CodeBlock
              lang="toml"
              title="~/.codex/config.toml"
              code={`[mcp_servers.hangar]\nurl = "${url}"\nhttp_headers = { "Authorization" = "${bearer}" }\n\n# Token'ı dosyaya yazmamak için http_headers yerine:\n# bearer_token_env_var = "HANGAR_TOKEN"`}
            />
          </Step>
          <Step
            title={
              <>
                <C>codex mcp list</C> ile kontrol et: hangar listede görünür.
              </>
            }
          />
        </Steps>
      );
    case 'gemini':
      return (
        <>
          <Steps>
            <Step
              title={
                <>
                  Antigravity'nin ayar dosyasına ekle (tek çalışma alanı için <C>.agents/mcp_config.json</C>):
                </>
              }
            >
              <CodeBlock
                lang="json"
                title="~/.gemini/config/mcp_config.json"
                code={json({ mcpServers: { hangar: { serverUrl: url, headers: { Authorization: bearer } } } })}
              />
            </Step>
            <Step
              title={
                <>
                  <C>agy</C> içinde <C>/mcp</C> yaz: hangar listede görünür.
                </>
              }
            />
          </Steps>
          <Alt title="Gemini CLI">
            <Hint>
              Gemini CLI, ücretsiz ve Google One kullanıcıları için 18 Haziran 2026'da Antigravity CLI'a geçti; Gemini
              API anahtarıyla çalışmaya devam ediyor.
            </Hint>
            <CodeBlock
              lang="bash"
              wrap
              code={`gemini mcp add --transport http --scope user --header "Authorization: ${bearer}" hangar ${url}`}
            />
            <CodeBlock
              lang="json"
              title="~/.gemini/settings.json"
              code={json({ mcpServers: { hangar: { httpUrl: url, headers: { Authorization: bearer } } } })}
            />
          </Alt>
        </>
      );
    case 'other':
      return (
        <>
          <Steps>
            <Step
              title={
                <>
                  Streamable HTTP destekleyen istemcilerde adres ve başlık yeterli. OAuth yok; token{' '}
                  <C>Authorization</C> başlığıyla gider.
                </>
              }
            >
              <CodeBlock
                lang="json"
                title="mcp.json"
                code={json({ mcpServers: { hangar: { type: 'http', ...remote } } })}
              />
              <Hint>
                Alan adları istemciye göre değişir: url, serverUrl ya da httpUrl; type kimi istemcide gerekmez.
              </Hint>
            </Step>
            <Step title="Yalnızca yerel (stdio) sunucu çalıştıran istemciler için mcp-remote köprüsü (Node.js gerekir):">
              <CodeBlock
                lang="json"
                title="mcp.json"
                code={json({
                  mcpServers: {
                    hangar: {
                      command: 'npx',
                      args: ['-y', 'mcp-remote', url, '--header', 'Authorization:${AUTH_HEADER}', '--no-oauth'],
                      env: { AUTH_HEADER: bearer },
                    },
                  },
                })}
              />
            </Step>
          </Steps>
          <Alt title="Bağlantıyı dene">
            <CodeBlock
              lang="bash"
              wrap
              code={`curl -s ${url} -H "Authorization: ${bearer}" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`}
            />
          </Alt>
        </>
      );
  }
}

export function McpPage() {
  const { data, error, reload } = usePoll(() => api<{ url: string; tokens: Token[] }>('/mcp/tokens'), 0);
  const [open, setOpen] = useState(false);
  const [client, setClient] = useState<ClientId>(() => {
    const saved = localStorage.getItem(SAVED);
    return CLIENTS.some((c) => c.id === saved) ? (saved as ClientId) : 'claude-code';
  });
  // The token created on this page, shown once: filled into the snippets.
  const [fresh, setFresh] = useState<{ name: string; token: string } | null>(null);
  const pick = (id: ClientId) => {
    setClient(id);
    localStorage.setItem(SAVED, id);
  };
  const options: OptionCard<ClientId>[] = CLIENTS.map((c) => ({
    id: c.id,
    label: (
      <span className="flex items-center gap-2">
        <span className="grid h-[18px] w-[18px] shrink-0 place-items-center">{ICONS[c.id]}</span>
        {c.label}
      </span>
    ),
    hint: c.hint,
  }));
  const label = CLIENTS.find((c) => c.id === client)!.label;

  return (
    <SettingsStack>
      <SettingsSection
        title="Token'lar"
        desc="Her araç için ayrı token oluştur; birini iptal edince yalnızca o aracın erişimi kesilir."
        aside={<Button onClick={() => setOpen(true)}>+ Token oluştur</Button>}
        wide
        plain
      >
        {!data ? null : data.tokens.length === 0 ? (
          <EmptyState
            icon="key"
            title="Henüz token yok"
            description="Bir token oluştur; aşağıdaki adımlarla AI aracına ekle."
            action={{ label: '+ Token oluştur', onClick: () => setOpen(true) }}
          />
        ) : (
          <Card className="divide-y divide-[var(--line)]">
            {data.tokens.map((t) => (
              <TokenRow key={t.id} t={t} onRevoke={reload} />
            ))}
          </Card>
        )}
      </SettingsSection>

      <SettingsSection
        title="AI aracını bağla"
        desc="Claude, Grok Build, VS Code ve diğer MCP araçlarına projelerini, uygulamalarını ve servislerini yönetme yetkisi ver."
        wide
      >
        {data && <ErrorBox error={error} />}
        {!data ? (
          <LoadGate error={error} onRetry={reload} variant="section" />
        ) : (
          <>
            <Field
              label="MCP adresi"
              hint={
                <>
                  Streamable HTTP, <C>Authorization: Bearer</C> token'ıyla. Tek projeyle sınırlamak için{' '}
                  <C>?project=kisa-ad</C>, yalnızca okuma için <C>?read_only=true</C> ekle.
                </>
              }
            >
              <CopyField value={data.url} />
            </Field>
            <OptionCards label="AI aracı" options={options} value={client} onChange={pick} columns={4} />
            {fresh ? (
              <Notice tone="ok">
                “{fresh.name}” token'ı aşağıya yerleştirildi. Yalnızca şimdi görünür: sayfadan ayrılınca bir daha
                gösterilmez.
              </Notice>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-inner border border-dashed border-line px-4 py-3">
                <div className="min-w-0 flex-1 basis-60 text-sm text-muted">
                  <C>{PLACEHOLDER}</C> yerine bir token koy. Yeni token oluşturursan buradaki komutlara kendiliğinden
                  yerleşir.
                </div>
                <Button variant="primary" onClick={() => setOpen(true)}>
                  Yeni token oluştur
                </Button>
              </div>
            )}
            <div className="space-y-5 pt-1">
              <Setup client={client} ctx={{ url: data.url, token: fresh?.token ?? PLACEHOLDER }} />
            </div>
          </>
        )}
      </SettingsSection>
      <NewTokenModal
        open={open}
        defaultName={label}
        onCreated={(name, token) => setFresh({ name, token })}
        onClose={() => {
          setOpen(false);
          reload();
        }}
      />
    </SettingsStack>
  );
}

const date = (d: string) => new Date(d.replace(' ', 'T') + 'Z').toLocaleDateString('tr-TR');

function Chip({ children, tone }: { children: ReactNode; tone?: 'bad' | 'warn' }) {
  const color =
    tone === 'bad'
      ? 'border-[var(--bad)]/30 text-[var(--bad-text)]'
      : tone === 'warn'
        ? 'border-[var(--warn)]/30 text-[var(--warn-text)]'
        : 'border-line text-muted';
  return (
    <span
      className={`inline-flex items-center rounded-pill border bg-surface-1 px-2 py-0.5 text-[11px] leading-4 ${color}`}
    >
      {children}
    </span>
  );
}

function TokenRow({ t, onRevoke }: { t: Token; onRevoke: () => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2.5 px-5 py-4">
      <div className="min-w-0 flex-1 basis-64 space-y-1.5">
        <div className="truncate text-sm font-medium">{t.name}</div>
        <div className="flex flex-wrap gap-1.5">
          <Chip>
            {t.projectSlug ? <span className="font-mono">{t.projectSlug}</span> : 'Tüm projeler ve uygulamalar'}
          </Chip>
          {t.readOnly && <Chip>Yalnızca okuma</Chip>}
          {t.noDestructive && <Chip>Silme yok</Chip>}
          <Chip tone={t.expired ? 'bad' : undefined}>
            {t.expiresAt ? `${t.expired ? 'Süresi doldu' : 'Bitiş'} ${date(t.expiresAt)}` : 'Süresiz'}
          </Chip>
        </div>
      </div>
      <div className="text-xs text-muted">
        <div>Oluşturuldu {date(t.createdAt)}</div>
        <div>
          Son kullanım{' '}
          {t.lastUsedAt
            ? new Date(t.lastUsedAt.replace(' ', 'T') + 'Z').toLocaleString('tr-TR', {
                dateStyle: 'short',
                timeStyle: 'short',
              })
            : '—'}
        </div>
      </div>
      <Button
        variant="ghost"
        loading={busy}
        onClick={async () => {
          if (!confirm(`“${t.name}” iptal edilsin mi? Bu token'ı kullanan araçların erişimi kesilir.`)) return;
          setBusy(true);
          try {
            await api(`/mcp/tokens/${t.id}`, { method: 'DELETE' });
            onRevoke();
          } finally {
            setBusy(false);
          }
        }}
      >
        İptal et
      </Button>
    </div>
  );
}

function NewTokenModal({
  open,
  defaultName,
  onCreated,
  onClose,
}: {
  open: boolean;
  defaultName: string;
  onCreated: (name: string, token: string) => void;
  onClose: () => void;
}) {
  const { data } = usePoll(() => api<{ projects: Project[] }>('/projects'), 0, [open]);
  const [name, setName] = useState('');
  const [project, setProject] = useState('');
  const [readOnly, setReadOnly] = useState(false);
  const [days, setDays] = useState('0');
  const [noDestructive, setNoDestructive] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Opening the dialog names the token after the AI tool picked on the page.
  const [wasOpen, setWasOpen] = useState(false);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setName(defaultName);
  }
  const close = () => {
    setToken(null);
    setError(null);
    onClose();
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const t = (
        await api<{ token: string }>('/mcp/tokens', {
          method: 'POST',
          body: { name, projectSlug: project || null, readOnly, expiresDays: Number(days), noDestructive },
        })
      ).token;
      setToken(t);
      onCreated(name.trim() || 'MCP', t);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={close} title={token ? 'Token oluşturuldu' : 'MCP token’ı oluştur'}>
      {token ? (
        <div className="space-y-4">
          <Notice tone="warn">
            Token yalnızca bir kez gösterilir. Kurulum adımlarına yerleştirildi; sayfadan ayrılmadan aracına ekle ya da
            parola yöneticine kaydet.
          </Notice>
          <Field label="Token">
            <CopyField value={token} />
          </Field>
          <div className="flex justify-end">
            <Button variant="primary" onClick={close}>
              Kurulum adımlarına dön
            </Button>
          </div>
        </div>
      ) : (
        <form className="space-y-4" onSubmit={submit}>
          <Field label="Ad" hint="Hangi araç ya da makine kullanacak? İptal ederken ayırt etmek için.">
            <input value={name} onChange={(e) => setName(e.target.value)} required />
          </Field>
          <Field label="Kapsam">
            <select value={project} onChange={(e) => setProject(e.target.value)}>
              <option value="">Tüm projeler ve uygulamalar</option>
              {data?.projects.map((p) => (
                <option key={p.slug} value={p.slug}>
                  Yalnızca {p.name} · {p.slug}
                </option>
              ))}
            </select>
          </Field>
          <Toggle
            checked={readOnly}
            onChange={setReadOnly}
            label="Yalnızca okuma"
            hint="Veri okunabilir; değişiklik ve migration yapılamaz."
          />
          <Field label="Geçerlilik süresi">
            <select value={days} onChange={(e) => setDays(e.target.value)}>
              <option value="0">Süresiz</option>
              <option value="7">7 gün</option>
              <option value="30">30 gün</option>
              <option value="90">90 gün</option>
              <option value="365">1 yıl</option>
            </select>
          </Field>
          {!readOnly && (
            <Toggle
              checked={noDestructive}
              onChange={setNoDestructive}
              label="Silmeyi engelle"
              hint="Proje, uygulama, servis, fonksiyon ve bucket silinemez; şema farkı uygulanamaz."
            />
          )}
          <ErrorBox error={error} />
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={close}>
              Vazgeç
            </Button>
            <Button variant="primary" type="submit" loading={busy}>
              Oluştur
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}
