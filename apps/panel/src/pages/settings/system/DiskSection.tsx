// Disk space and clean-up.

import { useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { api, errorText, fmtBytes } from '../../../lib/api.ts';
import { Button, ErrorBox } from '../../../components/ui/index.ts';
import { type Disk, type Cleanup, Section, when } from './shared.tsx';

// Cleanup steps (server ids) and Docker's `system df` types → their keys.
type Step = 'danglingImages' | 'oldImages' | 'appBuildCache' | 'buildCache' | 'buildLogs';

const STEPS: Record<string, Step> = {
  'dangling-images': 'danglingImages',
  'old-images': 'oldImages',
  'app-build-cache': 'appBuildCache',
  'build-cache': 'buildCache',
  'build-logs': 'buildLogs',
};

type DockerType = 'images' | 'containers' | 'volumes' | 'buildCache';

const TYPES: Record<string, DockerType> = {
  Images: 'images',
  Containers: 'containers',
  'Local Volumes': 'volumes',
  'Build Cache': 'buildCache',
};

export function DiskSection({
  name,
  server,
  disk,
  cleanup,
  reload,
}: {
  name: string | null;
  server: number;
  disk: Disk | null;
  cleanup: Cleanup | null;
  reload: () => void;
}) {
  const { t } = useTranslation(['settings-system', 'common']);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [result, setResult] = useState<Cleanup | null>(null);
  const d = disk;
  const reclaim = d?.docker.reduce((a, x) => a + x.reclaimable, 0) ?? 0;
  const last = result ?? cleanup;
  const run = async () => {
    setBusy(true);
    setErr(null);
    try {
      setResult(await api<Cleanup>(`/system/cleanup?server=${server}`, { method: 'POST' }));
      reload();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const used = d?.disk ? d.disk.total - d.disk.free : 0;
  return (
    <Section
      title={name ? t('disk.titleOf', { name }) : t('disk.title')}
      desc={t('disk.desc')}
      right={
        <Button onClick={run} loading={busy}>
          {t('disk.cleanNow')}
        </Button>
      }
    >
      {d?.disk && (
        <div className="space-y-1.5">
          <div className="flex items-baseline justify-between text-sm">
            <span>
              <span className="num text-3xl">{fmtBytes(used)}</span>{' '}
              <span className="text-muted">{t('disk.ofTotal', { total: fmtBytes(d.disk.total) })}</span>
            </span>
            <span className="text-xs text-muted">{t('disk.free', { size: fmtBytes(d.disk.free) })}</span>
          </div>
          <div className="h-2 overflow-hidden rounded-full bg-surface-3">
            <div
              className="h-full rounded-full bg-[var(--text)]/60"
              style={{ width: `${(100 * used) / d.disk.total}%` }}
            />
          </div>
        </div>
      )}
      {d && (
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-muted">
            <tr className="border-b border-line">
              <th className="py-1.5">{t('disk.table.docker')}</th>
              <th className="py-1.5 text-right">{t('disk.table.count')}</th>
              <th className="py-1.5 text-right">{t('disk.table.size')}</th>
              <th className="py-1.5 text-right">{t('disk.table.reclaimable')}</th>
            </tr>
          </thead>
          <tbody>
            {d.docker.map((x) => (
              <tr key={x.type} className="border-b border-line last:border-0">
                <td className="py-1.5">{Object.hasOwn(TYPES, x.type) ? t(`disk.types.${TYPES[x.type]}`) : x.type}</td>
                <td className="py-1.5 text-right tabular-nums text-muted">
                  {x.active}/{x.total}
                </td>
                <td className="py-1.5 text-right tabular-nums">{fmtBytes(x.bytes)}</td>
                <td className="py-1.5 text-right tabular-nums text-muted">{fmtBytes(x.reclaimable)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {d && <p className="text-xs text-muted">{t('disk.reclaimNote', { size: fmtBytes(reclaim) })}</p>}
      {last && (
        <div className="space-y-1.5 rounded-inner bg-surface-1 p-4">
          <div className="text-sm">
            <Trans
              t={t}
              i18nKey="disk.lastCleanup"
              values={{ time: when(last.at), size: fmtBytes(last.freed) }}
              components={{
                b: <span className="font-medium" />,
                freed: <span className="text-[var(--accent-text)]" />,
              }}
            />
          </div>
          {last.report.map((r) => (
            <div key={r.step} className="flex items-baseline justify-between gap-3 text-xs">
              <span className="text-muted">
                {Object.hasOwn(STEPS, r.step) ? t(`disk.steps.${STEPS[r.step]}`) : r.step}
              </span>
              <span className="tabular-nums">{fmtBytes(r.freed)}</span>
            </div>
          ))}
        </div>
      )}
      <ErrorBox error={err} />
    </Section>
  );
}
