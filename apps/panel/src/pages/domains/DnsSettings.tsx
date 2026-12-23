// Domains → DNS: records that Hangar sets by itself.

import { useState, type FormEvent, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { api, errorText } from '../../lib/api.ts';
import { BrandLogo } from '../../components/brands.tsx';
import {
  ask,
  Button,
  buttonClass,
  chipClass,
  Dot,
  ErrorBox,
  LoadGate,
  Notice,
  SecretInput,
  SettingsSection,
  SettingsStack,
  Toggle,
  usePoll,
} from '../../components/ui/index.ts';
import { DomainCheck } from '../../components/DomainCheck.tsx';
import { formatList } from '../../i18n/format.ts';

type Overview = {
  configured: boolean;
  proxied: boolean;
  tokenUrl: string;
  zones: string[];
  error: string | null;
  ips: { v4: string | null; v6: string | null };
  servers: { name: string; label: string; online: boolean; v4: string | null; v6: string | null }[];
  records: { domain: string; status: { state: string; message: string } | null }[];
  problems: { domain: string; message: string }[];
};

// Title and text on the left, the content in a card on the right (as in Settings).
// Record states and problems (message) come from the server as they are.
function Section({ title, desc, children }: { title: ReactNode; desc?: ReactNode; children: ReactNode }) {
  return (
    <SettingsSection title={title} desc={desc}>
      {children}
    </SettingsSection>
  );
}

export function DnsSettingsPage() {
  const { t } = useTranslation(['domains', 'common']);
  const { data, error, reload } = usePoll(() => api<Overview>('/dns'), 15000);
  const [probe, setProbe] = useState('');
  const [server, setServer] = useState('');
  if (!data) return <LoadGate error={error} onRetry={reload} />;
  const many = data.servers.length > 1;
  return (
    <SettingsStack>
      <Section
        title={many ? t('dns.serverIps') : t('dns.serverIp')}
        desc={many ? t('dns.serverIpsDesc') : t('dns.serverIpDesc')}
      >
        <div className="space-y-3 text-sm">
          {data.servers.map((x) => (
            <div key={x.name || 'main'} className="flex flex-wrap items-end gap-x-6 gap-y-1">
              {many && (
                <div className="flex w-40 items-center gap-1.5 font-medium">
                  <Dot color={x.online ? 'var(--ok)' : 'var(--bad)'} size={6} />
                  {x.label}
                </div>
              )}
              <div>
                <div className="eyebrow">{t('dns.ipv4')}</div>
                <code className="num">{x.v4 ?? t('dns.notFound')}</code>
              </div>
              <div>
                <div className="eyebrow">{t('dns.ipv6')}</div>
                <code className="num">{x.v6 ?? t('common:values.none')}</code>
              </div>
            </div>
          ))}
        </div>
        <div className="space-y-2">
          <input
            value={probe}
            onChange={(e) => setProbe(e.target.value.toLowerCase().trim())}
            placeholder={t('dns.probe')}
          />
          {many && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-muted">{t('dns.server')}</span>
              {data.servers.map((x) => (
                <button
                  key={x.name || 'main'}
                  type="button"
                  disabled={!x.online}
                  onClick={() => setServer(x.name)}
                  className={chipClass(server === x.name)}
                >
                  {x.label}
                </button>
              ))}
            </div>
          )}
          <DomainCheck domain={probe} server={server} />
        </div>
      </Section>
      <CloudflareSection o={data} onChange={reload} />
    </SettingsStack>
  );
}

function CloudflareSection({ o, onChange }: { o: Overview; onChange: () => void }) {
  const { t } = useTranslation(['domains', 'common']);
  const [token, setToken] = useState('');
  const [proxied, setProxied] = useState(o.proxied);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const save = async (e?: FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    setErr(null);
    setOk(null);
    try {
      const r = await api<{ zones: string[] }>('/dns/cloudflare', { method: 'PUT', body: { token, proxied } });
      setToken('');
      setOk(t('dns.saved', { zones: formatList(r.zones) }));
      onChange();
    } catch (e2) {
      setErr(errorText(e2));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section
      title={
        <span className="flex items-center gap-2">
          <BrandLogo id="cloudflare" size={16} /> {t('dns.cloudflareTitle')}
        </span>
      }
      desc={t('dns.cloudflareDesc')}
    >
      {o.configured ? (
        <div className="space-y-3 text-sm">
          <div>
            <Trans
              t={t}
              i18nKey="dns.connected"
              values={{ zones: o.zones.length ? formatList(o.zones) : '—' }}
              components={{ muted: <span className="text-muted" /> }}
            />
          </div>
          {o.error && <ErrorBox error={o.error} />}
          {o.records.length > 0 && (
            <div>
              <div className="eyebrow mb-1">{t('dns.autoRecords')}</div>
              <ul className="space-y-1">
                {o.records.map((r) => (
                  <li key={r.domain} className="flex justify-between gap-3">
                    <span>{r.domain}</span>
                    <span className={`text-xs ${r.status?.state === 'error' ? 'text-[var(--bad)]' : 'text-muted'}`}>
                      {r.status?.message ?? ''}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {o.problems.length > 0 && (
            <Notice tone="warn">
              {o.problems.map((p) => (
                <div key={p.domain}>
                  {p.domain}: {p.message}
                </div>
              ))}
            </Notice>
          )}
        </div>
      ) : (
        <ol className="list-decimal space-y-1 pl-5 text-sm text-muted">
          <li>
            <Trans t={t} i18nKey="dns.step1" components={{ b: <b /> }} />
          </li>
          <li>{t('dns.step2')}</li>
        </ol>
      )}
      <form className="space-y-3" onSubmit={save}>
        <div className="flex flex-wrap gap-2">
          <a href={o.tokenUrl} target="_blank" rel="noreferrer" className={buttonClass()}>
            {t('dns.createToken')}
          </a>
          {/* basis-56: on a phone the field wraps under the button instead of being squeezed beside it. */}
          <SecretInput
            className="min-w-0 flex-1 basis-56"
            value={token}
            onChange={(v) => setToken(v.trim())}
            placeholder={o.configured ? t('dns.newToken') : t('dns.token')}
          />
        </div>
        <Toggle checked={proxied} onChange={setProxied} label={t('dns.proxy')} hint={t('dns.proxyHint')} />
        <ErrorBox error={err} />
        {ok && <Notice tone="ok">{ok}</Notice>}
        <div className="flex justify-end gap-2">
          {o.configured && (
            <Button
              type="button"
              variant="ghost"
              onClick={async () => {
                if (
                  !(await ask({
                    title: t('dns.disconnectTitle'),
                    body: t('dns.disconnectBody'),
                    confirm: t('dns.disconnect'),
                  }))
                )
                  return;
                setErr(null);
                try {
                  await api('/dns/cloudflare', { method: 'DELETE' });
                  onChange();
                } catch (e2) {
                  setErr(errorText(e2));
                }
              }}
            >
              {t('dns.disconnect')}
            </Button>
          )}
          <Button variant="primary" type="submit" loading={busy} disabled={!o.configured && !token}>
            {t('common:actions.save')}
          </Button>
        </div>
      </form>
    </Section>
  );
}
