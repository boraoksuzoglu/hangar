// Settings → Audit log.

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errorText } from '../../lib/api.ts';
import { formatDate } from '../../i18n/format.ts';
import enAudit from '../../locales/en/settings-audit.json';
import { Button, chipClass, Card, EmptyState, ErrorBox, LoadGate, SettingsSection } from '../../components/ui/index.ts';

type Entry = {
  id: number;
  at: string;
  action: string;
  target: string;
  detail: string;
  userId: number | null;
  email: string | null;
};

type Kind = keyof typeof enAudit.kinds;
const KINDS: { id: Kind; value: string }[] = [
  { id: 'all', value: '' },
  { id: 'logins', value: 'login,setup,password' },
  { id: 'security', value: '2fa,security,keys' },
  { id: 'supabase', value: 'project,domain,studio,backup,supabase,functions,pitr,migration' },
  { id: 'apps', value: 'app,github' },
  { id: 'services', value: 'service' },
  { id: 'ai', value: 'mcp' },
  { id: 'users', value: 'user,invite,quota' },
  { id: 'system', value: 'hangar,server,group,dns,smtp,uptime,savings' },
  { id: 'notifications', value: 'notify' },
];

// The server stores action names such as "login.2fa_totp"; their labels are
// keyed in camelCase ("login2faTotp"), since i18next reads dots as nesting and
// "login" is both an action and a prefix. Actions without a label (new ones,
// or from a newer server) are shown as they are.
type ActionKey = keyof typeof enAudit.actions;
function actionKey(action: string): ActionKey | null {
  const [first = '', ...rest] = action.split(/[._]/);
  const k = first + rest.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join('');
  return Object.hasOwn(enAudit.actions, k) ? (k as ActionKey) : null;
}

const WARN = /failed|delete|reset|remove|revoke|reveal|disabled/;

const when = (at: string) =>
  formatDate(at, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });

export function AuditPage() {
  const { t } = useTranslation('settings-audit');
  const [kind, setKind] = useState('');
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = async (before?: number) => {
    setLoading(true);
    setError(null);
    try {
      const p = new URLSearchParams({ limit: '100' });
      if (kind) p.set('kind', kind);
      if (query) p.set('q', query);
      if (before) p.set('before', String(before));
      const r = await api<{ entries: Entry[]; more: boolean }>(`/audit?${p}`);
      setEntries((prev) => (before && prev ? [...prev, ...r.entries] : r.entries));
      setMore(r.more);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setEntries(null);
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, query]);

  const cols = 'md:grid md:grid-cols-[9.5rem_minmax(0,1fr)_minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1.4fr)] md:gap-4';
  return (
    <SettingsSection wide plain title={t('title')} desc={t('desc')}>
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap gap-1">
            {KINDS.map((k) => (
              <button
                key={k.id}
                onClick={() => setKind(k.value)}
                aria-pressed={kind === k.value}
                className={chipClass(kind === k.value)}
              >
                {t(`kinds.${k.id}`)}
              </button>
            ))}
          </div>
          <form
            className="flex w-full gap-2 sm:ml-auto sm:w-auto"
            onSubmit={(e) => {
              e.preventDefault();
              setQuery(q.trim());
            }}
          >
            <input
              className="min-w-0 flex-1 sm:w-56"
              aria-label={t('search.label')}
              placeholder={t('search.placeholder')}
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
            <Button type="submit">{t('search.submit')}</Button>
          </form>
        </div>
        {entries && <ErrorBox error={error} />}
        {!entries ? (
          <LoadGate error={error} onRetry={() => void load()} variant="rows" count={6} card />
        ) : entries.length === 0 ? (
          kind || query ? (
            <EmptyState
              icon="search"
              title={t('empty.noMatch')}
              description={t('empty.noMatchHint')}
              action={{
                label: t('empty.clear'),
                onClick: () => {
                  setKind('');
                  setQ('');
                  setQuery('');
                },
              }}
            />
          ) : (
            <EmptyState icon="list" title={t('empty.title')} description={t('empty.hint')} />
          )
        ) : (
          <Card>
            <div className={`hidden border-b border-line px-4 py-2 text-xs text-muted ${cols}`}>
              <div>{t('table.time')}</div>
              <div>{t('table.user')}</div>
              <div>{t('table.action')}</div>
              <div>{t('table.target')}</div>
              <div>{t('table.detail')}</div>
            </div>
            {entries.map((e) => {
              const key = actionKey(e.action);
              return (
                <div
                  key={e.id}
                  className={`space-y-0.5 border-b border-line px-4 py-2.5 text-sm last:border-0 md:space-y-0 ${cols}`}
                >
                  <div className="text-xs text-muted tabular-nums md:text-sm">{when(e.at)}</div>
                  <div className="min-w-0 break-words">
                    {e.email ?? (e.userId ? `#${e.userId}` : <span className="text-muted">—</span>)}
                  </div>
                  <div className="min-w-0">
                    <span className={WARN.test(e.action) ? 'text-[var(--warn-text)]' : ''}>
                      {key ? t(`actions.${key}`) : e.action}
                    </span>
                    {key && <div className="font-mono text-[11px] text-muted">{e.action}</div>}
                  </div>
                  <div className="min-w-0 font-mono text-xs break-all">{e.target}</div>
                  <div className="min-w-0 text-xs text-muted break-all">{e.detail}</div>
                </div>
              );
            })}
            {more && (
              <div className="border-t border-line p-3 text-center">
                <Button loading={loading} onClick={() => load(entries.at(-1)?.id)}>
                  {t('more')}
                </Button>
              </div>
            )}
          </Card>
        )}
      </div>
    </SettingsSection>
  );
}
