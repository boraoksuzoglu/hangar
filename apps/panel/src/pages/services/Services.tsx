// The list of services.

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { api } from '../../lib/api.ts';
import { formatDate } from '../../i18n/format.ts';
import { useAppState } from '../../lib/app-state.ts';
import { BrandLogo, brandGlow } from '../../components/brands.tsx';
import { GroupFilter, GroupTag, matchGroup } from '../../components/groups/index.ts';
import {
  Button,
  EmptyState,
  ErrorBox,
  KindIcon,
  LoadGate,
  StatusBadge,
  usePoll,
  KIND_COLOR,
  TelemetryCard,
  splitMem,
  isReadyApp,
} from '../../components/ui/index.ts';
import { type ServiceItem } from './shared.tsx';
import { NewService } from './NewService.tsx';

export function ServicesPage() {
  const { t } = useTranslation(['services', 'common']);
  const { state } = useAppState();
  const { data, error, reload } = usePoll(() => api<{ services: ServiceItem[] }>('/services'), 5000);
  const [newParams, setNewParams] = useSearchParams();
  const navigate = useNavigate();
  // ?new=1 opens the picker, ?new=<template> that template's form.
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    const v = newParams.get('new');
    if (!v) return;
    setOpen(v);
    setNewParams({}, { replace: true });
  }, [newParams, setNewParams]);
  const [group, setGroup] = useState('');
  // Ready-made web apps are listed with the apps.
  const all = (data?.services ?? []).filter((s) => !isReadyApp(s));
  const shown = all.filter((s) => matchGroup(s, group));
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-4xl font-light tracking-tight">{t('list.title')}</h1>
          <p className="max-w-2xl text-sm text-muted">{t('list.desc')}</p>
        </div>
        <Button variant="primary" onClick={() => setOpen('1')}>
          {t('list.new')}
        </Button>
      </div>
      {all.length > 0 && <GroupFilter items={all} value={group} onChange={setGroup} onGroupsChange={reload} />}
      {data && <ErrorBox error={error} />}
      {!data ? (
        <LoadGate error={error} onRetry={reload} variant="cards" />
      ) : all.length === 0 ? (
        <EmptyState
          icon={<KindIcon kind="service" size={20} />}
          title={t('list.empty')}
          description={t('list.emptyHint')}
          action={{ label: t('list.new'), onClick: () => setOpen('1') }}
        />
      ) : shown.length === 0 ? (
        <EmptyState
          size="compact"
          icon="search"
          title={t('list.emptyGroup')}
          action={{ label: t('common:actions.showAll'), onClick: () => setGroup('') }}
        />
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {shown.map((s) => (
            <Link key={s.slug} to={`/services/${s.slug}`}>
              <TelemetryCard
                color={brandGlow(s.template, KIND_COLOR.service)}
                icon={<BrandLogo id={s.template} size={18} />}
                title={s.name}
                subtitle={`${s.domain ?? `${s.templateName} · ${s.slug}`}${s.serverName ? ` · ${s.serverName}` : ''}`}
                status={<StatusBadge status={s.status} />}
                badge={
                  <>
                    <GroupTag group={s.group} />
                    {s.public && (
                      <span className="rounded-pill bg-[var(--warn)]/15 px-2 py-1 text-[11px] text-[var(--warn)]">
                        {t('list.publicPort')}
                      </span>
                    )}
                  </>
                }
                value={splitMem(s.memBytes)[0]}
                unit={splitMem(s.memBytes)[1]}
                label={t('common:fields.memory')}
                meta={
                  <>
                    {s.lastBackupAt !== undefined && (
                      <div>
                        {s.lastBackupAt
                          ? t('list.lastBackup', { date: formatDate(s.lastBackupAt, 'date') })
                          : t('list.noBackup')}
                      </div>
                    )}
                    {state.user?.role === 'admin' && s.ownerEmail && <div className="truncate">{s.ownerEmail}</div>}
                  </>
                }
              />
            </Link>
          ))}
        </div>
      )}
      <NewService
        open={open}
        onClose={() => setOpen(null)}
        onCreated={reload}
        onReadyApp={(id) => navigate(`/apps?new=${encodeURIComponent(id)}`, { replace: true })}
      />
    </div>
  );
}
