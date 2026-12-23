// Projects, apps and services: colours, icons, links, where they run.

import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../lib/api.ts';
import { usePoll } from './usePoll.ts';
import { Field } from './Fields.tsx';
import { chipClass } from './Choices.tsx';

// Entity card (projects, apps, services): identity colour glow, big thin
// number, status in the corner.
export const KIND_COLOR = { supabase: '#338ced', app: '#e76624', service: '#00a888' } as const;

// One-click templates come in two kinds. A template with category "app"
// (Umami, Plausible, Uptime Kuma…) is a ready-made web app: the panel lists
// it with the apps and opens it under /apps/ready/<slug>. Every other
// category (databases, queues, caches, storage…) is a service: infrastructure
// the apps use behind the scenes, under Services. A new template lands in the
// right place by its service.json alone.
export const isReadyApp = (x: { category?: string | null } | null | undefined) => x?.category === 'app';

export const readyAppPath = (slug: string) => `/apps/ready/${slug}`;

export const servicePath = (x: { slug: string; category?: string | null }) =>
  isReadyApp(x) ? readyAppPath(x.slug) : `/services/${x.slug}`;

/** The small "ready-made" badge on a ready-made app. */
export function ReadyBadge() {
  const { t } = useTranslation('common');
  return (
    <span
      className="rounded-pill border border-[var(--line)] bg-surface-2 px-2 py-1 text-[11px] text-[var(--text)]/80"
      title={t('readyBadge.title')}
    >
      {t('readyBadge.label')}
    </span>
  );
}

export function KindIcon({ kind, size = 16 }: { kind: 'supabase' | 'app' | 'service'; size?: number }) {
  const p = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  };
  if (kind === 'supabase')
    return (
      <svg {...p}>
        <path d="M13 3 5 14h7l-1 7 8-11h-7z" />
      </svg>
    );
  if (kind === 'app')
    return (
      <svg {...p}>
        <rect x="3" y="5" width="18" height="14" rx="3" />
        <path d="M3 9h18" />
      </svg>
    );
  return (
    <svg {...p}>
      <ellipse cx="12" cy="6" rx="7" ry="3" />
      <path d="M5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3" />
    </svg>
  );
}

/** "Which server" for a new app or service; renders nothing on a single-server Hangar. */
// A member with a quota sees only the servers it allows (mainAllowed false:
// "" means "the first allowed one", which the server picks).
export function ServerPicker({
  value,
  onChange,
  hint,
}: {
  value: string;
  onChange: (v: string) => void;
  hint?: string;
}) {
  const { t } = useTranslation('common');
  const { data } = usePoll(
    () =>
      api<{
        main: string;
        mainNamed?: boolean;
        mainAllowed?: boolean;
        servers: { name: string; online: boolean; arch: string | null }[];
      }>('/servers/choices'),
    0,
  );
  const mainAllowed = data?.mainAllowed !== false;
  useEffect(() => {
    if (data && !mainAllowed && !value && data.servers.some((s) => s.online))
      onChange(data.servers.find((s) => s.online)!.name);
  }, [data, mainAllowed, value, onChange]);
  if (!data?.servers.length || (!mainAllowed && data.servers.length < 2)) return null;
  const opts = [
    ...(mainAllowed
      ? [{ name: '', label: data.mainNamed === false ? t('serverPicker.main') : data.main, online: true }]
      : []),
    ...data.servers.map((s) => ({
      name: s.name,
      label: `${s.name}${s.arch ? ` · ${s.arch === 'arm64' ? 'ARM' : s.arch === 'x64' ? 'x86' : s.arch}` : ''}`,
      online: s.online,
    })),
  ];
  return (
    <Field label={t('serverPicker.label')} hint={hint} group>
      <div className="flex flex-wrap gap-1.5">
        {opts.map((o) => (
          <button
            key={o.name || 'main'}
            type="button"
            disabled={!o.online}
            onClick={() => onChange(o.name)}
            className={chipClass(value === o.name)}
          >
            <span className="h-1.5 w-1.5 rounded-full" style={{ background: o.online ? 'var(--ok)' : 'var(--bad)' }} />
            {o.label}
          </button>
        ))}
      </div>
    </Field>
  );
}
