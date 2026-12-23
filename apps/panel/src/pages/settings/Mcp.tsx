// Settings → AI: connect an AI tool to Hangar's MCP server, and the tokens it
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
import { Trans, useTranslation } from 'react-i18next';
import { api, errorText } from '../../lib/api.ts';
import { BrandLogo } from '../../components/brands.tsx';
import { CodeBlock } from '../../components/CodeBlock.tsx';
import { GroupIcon, ResourceChecklist, useCandidates } from '../../components/groups/index.ts';
import { formatDate, formatNumber } from '../../i18n/format.ts';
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
  StateIcon,
  Toggle,
  ask,
  usePoll,
  type OptionCard,
} from '../../components/ui/index.ts';

type Token = {
  id: number;
  name: string;
  /** null: everything. Empty: all it was made for is deleted. */
  scope: { kind: string; ref: string; name: string }[] | null;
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

// Labels and hints: settings-ai clients.<id>.
const CLIENTS: ClientId[] = ['claude-code', 'claude', 'cursor', 'vscode', 'windsurf', 'codex', 'gemini', 'other'];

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

const C = ({ children }: { children?: ReactNode }) => (
  <code className="rounded-code bg-surface-3 px-1 py-px font-mono text-[0.9em]">{children}</code>
);
const Hint = ({ children }: { children: ReactNode }) => (
  <p className="text-xs leading-relaxed text-muted">{children}</p>
);

function Setup({ client, ctx }: { client: ClientId; ctx: Ctx }) {
  const { t } = useTranslation('settings-ai');
  const { url, token } = ctx;
  // Rich text of the steps: <c> is inline code, <b> a label in the client's own UI.
  const rich = { c: <C />, b: <b /> };
  const bearer = `Bearer ${token}`;
  const remote = { url, headers: { Authorization: bearer } };

  switch (client) {
    case 'claude-code':
      return (
        <>
          <Steps>
            <Step title={t('setup.claudeCode.run')}>
              <CodeBlock
                lang="bash"
                wrap
                code={`claude mcp add --transport http --scope user hangar ${url} --header "Authorization: ${bearer}"`}
              />
            </Step>
            <Step title={<Trans t={t} i18nKey="setup.claudeCode.check" components={rich} />} />
          </Steps>
          <Alt title={t('setup.claudeCode.shared.title')}>
            <Hint>
              <Trans t={t} i18nKey="setup.claudeCode.shared.hint" components={rich} />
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
          {unreachable && <Notice tone="warn">{t('setup.claude.unreachable', { host: u.host })}</Notice>}
          <Steps>
            <Step title={<Trans t={t} i18nKey="setup.claude.open" components={rich} />} />
            <Step title={t('setup.claude.url')}>
              <CopyField value={url} />
            </Step>
            <Step title={<Trans t={t} i18nKey="setup.claude.auth" components={rich} />}>
              <CopyField value={token} />
              <Hint>
                {/* The value goes in as a component: interpolated, "<TOKEN>" would be read as a tag. */}
                <Trans t={t} i18nKey="setup.claude.headers" components={{ ...rich, bearer: <C>{bearer}</C> }} />
              </Hint>
            </Step>
            <Step title={<Trans t={t} i18nKey="setup.claude.connect" components={rich} />} />
          </Steps>
          <Alt title={t('setup.claude.bridge.title')}>
            <Hint>
              <Trans t={t} i18nKey="setup.claude.bridge.hint" components={rich} />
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
          <Step title={<Trans t={t} i18nKey="setup.cursor.add" components={rich} />}>
            <CodeBlock lang="json" title="~/.cursor/mcp.json" code={json({ mcpServers: { hangar: remote } })} />
            <Hint>{t('setup.cursor.hint')}</Hint>
          </Step>
          <Step title={t('setup.cursor.check')} />
        </Steps>
      );
    case 'vscode':
      return (
        <>
          <Steps>
            <Step title={<Trans t={t} i18nKey="setup.vscode.add" components={rich} />}>
              <CodeBlock
                lang="json"
                title="~/.copilot/mcp-config.json"
                code={json({ mcpServers: { hangar: { type: 'http', ...remote } } })}
              />
              <Hint>
                <Trans t={t} i18nKey="setup.vscode.hint" components={rich} />
              </Hint>
            </Step>
            <Step title={t('setup.vscode.check')} />
          </Steps>
          <Alt title={t('setup.vscode.legacy.title')}>
            <Hint>{t('setup.vscode.legacy.hint')}</Hint>
            <CodeBlock
              lang="json"
              title=".vscode/mcp.json"
              code={json({
                // A config value that may be shared in Git: kept in English.
                // i18n-ignore-next-line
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
          <Step title={<Trans t={t} i18nKey="setup.windsurf.add" components={rich} />}>
            <CodeBlock
              lang="json"
              title="mcp_config.json"
              code={json({ mcpServers: { hangar: { serverUrl: url, headers: { Authorization: bearer } } } })}
            />
            <Hint>
              <Trans t={t} i18nKey="setup.windsurf.hint" components={rich} />
            </Hint>
          </Step>
          <Step title={t('setup.windsurf.check')} />
        </Steps>
      );
    case 'codex':
      return (
        <Steps>
          <Step title={<Trans t={t} i18nKey="setup.codex.add" components={rich} />}>
            <CodeBlock
              lang="toml"
              title="~/.codex/config.toml"
              code={`[mcp_servers.hangar]\nurl = "${url}"\nhttp_headers = { "Authorization" = "${bearer}" }\n\n# ${t('setup.codex.envComment')}\n# bearer_token_env_var = "HANGAR_TOKEN"`}
            />
          </Step>
          <Step title={<Trans t={t} i18nKey="setup.codex.check" components={rich} />} />
        </Steps>
      );
    case 'gemini':
      return (
        <>
          <Steps>
            <Step title={<Trans t={t} i18nKey="setup.gemini.add" components={rich} />}>
              <CodeBlock
                lang="json"
                title="~/.gemini/config/mcp_config.json"
                code={json({ mcpServers: { hangar: { serverUrl: url, headers: { Authorization: bearer } } } })}
              />
            </Step>
            <Step title={<Trans t={t} i18nKey="setup.gemini.check" components={rich} />} />
          </Steps>
          <Alt title={t('setup.gemini.cli.title')}>
            <Hint>{t('setup.gemini.cli.hint')}</Hint>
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
            <Step title={<Trans t={t} i18nKey="setup.other.http" components={rich} />}>
              <CodeBlock
                lang="json"
                title="mcp.json"
                code={json({ mcpServers: { hangar: { type: 'http', ...remote } } })}
              />
              <Hint>{t('setup.other.hint')}</Hint>
            </Step>
            <Step title={t('setup.other.bridge')}>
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
          <Alt title={t('setup.other.test')}>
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
  const { t } = useTranslation(['settings-ai', 'common']);
  const { data, error, reload } = usePoll(() => api<{ url: string; tokens: Token[] }>('/mcp/tokens'), 0);
  const [open, setOpen] = useState(false);
  const [client, setClient] = useState<ClientId>(() => {
    const saved = localStorage.getItem(SAVED);
    return CLIENTS.find((c) => c === saved) ?? 'claude-code';
  });
  // The token created on this page, shown once: filled into the snippets.
  const [fresh, setFresh] = useState<{ name: string; token: string } | null>(null);
  const pick = (id: ClientId) => {
    setClient(id);
    localStorage.setItem(SAVED, id);
  };
  const options: OptionCard<ClientId>[] = CLIENTS.map((c) => ({
    id: c,
    label: (
      <span className="flex items-center gap-2">
        <span className="grid h-[18px] w-[18px] shrink-0 place-items-center">{ICONS[c]}</span>
        {t(`clients.${c}.label`)}
      </span>
    ),
    hint: t(`clients.${c}.hint`),
  }));
  const label = t(`clients.${client}.label`);

  return (
    <SettingsStack>
      <SettingsSection
        title={t('tokens.title')}
        desc={t('tokens.desc')}
        aside={<Button onClick={() => setOpen(true)}>{t('tokens.create')}</Button>}
        wide
        plain
      >
        {!data ? null : data.tokens.length === 0 ? (
          <EmptyState
            icon="key"
            title={t('tokens.empty')}
            description={t('tokens.emptyHint')}
            action={{ label: t('tokens.create'), onClick: () => setOpen(true) }}
          />
        ) : (
          <Card className="divide-y divide-[var(--line)]">
            {data.tokens.map((token) => (
              <TokenRow key={token.id} t={token} onChange={reload} />
            ))}
          </Card>
        )}
      </SettingsSection>

      <SettingsSection title={t('connect.title')} desc={t('connect.desc')} wide>
        {data && <ErrorBox error={error} />}
        {!data ? (
          <LoadGate error={error} onRetry={reload} variant="section" />
        ) : (
          <>
            <Field label={t('connect.url')} hint={<Trans t={t} i18nKey="connect.urlHint" components={{ c: <C /> }} />}>
              <CopyField value={data.url} />
            </Field>
            <OptionCards label={t('connect.tool')} options={options} value={client} onChange={pick} columns={4} />
            {fresh ? (
              <Notice tone="ok">{t('connect.filled', { name: fresh.name })}</Notice>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-inner border border-dashed border-line px-4 py-3">
                <div className="min-w-0 flex-1 basis-60 text-sm text-muted">
                  <Trans t={t} i18nKey="connect.placeholder" components={{ placeholder: <C>{PLACEHOLDER}</C> }} />
                </div>
                <Button variant="primary" onClick={() => setOpen(true)}>
                  {t('connect.newToken')}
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

function TokenRow({ t: token, onChange }: { t: Token; onChange: () => void }) {
  const { t } = useTranslation('settings-ai');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const scope = token.scope;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2.5 px-5 py-4">
      <div className="min-w-0 flex-1 basis-64 space-y-1.5">
        <div className="truncate text-sm font-medium">{token.name}</div>
        <div className="flex flex-wrap gap-1.5">
          {!scope && <Chip>{t('token.everything')}</Chip>}
          {scope?.length === 0 && <Chip tone="bad">{t('token.nothing')}</Chip>}
          {scope?.slice(0, 5).map((x) => (
            <Chip key={x.ref}>
              {x.kind === 'group' || x.kind === 'server' ? t(`token.all.${x.kind}`, { name: x.name }) : x.name}
            </Chip>
          ))}
          {scope && scope.length > 5 && <Chip>{t('token.more', { n: formatNumber(scope.length - 5) })}</Chip>}
          {token.readOnly && <Chip>{t('token.readOnly')}</Chip>}
          {token.noDestructive && <Chip>{t('token.noDestructive')}</Chip>}
          <Chip tone={token.expired ? 'bad' : undefined}>
            {token.expiresAt
              ? t(token.expired ? 'token.expired' : 'token.expires', { date: formatDate(token.expiresAt, 'date') })
              : t('token.noExpiry')}
          </Chip>
        </div>
      </div>
      <div className="text-xs text-muted">
        <div>{t('token.created', { date: formatDate(token.createdAt, 'date') })}</div>
        <div>
          {t('token.lastUsed', { date: formatDate(token.lastUsedAt, { dateStyle: 'short', timeStyle: 'short' }) })}
        </div>
      </div>
      <div className="flex gap-1">
        <Button variant="ghost" onClick={() => setEditing(true)}>
          {t('token.editScope')}
        </Button>
        <Button
          variant="ghost"
          loading={busy}
          onClick={async () => {
            const yes = await ask({
              title: t('token.revokeTitle', { name: token.name }),
              body: t('token.revokeBody'),
              confirm: t('token.revoke'),
            });
            if (!yes) return;
            setBusy(true);
            try {
              await api(`/mcp/tokens/${token.id}`, { method: 'DELETE' });
              onChange();
            } finally {
              setBusy(false);
            }
          }}
        >
          {t('token.revoke')}
        </Button>
      </div>
      <EditScopeModal open={editing} token={token} onClose={() => setEditing(false)} onSaved={onChange} />
    </div>
  );
}

// ---- what a token may reach ----

/** null: everything; otherwise what is picked ("app:web", "group:shop", "server:0"…). */
type Scope = Set<string> | null;
const scopeBody = (s: Scope) => (s ? [...s] : null);

function ScopeFields({ value, onChange }: { value: Scope; onChange: (s: Scope) => void }) {
  const { t } = useTranslation('settings-ai');
  return (
    <div className="space-y-3">
      <div className="text-sm font-medium">{t('create.scope')}</div>
      <OptionCards
        label={t('create.scope')}
        columns={2}
        value={value ? 'some' : 'all'}
        onChange={(v) => onChange(v === 'all' ? null : (value ?? new Set()))}
        options={[
          { id: 'all', label: t('token.everything'), hint: t('scope.everythingHint') },
          { id: 'some', label: t('scope.some'), hint: t('scope.someHint') },
        ]}
      />
      {value && <ScopeChecklist value={value} onChange={onChange} />}
    </div>
  );
}

function ScopeChecklist({ value, onChange }: { value: Set<string>; onChange: (s: Scope) => void }) {
  const { t } = useTranslation('settings-ai');
  const { list, err } = useCandidates();
  const { data } = usePoll(
    () =>
      api<{ groups: { ref: string; name: string; members: number }[]; servers: { ref: string; name: string }[] }>(
        '/mcp/scope-options',
      ),
    0,
  );
  if (!list || !data) return <LoadGate error={err} variant="rows" count={4} />;
  return (
    <div className="space-y-2">
      <ResourceChecklist
        list={list}
        selected={value}
        onChange={onChange}
        moving={false}
        more={[
          {
            title: t('scope.groups'),
            rows: data.groups.map((g) => ({
              key: g.ref,
              name: g.name,
              sub: t('scope.groupSub', { count: g.members, n: formatNumber(g.members) }),
              icon: <GroupIcon size={13} />,
            })),
          },
          {
            title: t('scope.servers'),
            rows: data.servers.map((s) => ({
              key: s.ref,
              name: s.name,
              sub: t('scope.serverSub'),
              icon: <StateIcon name="server" size={13} />,
            })),
          },
        ]}
      />
      <p className="text-xs text-muted">{t('scope.note')}</p>
    </div>
  );
}

function EditScopeModal({
  open,
  token,
  onClose,
  onSaved,
}: {
  open: boolean;
  token: Token;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useTranslation('settings-ai');
  return (
    <Modal open={open} onClose={onClose} title={t('scope.editTitle', { name: token.name })}>
      {open && <EditScopeForm token={token} onClose={onClose} onSaved={onSaved} />}
    </Modal>
  );
}

function EditScopeForm({ token, onClose, onSaved }: { token: Token; onClose: () => void; onSaved: () => void }) {
  const { t } = useTranslation(['settings-ai', 'common']);
  const [scope, setScope] = useState<Scope>(() => token.scope && new Set(token.scope.map((x) => x.ref)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api(`/mcp/tokens/${token.id}`, { method: 'PATCH', body: { scope: scopeBody(scope) } });
      onSaved();
      onClose();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };
  return (
    <form className="space-y-4" onSubmit={submit}>
      <p className="text-sm text-muted">{t('scope.editHint')}</p>
      <ScopeFields value={scope} onChange={setScope} />
      <ErrorBox error={error} />
      <div className="flex justify-end gap-2">
        <Button type="button" onClick={onClose}>
          {t('common:actions.cancel')}
        </Button>
        <Button variant="primary" type="submit" loading={busy} disabled={scope?.size === 0}>
          {t('common:actions.save')}
        </Button>
      </div>
    </form>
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
  const { t } = useTranslation(['settings-ai', 'common']);
  const [name, setName] = useState('');
  const [scope, setScope] = useState<Scope>(null);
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
    if (open) {
      setName(defaultName);
      setScope(null);
    }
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
      const created = (
        await api<{ token: string }>('/mcp/tokens', {
          method: 'POST',
          body: { name, scope: scopeBody(scope), readOnly, expiresDays: Number(days), noDestructive },
        })
      ).token;
      setToken(created);
      onCreated(name.trim() || 'MCP', created);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={close} title={token ? t('created.title') : t('create.title')}>
      {token ? (
        <div className="space-y-4">
          <Notice tone="warn">{t('created.notice')}</Notice>
          <Field label={t('created.token')}>
            <CopyField value={token} />
          </Field>
          <div className="flex justify-end">
            <Button variant="primary" onClick={close}>
              {t('created.back')}
            </Button>
          </div>
        </div>
      ) : (
        <form className="space-y-4" onSubmit={submit}>
          <Field label={t('common:fields.name')} hint={t('create.nameHint')}>
            <input value={name} onChange={(e) => setName(e.target.value)} required />
          </Field>
          <ScopeFields value={scope} onChange={setScope} />
          <Toggle
            checked={readOnly}
            onChange={setReadOnly}
            label={t('token.readOnly')}
            hint={t('create.readOnlyHint')}
          />
          <Field label={t('create.expiry')}>
            <select value={days} onChange={(e) => setDays(e.target.value)}>
              <option value="0">{t('token.noExpiry')}</option>
              {[7, 30, 90].map((n) => (
                <option key={n} value={n}>
                  {t('create.days', { count: n })}
                </option>
              ))}
              <option value="365">{t('create.year')}</option>
            </select>
          </Field>
          {!readOnly && (
            <Toggle
              checked={noDestructive}
              onChange={setNoDestructive}
              label={t('create.noDestructive')}
              hint={t('create.noDestructiveHint')}
            />
          )}
          <ErrorBox error={error} />
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={close}>
              {t('common:actions.cancel')}
            </Button>
            <Button variant="primary" type="submit" loading={busy} disabled={scope?.size === 0}>
              {t('common:actions.create')}
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}
