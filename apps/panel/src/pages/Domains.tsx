// i18n-pending: projects — strings here are not translated yet; translate them, then delete this line.
import { useState, type FormEvent } from 'react';
import { api, type Project } from '../api.ts';
import { useAppState } from '../App.tsx';
import { DomainCheck, fullDomain } from '../DomainCheck.tsx';
import { ask, Button, EmptyState, ErrorBox, Field, LoadGate, Notice, SettingsSection, usePoll } from '../ui.tsx';

type DomainRow = {
  domain: string;
  primary: boolean;
  status: { state: string; message: string } | null;
  dns: { state: string; message: string } | null;
};

export function DomainsSection({ p, id }: { p: Project; id?: string }) {
  const { state } = useAppState();
  const { data, error, reload } = usePoll(
    () => api<{ primary: string | null; domains: DomainRow[] }>(`/projects/${p.slug}/domains`),
    5000,
    [p.slug],
  );
  const [domain, setDomain] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const act = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    setErr(null);
    try {
      await fn();
      reload();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const add = (e: FormEvent) => {
    e.preventDefault();
    const d = domain.includes('.') || !state.domainSuffix ? domain : `${domain}.${state.domainSuffix}`;
    act('add', async () => {
      await api(`/projects/${p.slug}/domains`, { method: 'POST', body: { domain: d } });
      setDomain('');
    });
  };

  return (
    <SettingsSection
      id={id}
      title="Alan adları"
      desc={
        <>
          Ana alan adı API adresinde ve e-posta bağlantılarında kullanılır. Sertifikalar otomatik alınır.
          {state.domainSuffix ? (
            <>
              {' '}
              <code>*.{state.domainSuffix}</code> dışındaki alan adları için önce DNS kaydı ekle.
            </>
          ) : (
            ' Önce DNS kaydı ekle.'
          )}
        </>
      }
    >
      {!data ? (
        <LoadGate error={error} onRetry={reload} variant="rows" count={2} />
      ) : data.domains.length === 0 ? (
        <EmptyState size="compact" icon="globe" title="Henüz alan adı yok" description="Aşağıdan bir alan adı ekle." />
      ) : (
        <table className="w-full text-sm">
          <tbody>
            {data.domains.map((d) => (
              <tr key={d.domain} className="border-b border-line last:border-0">
                <td className="py-2">
                  {d.domain}{' '}
                  {d.primary && <span className="ml-1 rounded-pill bg-brand-500/15 px-1.5 py-0.5 text-xs">ana</span>}
                </td>
                <td className="py-2 text-xs text-muted">
                  {d.dns?.state === 'error' && <div className="text-[var(--warn-text)]">DNS: {d.dns.message}</div>}
                  {!d.status
                    ? 'bekleniyor…'
                    : d.status.state === 'ok'
                      ? '✓ HTTPS hazır'
                      : d.status.state === 'pending'
                        ? d.status.message
                        : `Sorun: ${d.status.message}`}
                </td>
                <td className="space-x-1 py-2 text-right">
                  {!d.primary && (
                    <>
                      <Button
                        variant="ghost"
                        loading={busy === `p-${d.domain}`}
                        disabled={!!busy}
                        onClick={async () =>
                          (await ask({
                            title: `${d.domain} ana alan adı yapılsın mı?`,
                            body: 'Auth ve Storage yeniden başlar. OAuth sağlayıcılarındaki geri dönüş adresini güncellemen gerekir. Eskisi ek alan adı olarak kalır.',
                            confirm: 'Ana yap',
                            danger: false,
                          })) &&
                          act(`p-${d.domain}`, () =>
                            api(`/projects/${p.slug}/domains/primary`, { method: 'PUT', body: { domain: d.domain } }),
                          )
                        }
                      >
                        Ana yap
                      </Button>
                      <Button
                        variant="ghost"
                        loading={busy === `r-${d.domain}`}
                        disabled={!!busy}
                        onClick={async () =>
                          (await ask({
                            title: `${d.domain} kaldırılsın mı?`,
                            body: 'Bu alan adını kullanan uygulamalar bağlanamaz.',
                            confirm: 'Kaldır',
                          })) &&
                          act(`r-${d.domain}`, () =>
                            api(`/projects/${p.slug}/domains/${encodeURIComponent(d.domain)}`, { method: 'DELETE' }),
                          )
                        }
                      >
                        Kaldır
                      </Button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <DomainCheck domain={fullDomain(domain, state.domainSuffix)} server={p.serverName ?? ''} />
      <form className="flex items-end gap-2" onSubmit={add}>
        <div className="flex-1">
          <Field label="Alan adı ekle">
            <input
              value={domain}
              onChange={(e) => setDomain(e.target.value.toLowerCase().trim())}
              placeholder={state.domainSuffix ? `yeni-ad ya da api.example.com` : 'api.example.com'}
            />
          </Field>
        </div>
        <Button type="submit" loading={busy === 'add'} disabled={!domain || !!busy}>
          Ekle
        </Button>
      </form>
      <ErrorBox error={err} />
      {p.statusMessage && /^Ana (adres|alan adı)/.test(p.statusMessage) && (
        <Notice tone="warn">{p.statusMessage}</Notice>
      )}
    </SettingsSection>
  );
}
