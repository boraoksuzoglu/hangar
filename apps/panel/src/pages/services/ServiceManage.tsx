// Containers, size, stopping and deleting.

import { useEffect, useState, type FormEvent } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { FailoverCard } from '../../components/Failover.tsx';
import { MoveCard } from '../../components/MoveCard.tsx';
import { useNavigate } from 'react-router';
import { api, errorText, fmtMem } from '../../lib/api.ts';
import { formatMb, formatNumber } from '../../i18n/format.ts';
import { SizePicker, useServiceTexts } from './ServiceSize.tsx';
import { cpuHint, useMyQuota } from '../../components/Quota.tsx';
import {
  Button,
  EmptyState,
  ErrorBox,
  Field,
  LogBox,
  Modal,
  Notice,
  Toggle,
  usePoll,
  isReadyApp,
} from '../../components/ui/index.ts';
import { type Detail, Section, type Template } from './shared.tsx';

export function Containers({ slug, d }: { slug: string; d: Detail }) {
  const { t } = useTranslation('services');
  const [logOf, setLogOf] = useState<string | null>(null);
  const logs = usePoll(
    () => (logOf ? api<{ text: string }>(`/services/${slug}/logs/${logOf}?lines=300`) : Promise.resolve({ text: '' })),
    logOf ? 5000 : 0,
    [logOf],
  );
  return (
    <Section id="svc-containers" wide title={t('containers.title')} desc={t('containers.desc')}>
      {d.containers.length === 0 && <EmptyState size="compact" icon="layers" title={t('containers.empty')} />}
      <table className="w-full text-sm">
        <tbody>
          {d.containers.map((c) => (
            <tr key={c.service} className="border-b border-line last:border-0">
              <td className="py-2 font-medium">{c.service}</td>
              <td className="py-2 text-muted">{c.status}</td>
              <td className="py-2 text-right text-muted">{fmtMem(c.memBytes)}</td>
              <td className="py-2 text-right">
                <Button variant="ghost" onClick={() => setLogOf(logOf === c.service ? null : c.service)}>
                  {logOf === c.service ? t('containers.hideLog') : t('containers.log')}
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {logOf && <LogBox className="max-h-[50vh]">{logs.data?.text || t('containers.noLog')}</LogBox>}
    </Section>
  );
}

// A Docker memory limit ("512m", "2g") as a size; the raw value if it has another form.
const dockerMem = (v: string) => {
  const m = /^(\d+(?:\.\d+)?)([mg])$/i.exec(v);
  return m ? formatMb(Number(m[1]) * (m[2].toLowerCase() === 'g' ? 1024 : 1)) : v;
};

export function SizeSection({ d, reload }: { d: Detail; reload: () => void }) {
  const { t } = useTranslation(['services', 'common']);
  const texts = useServiceTexts();
  const s = d.service;
  const { data } = usePoll(() => api<{ templates: Template[] }>('/service-templates'), 0);
  const tpl = data?.templates.find((x) => x.id === s.template);
  const cur = d.size ?? { size: null, mode: null, memory: null };
  const [size, setSize] = useState(cur.size ?? '');
  const [mode, setMode] = useState(cur.mode ?? '');
  const curCpus = s.cpus == null ? '' : String(s.cpus);
  // The CPU field shows the decimal separator of the language in use ("0.5" · "0,5").
  const sep = formatNumber(1.5).replace(/\d/g, '');
  const [cpus, setCpus] = useState(curCpus.replace('.', sep));
  const myQuota = useMyQuota();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    setSize(cur.size ?? '');
    setMode(cur.mode ?? tpl?.defaultMode ?? '');
  }, [cur.size, cur.mode, tpl?.defaultMode]);
  useEffect(() => setCpus(curCpus.replace('.', sep)), [curCpus, sep]);
  if (!tpl?.sizes) return null;
  const preset = tpl.sizes.find((p) => p.id === cur.size);
  const curMode = tpl.modes?.find((m) => m.id === cur.mode);
  const cpuChanged = cpus.trim().replace(',', '.') !== curCpus;
  const changed = !!size && (size !== cur.size || (!!tpl.modes && mode !== (cur.mode ?? '')) || cpuChanged);
  const apply = async () => {
    setBusy(true);
    setErr(null);
    try {
      const c = cpus.trim().replace(',', '.');
      await api(`/services/${s.slug}/size`, {
        method: 'PUT',
        body: { size, ...(tpl.modes ? { mode } : {}), ...(cpuChanged ? { cpus: c ? Number(c) : null } : {}) },
      });
      reload();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section
      id="svc-size"
      title={t('size.title')}
      desc={
        preset ? (
          <>
            <Trans
              t={t}
              i18nKey="size.current"
              values={{ size: texts.sizeLabel(preset), memory: preset.mb ? formatMb(preset.mb) : t('size.noLimit') }}
              components={{ b: <b /> }}
            />
            {curMode && <> · {texts.modeLabel(tpl.id, curMode)}</>}
          </>
        ) : cur.memory ? (
          t('size.legacyMemory', { memory: dockerMem(cur.memory) })
        ) : (
          t('size.legacy')
        )
      }
    >
      <SizePicker t={tpl} size={size} mode={mode} onSize={setSize} onMode={setMode} disabled={busy || s.busy} />
      <Field
        label={t('size.cpu')}
        hint={cpuHint(myQuota, t('size.cpuHint', { a: formatNumber(0.5), b: formatNumber(1) }))}
      >
        <input
          className="max-w-40"
          inputMode="decimal"
          value={cpus}
          onChange={(e) => setCpus(e.target.value.replace(/[^\d.,]/g, ''))}
          placeholder={t('size.noLimit')}
          disabled={busy || s.busy}
        />
      </Field>
      {tpl.tuning && tpl.tuning.length > 0 && (
        <details className="text-xs text-muted">
          <summary className="cursor-pointer select-none">{t('size.details')}</summary>
          <ul className="mt-1.5 list-disc space-y-0.5 pl-5">
            {texts.tuning(tpl.id, tpl.tuning).map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        </details>
      )}
      {changed && (
        <Notice tone="warn">{s.status === 'running' ? t('size.restartNote') : t('size.nextStartNote')}</Notice>
      )}
      <ErrorBox error={err} />
      <div className="flex justify-end">
        <Button
          variant="primary"
          onClick={apply}
          loading={busy}
          disabled={!changed || s.busy || !['running', 'stopped', 'error'].includes(s.status)}
        >
          {t('common:actions.apply')}
        </Button>
      </div>
    </Section>
  );
}

export function ManageSection({ d, reload }: { d: Detail; reload: () => void }) {
  const { t } = useTranslation(['services', 'common']);
  const s = d.service;
  const ready = isReadyApp(s);
  const navigate = useNavigate();
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [domain, setDomain] = useState(s.domain ?? '');
  const [del, setDel] = useState(false);
  const [confirm, setConfirm] = useState('');
  // Only offered when the last delete stopped (its last backup failed).
  const [skipBackup, setSkipBackup] = useState(false);

  const saveDomain = async (e: FormEvent) => {
    e.preventDefault();
    setBusy('domain');
    setErr(null);
    try {
      await api(`/services/${s.slug}`, { method: 'PATCH', body: { domain } });
      reload();
    } catch (e2) {
      setErr(errorText(e2));
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
      {isReadyApp(s) && s.domain !== null && (
        <Section id="svc-domain" title={t('common:fields.domain')} desc={t('domain.desc')}>
          <form className="flex flex-wrap items-end gap-2" onSubmit={saveDomain}>
            <Field label={t('common:fields.domain')}>
              <input className="w-72" value={domain} onChange={(e) => setDomain(e.target.value.toLowerCase().trim())} />
            </Field>
            <Button type="submit" loading={busy === 'domain'} disabled={domain === s.domain}>
              {t('common:actions.save')}
            </Button>
          </form>
          <ErrorBox error={err} />
        </Section>
      )}
      <FailoverCard id="svc-failover" kind="service" slug={s.slug} onChange={reload} />
      <MoveCard id="svc-move" kind="service" slug={s.slug} current={s.serverName ?? null} readyApp={ready} />
      <Section
        id="svc-delete"
        title={t(ready ? 'delete.titleApp' : 'delete.title')}
        desc={t(ready ? 'delete.descApp' : 'delete.desc')}
      >
        <div>
          <Button variant="danger" onClick={() => setDel(true)} disabled={s.busy}>
            {t(ready ? 'delete.titleApp' : 'delete.title')}
          </Button>
          {d.linkedApps.length > 0 && <span className="ml-3 text-xs text-muted">{t('delete.linked')}</span>}
        </div>
        <Modal open={del} onClose={() => setDel(false)} title={t('common:confirm.delete', { name: s.name })}>
          <form
            className="space-y-4"
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy('delete');
              setErr(null);
              try {
                await api(`/services/${s.slug}`, {
                  method: 'DELETE',
                  body: { confirm, ...(skipBackup ? { skipBackup: true } : {}) },
                });
                navigate(ready ? '/apps' : '/services');
              } catch (e2) {
                setErr(errorText(e2));
              } finally {
                setBusy(null);
              }
            }}
          >
            <Notice tone="warn">{t(ready ? 'delete.noticeApp' : 'delete.notice')}</Notice>
            <Field label={t('delete.confirmLabel', { slug: s.slug })}>
              <input value={confirm} onChange={(e) => setConfirm(e.target.value)} autoFocus />
            </Field>
            {s.status === 'error' && (
              <Toggle
                checked={skipBackup}
                onChange={setSkipBackup}
                label={t('delete.skipBackup')}
                hint={t('delete.skipBackupHint')}
              />
            )}
            <ErrorBox error={err} />
            <div className="flex justify-end gap-2">
              <Button type="button" onClick={() => setDel(false)}>
                {t('common:actions.cancel')}
              </Button>
              <Button variant="danger" type="submit" disabled={confirm !== s.slug} loading={busy === 'delete'}>
                {t('delete.submit')}
              </Button>
            </div>
          </form>
        </Modal>
      </Section>
    </>
  );
}
