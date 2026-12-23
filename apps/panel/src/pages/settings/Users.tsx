// Settings → Users.

import { useState, type FormEvent } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { api, errorText } from '../../lib/api.ts';
import { useAppState } from '../../lib/app-state.ts';
import {
  ask,
  Button,
  Card,
  CopyField,
  EmptyState,
  ErrorBox,
  Field,
  LoadGate,
  Modal,
  Notice,
  SettingsSection,
  SettingsStack,
  usePoll,
} from '../../components/ui/index.ts';
import {
  QuotaEditor,
  QuotaNote,
  UsageLine,
  type Quota,
  type QuotaMeta,
  type QuotaView,
} from '../../components/Quota.tsx';

type Row = { id: number; email: string; role: 'admin' | 'member'; created_at: string } & QuotaView;
type Invite = { email: string; role: string; expires_at: number };
type Data = { users: Row[]; invites: Invite[]; defaults: Quota | null } & QuotaMeta;

export function UsersPage() {
  const { t } = useTranslation(['settings-users', 'common']);
  const { state } = useAppState();
  const { data, error, reload } = usePoll(() => api<Data>('/users'), 0);
  const [open, setOpen] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // Quota editor: a member (id) or the defaults for new members ('defaults').
  const [editing, setEditing] = useState<number | 'defaults' | null>(null);
  const [measuring, setMeasuring] = useState(false);
  const editRow = typeof editing === 'number' ? data?.users.find((u) => u.id === editing) : undefined;

  const act = async (fn: () => Promise<unknown>) => {
    setErr(null);
    try {
      await fn();
      reload();
    } catch (e) {
      setErr(errorText(e));
    }
  };

  const roleName = (r: string) => (r === 'admin' ? t('common:roles.admin') : t('common:roles.member'));
  // The server sends Turkish preset labels; name the preset by its id instead.
  const defaultsName = (d: Quota | null) =>
    !d ? t('defaults.unlimited') : d.preset === 'custom' ? t('defaults.custom') : t(`defaults.presets.${d.preset}`);
  return (
    <SettingsStack>
      <SettingsSection
        wide
        plain
        title={t('title')}
        desc={t('desc')}
        aside={
          <>
            <Button onClick={() => setEditing('defaults')} disabled={!data}>
              {t('defaultQuota')}
            </Button>
            <Button variant="primary" onClick={() => setOpen(true)}>
              {t('invite.open')}
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <ErrorBox error={data ? (error ?? err) : err} />
          {!data ? (
            <LoadGate error={error} onRetry={reload} variant="rows" count={3} card />
          ) : (
            <Card className="divide-y divide-[var(--line)]">
              {data.users.map((u) => (
                <div
                  key={u.id}
                  className="grid items-center gap-x-4 gap-y-2 px-5 py-3.5 md:grid-cols-[minmax(0,1.3fr)_9rem_minmax(0,2fr)_auto]"
                >
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium">{u.email}</div>
                    {u.id === state.user?.id && (
                      <div className="text-xs text-muted">{t('you', { role: roleName(u.role) })}</div>
                    )}
                  </div>
                  <div>
                    {u.id !== state.user?.id && (
                      <select
                        aria-label={t('roleOf', { email: u.email })}
                        className="!py-1.5 text-sm md:w-full"
                        value={u.role}
                        onChange={(e) =>
                          act(() => api(`/users/${u.id}`, { method: 'PATCH', body: { role: e.target.value } }))
                        }
                      >
                        <option value="member">{t('common:roles.member')}</option>
                        <option value="admin">{t('common:roles.admin')}</option>
                      </select>
                    )}
                  </div>
                  <div className="min-w-0">
                    <UsageLine v={u} />
                  </div>
                  <div className="-ml-3 flex flex-wrap gap-1 md:ml-0 md:justify-end">
                    {u.role === 'member' && (
                      <Button variant="ghost" onClick={() => setEditing(u.id)}>
                        {t('quota')}
                      </Button>
                    )}
                    {u.id !== state.user?.id && (
                      <>
                        <Button
                          variant="ghost"
                          onClick={async () =>
                            (await ask({
                              title: t('reset2fa.confirmTitle', { email: u.email }),
                              body: t('reset2fa.confirmBody'),
                              confirm: t('reset2fa.label'),
                            })) && act(() => api(`/users/${u.id}/reset-2fa`, { method: 'POST' }))
                          }
                        >
                          {t('reset2fa.label')}
                        </Button>
                        <Button
                          variant="ghost"
                          onClick={async () =>
                            (await ask({
                              title: t('common:confirm.delete', { name: u.email }),
                              confirm: t('common:actions.delete'),
                            })) && act(() => api(`/users/${u.id}`, { method: 'DELETE' }))
                          }
                        >
                          {t('common:actions.delete')}
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              ))}
              {data.invites.map((i) => (
                <div
                  key={`inv-${i.email}`}
                  className="grid items-center gap-x-4 gap-y-1 px-5 py-3.5 text-muted md:grid-cols-[minmax(0,1.3fr)_9rem_minmax(0,2fr)_auto]"
                >
                  <div className="truncate text-sm">{i.email}</div>
                  <div className="text-sm">{t('invite.pending', { role: roleName(i.role) })}</div>
                  <div className="text-xs">
                    {i.role === 'member' ? (data.defaults ? t('defaultQuota') : t('common:values.unlimited')) : ''}
                  </div>
                  <div className="-ml-3 md:ml-0 md:text-right">
                    <Button
                      variant="ghost"
                      onClick={() => act(() => api(`/invites/${encodeURIComponent(i.email)}`, { method: 'DELETE' }))}
                    >
                      {t('invite.cancel')}
                    </Button>
                  </div>
                </div>
              ))}
              {data.users.length <= 1 && data.invites.length === 0 && (
                <EmptyState
                  size="compact"
                  icon="user"
                  title={t('empty')}
                  description={t('emptyHint')}
                  action={{ label: t('invite.open'), onClick: () => setOpen(true) }}
                />
              )}
            </Card>
          )}
          {data && (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm text-muted">
                <Trans
                  t={t}
                  i18nKey="defaults.line"
                  values={{ quota: defaultsName(data.defaults) }}
                  components={{ v: <span className="text-[var(--text)]" /> }}
                />
              </p>
              {data.users.some((u) => u.quota?.diskGb != null) && (
                <Button
                  variant="ghost"
                  loading={measuring}
                  onClick={async () => {
                    setMeasuring(true);
                    await act(() => api('/quota/disk/refresh', { method: 'POST' }));
                    setMeasuring(false);
                  }}
                >
                  {t('measureDisk')}
                </Button>
              )}
            </div>
          )}
          <QuotaNote />
        </div>
      </SettingsSection>
      <Modal
        open={editing !== null && !!data}
        onClose={() => setEditing(null)}
        title={editing === 'defaults' ? t('defaults.title') : t('quotaOf', { email: editRow?.email ?? '' })}
      >
        {data && editing !== null && (
          <div className="space-y-4">
            {editing === 'defaults' && <p className="text-sm text-muted">{t('defaults.desc')}</p>}
            {editRow?.usage && <UsageLine v={editRow} />}
            <QuotaEditor
              initial={editing === 'defaults' ? data.defaults : (editRow?.quota ?? null)}
              meta={data}
              onCancel={() => setEditing(null)}
              onSave={async (quota) => {
                await api(editing === 'defaults' ? '/quota-defaults' : `/users/${editing}/quota`, {
                  method: 'PUT',
                  body: { quota },
                });
                setEditing(null);
                reload();
              }}
            />
          </div>
        )}
      </Modal>
      <InviteModal
        open={open}
        onClose={() => {
          setOpen(false);
          reload();
        }}
      />
    </SettingsStack>
  );
}

function InviteModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useTranslation(['settings-users', 'common']);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('member');
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const close = () => {
    setEmail('');
    setUrl(null);
    setError(null);
    onClose();
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setUrl((await api<{ url: string }>('/users/invite', { method: 'POST', body: { email, role } })).url);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} onClose={close} title={t('invite.title')}>
      {url ? (
        <div className="space-y-4">
          <Notice tone="ok">{t('invite.created')}</Notice>
          <CopyField value={url} />
          <div className="flex justify-end">
            <Button onClick={close}>{t('common:actions.ok')}</Button>
          </div>
        </div>
      ) : (
        <form className="space-y-4" onSubmit={submit}>
          <Field label={t('invite.email')}>
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus />
          </Field>
          <Field label={t('invite.role')} hint={role === 'member' ? t('invite.memberHint') : undefined}>
            <select value={role} onChange={(e) => setRole(e.target.value)}>
              <option value="member">{t('invite.roleMember')}</option>
              <option value="admin">{t('invite.roleAdmin')}</option>
            </select>
          </Field>
          <ErrorBox error={error} />
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={close}>
              {t('common:actions.cancel')}
            </Button>
            <Button variant="primary" type="submit" loading={busy}>
              {t('invite.submit')}
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}
