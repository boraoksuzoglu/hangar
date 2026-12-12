// i18n-pending: projects — strings here are not translated yet; translate them, then delete this line.
import { useState } from 'react';
import { api, type Project } from '../api.ts';
import { Button, EmptyState, ErrorBox, LoadGate, Notice, SettingsSection, Toggle, usePoll } from '../ui.tsx';
import { CodeBlock } from '../CodeBlock.tsx';

type Plan = { id: string; empty: boolean; sql: string; actions: number; hazards: string[] };

// Staging -> live: show the schema changes of another project (a copy) as
// SQL and apply them here after a backup.
export function SchemaDiffSection({ p, id }: { p: Project; id?: string }) {
  const { data, error, reload } = usePoll(() => api<{ projects: Project[] }>('/projects'), 0);
  const [source, setSource] = useState('');
  const [plan, setPlan] = useState<Plan | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [allowLoss, setAllowLoss] = useState(false);
  const others = (data?.projects ?? []).filter((x) => x.slug !== p.slug && x.status === 'running');
  const dropsData = plan && /\bdrop\s+(table|column|schema)\b/i.test(plan.sql);
  const make = async () => {
    setBusy('plan');
    setErr(null);
    setDone(null);
    setPlan(null);
    try {
      setPlan(await api<Plan>(`/projects/${p.slug}/schema-diff`, { method: 'POST', body: { source } }));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const apply = async () => {
    const typed = prompt(`${p.name} veritabanına uygulanacak. Önce yedek alınır. Onay için "${p.slug}" yaz:`);
    if (typed !== p.slug) return;
    setBusy('apply');
    setErr(null);
    try {
      const r = await api<{ backup: string | null }>(`/projects/${p.slug}/schema-diff/${plan!.id}/apply`, {
        method: 'POST',
        body: { confirm: p.slug, source, allowDataLoss: allowLoss },
      });
      setDone(`Uygulandı.${r.backup ? ` Önceki hali yedeklendi: ${r.backup}` : ''}`);
      setPlan(null);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  return (
    <SettingsSection
      id={id}
      title="Kopyadaki şema değişikliklerini al"
      desc="Değişikliği bir kopyada dene, sonra şemayı bu projeye uygula. Veri taşınmaz."
    >
      {!data ? (
        <LoadGate error={error} onRetry={reload} variant="section" />
      ) : others.length === 0 ? (
        <EmptyState
          size="compact"
          icon="layers"
          title="Karşılaştırılacak çalışan bir proje yok"
          description="Önce projeyi kopyala."
        />
      ) : (
        <div className="flex flex-wrap gap-2">
          <select
            value={source}
            onChange={(e) => (setSource(e.target.value), setPlan(null))}
            className="!w-auto min-w-56"
          >
            <option value="">Kaynak proje…</option>
            {others.map((x) => (
              <option key={x.slug} value={x.slug}>
                {x.name} ({x.slug})
              </option>
            ))}
          </select>
          <Button onClick={make} loading={busy === 'plan'} disabled={!source}>
            Farkı göster
          </Button>
        </div>
      )}
      {plan && plan.empty && <Notice tone="ok">Fark yok, şemalar aynı.</Notice>}
      {plan && !plan.empty && (
        <>
          <div className="text-sm">
            <b className="num">{plan.actions}</b> değişiklik · {p.slug} ← {source}
          </div>
          <CodeBlock lang="sql" title="Uygulanacak SQL" maxHeight="24rem" code={plan.sql} />
          {dropsData && (
            <Notice tone="warn">
              Bu değişiklik tablo, kolon ya da şema siliyor. Silinen veriler kaybolur.
              <div className="mt-2">
                <Toggle checked={allowLoss} onChange={setAllowLoss} label="Veri kaybına izin ver" />
              </div>
            </Notice>
          )}
          <div className="flex justify-end">
            <Button variant="danger" onClick={apply} loading={busy === 'apply'} disabled={!!dropsData && !allowLoss}>
              {p.name} projesine uygula
            </Button>
          </div>
        </>
      )}
      <ErrorBox error={err} />
      {done && <Notice tone="ok">{done}</Notice>}
    </SettingsSection>
  );
}
