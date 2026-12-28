// Details of the chosen resource.

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { api, errorText } from '../../lib/api.ts';
import { formatNumber, memParts } from '../../i18n/format.ts';
import { Button, Dot, StatusBadge, statusColor } from '../../components/ui/index.ts';
import { type Node, KIND } from './model.ts';
import { NodeIcon } from './NodeIcon.tsx';

export function Inspector({
  n,
  nodes,
  onClose,
  onSelect,
  reload,
}: {
  n: Node;
  nodes: Node[];
  onClose: () => void;
  onSelect: (id: string) => void;
  reload: () => void;
}) {
  const { t } = useTranslation(['overview', 'common']);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  // The outcome of a restart: done (a translated note) or the error's text.
  const [msg, setMsg] = useState<{ done: true } | { error: string } | null>(null);
  useEffect(() => {
    setConfirm(false);
    setMsg(null);
  }, [n.id]);
  const linkedTo = n.links.map((l) => nodes.find((x) => x.id === l)).filter((x): x is Node => !!x);
  const usedBy = nodes.filter((x) => x.links.includes(n.id));
  const kindLabel = t(n.ready ? 'kind.ready' : `kind.${n.kind}`);
  const restartPath = n.vpn
    ? null
    : n.kind === 'supabase'
      ? `/projects/${n.slug}/actions/restart`
      : n.ready || n.kind === 'service'
        ? `/services/${n.slug}/actions/restart`
        : n.kind === 'app'
          ? `/apps/${n.slug}/actions/restart`
          : null;
  const restart = async () => {
    if (!restartPath) return;
    if (!confirm) return setConfirm(true);
    setBusy(true);
    setMsg(null);
    try {
      await api(restartPath, { method: 'POST' });
      setMsg({ done: true });
      setConfirm(false);
      reload();
    } catch (e) {
      setMsg({ error: errorText(e) });
    } finally {
      setBusy(false);
    }
  };
  const color = KIND[n.kind].color;
  const [memV, memU] = n.mem ? memParts(n.mem) : ['—', ''];
  return (
    <div className="glass rise relative overflow-hidden rounded-card">
      <div
        className="pointer-events-none absolute -top-24 -right-16 h-56 w-56 rounded-full blur-3xl"
        style={{ background: color, opacity: 0.22 }}
      />
      <div className="relative space-y-5 p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="eyebrow flex items-center gap-1.5" style={{ color }}>
              <NodeIcon n={n} size={13} />
              {kindLabel}
            </div>
            <div className="mt-1.5 truncate text-[26px] leading-tight font-light tracking-tight">{n.name}</div>
            <div className="truncate text-sm text-muted">{n.sub}</div>
          </div>
          <button
            className="grid h-8 w-8 shrink-0 place-items-center rounded-control-sm text-muted hover:bg-surface-4 hover:text-strong"
            onClick={onClose}
            aria-label={t('common:actions.close')}
          >
            ✕
          </button>
        </div>
        {n.kind !== 'other' && <StatusBadge status={n.status} />}
        {n.problem && (
          <div className="rounded-inner border border-[var(--bad)]/30 bg-[var(--bad)]/[0.08] px-3 py-2 text-[13px]">
            {n.problem.replace(/<[^>]+>/g, '')}
          </div>
        )}
        <div className="grid grid-cols-3 gap-2">
          <div>
            <div className="eyebrow">{t('common:fields.memory')}</div>
            <div className="num text-[28px] leading-tight">
              {memV}
              <span className="text-sm text-muted"> {memU}</span>
            </div>
          </div>
          <div>
            <div className="eyebrow">{t('cpu')}</div>
            <div className="num text-[28px] leading-tight">
              {formatNumber(n.cpu, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}
              <span className="text-sm text-muted">%</span>
            </div>
          </div>
          <div>
            <div className="eyebrow">{t('inspector.containers')}</div>
            <div className="num text-[28px] leading-tight">{n.containers}</div>
          </div>
        </div>
        {(linkedTo.length > 0 || usedBy.length > 0) && (
          <div className="space-y-1.5">
            <div className="eyebrow">{t(linkedTo.length ? 'inspector.links' : 'inspector.usedBy')}</div>
            {(linkedTo.length ? linkedTo : usedBy).map((x) => (
              <button
                key={x.id}
                onClick={() => onSelect(x.id)}
                className="flex w-full items-center gap-2.5 rounded-row bg-surface-1 px-3 py-2 text-left text-[13px] hover:bg-surface-3"
              >
                <NodeIcon n={x} size={15} />
                <span className="truncate">{x.name}</span>
                <Dot color={statusColor(x.status)} size={6} />
                <span className="ml-auto text-[var(--cyan)]">↗</span>
              </button>
            ))}
          </div>
        )}
        {msg && <div className="text-[13px] text-muted">{'error' in msg ? msg.error : t('inspector.restarting')}</div>}
        <div className="flex gap-2">
          {n.to && (
            <Link to={n.to} className="flex-1">
              <Button variant="primary" className="w-full">
                {t('inspector.openArrow')}
              </Button>
            </Link>
          )}
          {restartPath && n.status === 'running' && (
            <Button
              onClick={restart}
              loading={busy}
              className={confirm ? '!border-[var(--warn)]/60 !text-[var(--warn)]' : ''}
            >
              {confirm ? t('inspector.areYouSure') : t('common:actions.restart')}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
