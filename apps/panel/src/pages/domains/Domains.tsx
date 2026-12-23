// The domains of a Supabase project.

import { useState, type FormEvent } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { api, errorText, type Project } from '../../lib/api.ts';
import { useAppState } from '../../lib/app-state.ts';
import { DomainCheck, fullDomain } from '../../components/DomainCheck.tsx';
import {
  ask,
  Button,
  EmptyState,
  ErrorBox,
  Field,
  LoadGate,
  Notice,
  SettingsSection,
  usePoll,
} from '../../components/ui/index.ts';

type DomainRow = {
  domain: string;
  primary: boolean;
  status: { state: string; message: string } | null;
  dns: { state: string; message: string } | null;
};

export function DomainsSection({ p, id }: { p: Project; id?: string }) {
  const { t } = useTranslation(['projects', 'common']);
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
      setErr(errorText(e));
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
      title={t('domains.title')}
      desc={
        <>
          {t('domains.desc')}{' '}
          {state.domainSuffix ? (
            <Trans
              t={t}
              i18nKey="domains.dnsFirstSuffix"
              values={{ suffix: state.domainSuffix }}
              components={{ code: <code /> }}
            />
          ) : (
            t('domains.dnsFirst')
          )}
        </>
      }
    >
      {!data ? (
        <LoadGate error={error} onRetry={reload} variant="rows" count={2} />
      ) : data.domains.length === 0 ? (
        <EmptyState size="compact" icon="globe" title={t('domains.empty')} description={t('domains.emptyHint')} />
      ) : (
        <table className="w-full text-sm">
          <tbody>
            {data.domains.map((d) => (
              <tr key={d.domain} className="border-b border-line last:border-0">
                <td className="py-2">
                  {d.domain}{' '}
                  {d.primary && (
                    <span className="ml-1 rounded-pill bg-brand-500/15 px-1.5 py-0.5 text-xs">
                      {t('domains.primary')}
                    </span>
                  )}
                </td>
                <td className="py-2 text-xs text-muted">
                  {d.dns?.state === 'error' && (
                    <div className="text-[var(--warn-text)]">{t('domains.dnsError', { message: d.dns.message })}</div>
                  )}
                  {!d.status
                    ? t('domains.waiting')
                    : d.status.state === 'ok'
                      ? t('domains.httpsReady')
                      : d.status.state === 'pending'
                        ? d.status.message
                        : t('domains.problem', { message: d.status.message })}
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
                            title: t('domains.makePrimaryTitle', { domain: d.domain }),
                            body: t('domains.makePrimaryBody'),
                            confirm: t('domains.makePrimary'),
                            danger: false,
                          })) &&
                          act(`p-${d.domain}`, () =>
                            api(`/projects/${p.slug}/domains/primary`, { method: 'PUT', body: { domain: d.domain } }),
                          )
                        }
                      >
                        {t('domains.makePrimary')}
                      </Button>
                      <Button
                        variant="ghost"
                        loading={busy === `r-${d.domain}`}
                        disabled={!!busy}
                        onClick={async () =>
                          (await ask({
                            title: t('common:confirm.remove', { name: d.domain }),
                            body: t('domains.removeBody'),
                            confirm: t('common:actions.remove'),
                          })) &&
                          act(`r-${d.domain}`, () =>
                            api(`/projects/${p.slug}/domains/${encodeURIComponent(d.domain)}`, { method: 'DELETE' }),
                          )
                        }
                      >
                        {t('common:actions.remove')}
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
          <Field label={t('domains.add')}>
            <input
              value={domain}
              onChange={(e) => setDomain(e.target.value.toLowerCase().trim())}
              placeholder={state.domainSuffix ? t('domains.addPlaceholder') : 'api.example.com'}
            />
          </Field>
        </div>
        <Button type="submit" loading={busy === 'add'} disabled={!domain || !!busy}>
          {t('common:actions.add')}
        </Button>
      </form>
      <ErrorBox error={err} />
      {p.primaryDomainChanged && p.domain && (
        <Notice tone="warn">
          {t('domains.primaryChanged', { domain: p.domain, url: `https://${p.domain}/auth/v1/callback` })}
        </Notice>
      )}
    </SettingsSection>
  );
}
