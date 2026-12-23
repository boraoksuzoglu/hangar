// Settings → System: version, disk, logs.

import { useTranslation } from 'react-i18next';
import { api } from '../../lib/api.ts';
import { LoadGate, Notice, SettingsStack, usePoll } from '../../components/ui/index.ts';
import { type System } from './system/shared.tsx';
import { UpdateSection, ServersVersions } from './system/UpdateSection.tsx';
import { DiskSection } from './system/DiskSection.tsx';
import { LogsSection } from './system/LogsSection.tsx';

// ---------------- page ----------------

export function SystemPage() {
  const { t } = useTranslation(['settings-system', 'common']);
  const { data, error, reload } = usePoll(() => api<System>('/system'), 0);
  if (!data) return <LoadGate error={error} onRetry={reload} />;
  return (
    <SettingsStack>
      <UpdateSection v={data.version} info={data.hangar ?? null} last={data.update} reload={reload} />
      {!!data.servers?.length && (
        <ServersVersions servers={data.servers} main={data.version} info={data.hangar ?? null} reload={reload} />
      )}
      <DiskSection
        name={data.servers?.length ? (data.mainName ?? t('disk.mainServer')) : null}
        server={0}
        disk={data.disk}
        cleanup={data.cleanup}
        reload={reload}
      />
      {data.servers?.map((s) =>
        s.online ? (
          <DiskSection key={s.id} name={s.name} server={s.id} disk={s.disk} cleanup={s.cleanup} reload={reload} />
        ) : (
          <Notice key={s.id} tone="warn">
            {t('disk.offline', { name: s.name })}
          </Notice>
        ),
      )}
      <LogsSection data={data} reload={reload} />
    </SettingsStack>
  );
}
