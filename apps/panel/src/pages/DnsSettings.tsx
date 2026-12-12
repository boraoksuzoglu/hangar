// i18n-pending: domains — strings here are not translated yet; translate them, then delete this line.
import { useState, type FormEvent, type ReactNode } from 'react';
import { api } from '../api.ts';
import { BrandLogo } from '../brands.tsx';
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
} from '../ui.tsx';
import { DomainCheck } from '../DomainCheck.tsx';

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

// Title and text on the left, the content in a card on the right (as in Ayarlar).
function Section({ title, desc, children }: { title: ReactNode; desc?: ReactNode; children: ReactNode }) {
  return (
    <SettingsSection title={title} desc={desc}>
      {children}
    </SettingsSection>
  );
}

export function DnsSettingsPage() {
  const { data, error, reload } = usePoll(() => api<Overview>('/dns'), 15000);
  const [probe, setProbe] = useState('');
  const [server, setServer] = useState('');
  if (!data) return <LoadGate error={error} onRetry={reload} />;
  const many = data.servers.length > 1;
  return (
    <SettingsStack>
      <Section
        title={many ? "Sunucu IP'leri" : "Sunucu IP'si"}
        desc={
          many
            ? "Her alan adının DNS kaydı, onu sunan sunucunun IP'sini göstermeli. Cloudflare proxy'si açık olabilir."
            : "Alan adlarının DNS kaydı bu IP'yi göstermeli. Cloudflare proxy'si açık olabilir."
        }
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
                <div className="eyebrow">IPv4 (A kaydı)</div>
                <code className="num">{x.v4 ?? 'bulunamadı'}</code>
              </div>
              <div>
                <div className="eyebrow">IPv6 (AAAA kaydı)</div>
                <code className="num">{x.v6 ?? 'yok'}</code>
              </div>
            </div>
          ))}
        </div>
        <div className="space-y-2">
          <input
            value={probe}
            onChange={(e) => setProbe(e.target.value.toLowerCase().trim())}
            placeholder="Bir alan adını kontrol et: api.example.com"
          />
          {many && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-muted">Sunucu:</span>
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
      setOk(`Kaydedildi. Alan adları: ${r.zones.join(', ')}`);
      onChange();
    } catch (e2) {
      setErr((e2 as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section
      title={
        <span className="flex items-center gap-2">
          <BrandLogo id="cloudflare" size={16} /> Cloudflare ile otomatik DNS
        </span>
      }
      desc="Alan adın Cloudflare'deyse DNS kayıtları otomatik eklenir ve silinir. Elle eklediğin kayıtlara dokunulmaz."
    >
      {o.configured ? (
        <div className="space-y-3 text-sm">
          <div>
            ✓ Bağlı · <span className="text-muted">alan adları:</span> {o.zones.length ? o.zones.join(', ') : '—'}
          </div>
          {o.error && <ErrorBox error={o.error} />}
          {o.records.length > 0 && (
            <div>
              <div className="eyebrow mb-1">Otomatik eklenen kayıtlar</div>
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
            Aşağıdaki butonla Cloudflare'i aç; gerekli izinler hazır gelir. <b>Continue to summary → Create Token</b>'a
            bas.
          </li>
          <li>Oluşan anahtarı buraya yapıştır.</li>
        </ol>
      )}
      <form className="space-y-3" onSubmit={save}>
        <div className="flex flex-wrap gap-2">
          <a href={o.tokenUrl} target="_blank" rel="noreferrer" className={buttonClass()}>
            Cloudflare'de anahtar oluştur ↗
          </a>
          <SecretInput
            className="min-w-0 flex-1"
            value={token}
            onChange={(v) => setToken(v.trim())}
            placeholder={o.configured ? 'Yeni anahtar' : 'Cloudflare API anahtarı'}
          />
        </div>
        <Toggle
          checked={proxied}
          onChange={setProxied}
          label="Cloudflare proxy'sini aç"
          hint="Sunucu IP'si gizlenir; Cloudflare önbelleği ve koruması devreye girer. SSL/TLS modu “Full (strict)” olmalı."
        />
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
                    title: 'Cloudflare bağlantısı kaldırılsın mı?',
                    body: "Mevcut kayıtlar Cloudflare'de kalır; yeni kayıtlar artık otomatik eklenmez.",
                    confirm: 'Bağlantıyı kaldır',
                  }))
                )
                  return;
                await api('/dns/cloudflare', { method: 'DELETE' });
                onChange();
              }}
            >
              Bağlantıyı kaldır
            </Button>
          )}
          <Button variant="primary" type="submit" loading={busy} disabled={!o.configured && !token}>
            Kaydet
          </Button>
        </div>
      </form>
    </Section>
  );
}
