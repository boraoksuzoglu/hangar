// i18n-pending: settings-users — strings here are not translated yet; translate them, then delete this line.
import { useState, type FormEvent } from 'react';
import { api } from '../api.ts';
import { useAppState } from '../App.tsx';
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
} from '../ui.tsx';
import { QuotaEditor, QuotaNote, UsageLine, type Quota, type QuotaMeta, type QuotaView } from '../Quota.tsx';

type Row = { id: number; email: string; role: 'admin' | 'member'; created_at: string } & QuotaView;
type Invite = { email: string; role: string; expires_at: number };
type Data = { users: Row[]; invites: Invite[]; defaults: Quota | null } & QuotaMeta;

export function UsersPage() {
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
      setErr((e as Error).message);
    }
  };

  const roleName = (r: string) => (r === 'admin' ? 'Yönetici' : 'Üye');
  return (
    <SettingsStack>
      <SettingsSection
        wide
        plain
        title="Kullanıcılar"
        desc="Üyeler yalnızca kendi projelerini, uygulamalarını ve servislerini görür; yöneticiler her şeyi görür ve kotaya tabi değildir."
        aside={
          <>
            <Button onClick={() => setEditing('defaults')} disabled={!data}>
              Varsayılan kota
            </Button>
            <Button variant="primary" onClick={() => setOpen(true)}>
              + Davet et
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
                    {u.id === state.user?.id && <div className="text-xs text-muted">{roleName(u.role)} (sen)</div>}
                  </div>
                  <div>
                    {u.id !== state.user?.id && (
                      <select
                        aria-label={`${u.email} rolü`}
                        className="!py-1.5 text-sm md:w-full"
                        value={u.role}
                        onChange={(e) =>
                          act(() => api(`/users/${u.id}`, { method: 'PATCH', body: { role: e.target.value } }))
                        }
                      >
                        <option value="member">Üye</option>
                        <option value="admin">Yönetici</option>
                      </select>
                    )}
                  </div>
                  <div className="min-w-0">
                    <UsageLine v={u} />
                  </div>
                  <div className="-ml-3 flex flex-wrap gap-1 md:ml-0 md:justify-end">
                    {u.role === 'member' && (
                      <Button variant="ghost" onClick={() => setEditing(u.id)}>
                        Kota
                      </Button>
                    )}
                    {u.id !== state.user?.id && (
                      <>
                        <Button
                          variant="ghost"
                          onClick={async () =>
                            (await ask({
                              title: `${u.email} için iki adımlı giriş sıfırlansın mı?`,
                              body: 'Tüm doğrulama yöntemleri ve kurtarma kodları silinir, oturumları kapanır.',
                              confirm: '2FA sıfırla',
                            })) && act(() => api(`/users/${u.id}/reset-2fa`, { method: 'POST' }))
                          }
                        >
                          2FA sıfırla
                        </Button>
                        <Button
                          variant="ghost"
                          onClick={async () =>
                            (await ask({ title: `${u.email} silinsin mi?`, confirm: 'Sil' })) &&
                            act(() => api(`/users/${u.id}`, { method: 'DELETE' }))
                          }
                        >
                          Sil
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
                  <div className="text-sm">Davet bekliyor · {roleName(i.role)}</div>
                  <div className="text-xs">
                    {i.role === 'member' ? (data.defaults ? 'Varsayılan kota' : 'Sınırsız') : ''}
                  </div>
                  <div className="-ml-3 md:ml-0 md:text-right">
                    <Button
                      variant="ghost"
                      onClick={() => act(() => api(`/invites/${encodeURIComponent(i.email)}`, { method: 'DELETE' }))}
                    >
                      Daveti iptal et
                    </Button>
                  </div>
                </div>
              ))}
              {data.users.length <= 1 && data.invites.length === 0 && (
                <EmptyState
                  size="compact"
                  icon="user"
                  title="Henüz başka üye yok"
                  description="Ekip arkadaşlarını davet et; her üye yalnızca kendi kaynaklarını görür."
                  action={{ label: '+ Davet et', onClick: () => setOpen(true) }}
                />
              )}
            </Card>
          )}
          {data && (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm text-muted">
                Yeni üyelerin kotası:{' '}
                <span className="text-[var(--text)]">
                  {data.defaults
                    ? data.defaults.preset === 'custom'
                      ? 'özel'
                      : data.presets[data.defaults.preset].label
                    : 'sınırsız'}
                </span>
                .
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
                  Disk kullanımını ölç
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
        title={editing === 'defaults' ? 'Yeni üyeler için varsayılan kota' : `Kota · ${editRow?.email ?? ''}`}
      >
        {data && editing !== null && (
          <div className="space-y-4">
            {editing === 'defaults' && (
              <p className="text-sm text-muted">
                Daveti kabul eden yeni üyeler bu kotayla başlar. Mevcut üyeler değişmez.
              </p>
            )}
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
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} onClose={close} title="Kullanıcı davet et">
      {url ? (
        <div className="space-y-4">
          <Notice tone="ok">Bağlantıyı davet ettiğin kişiye ilet. Tek kullanımlıktır, 7 gün geçerlidir.</Notice>
          <CopyField value={url} />
          <div className="flex justify-end">
            <Button onClick={close}>Tamam</Button>
          </div>
        </div>
      ) : (
        <form className="space-y-4" onSubmit={submit}>
          <Field label="E-posta">
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus />
          </Field>
          <Field
            label="Rol"
            hint={
              role === 'member' ? 'Üye, varsayılan kotayla başlar; sonra Kota düğmesinden değiştirilir.' : undefined
            }
          >
            <select value={role} onChange={(e) => setRole(e.target.value)}>
              <option value="member">Üye · yalnızca kendi projeleri</option>
              <option value="admin">Yönetici · tüm projeler ve kullanıcılar</option>
            </select>
          </Field>
          <ErrorBox error={error} />
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={close}>
              Vazgeç
            </Button>
            <Button variant="primary" type="submit" loading={busy}>
              Bağlantı oluştur
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}
