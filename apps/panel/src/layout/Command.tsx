// ⌘K: jump to any page, project, app or service, or start something new.
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { api, type Project } from '../lib/api.ts';
import { foldSearch } from '../i18n/format.ts';
import { vpnPath, type VpnItem } from '../pages/vpn/shared.ts';
import { useAppState } from '../lib/app-state.ts';
import { Dot, EmptyState, isReadyApp, servicePath, statusColor } from '../components/ui/index.ts';
import { BrandLogo, hasBrand } from '../components/brands.tsx';

type Item = {
  id: string;
  group: string;
  label: string;
  hint?: string;
  to: string;
  status?: string;
  keywords?: string;
  brand?: string | null;
};

// Pages and "new" actions. Labels, hints and search words are translated
// (nav:palette.pages.* / nav:palette.new.*); `tech` holds search words that
// are the same in every language (product and protocol names).
function pageItems(t: TFunction<['nav', 'common']>): Item[] {
  const pages = t('palette.groups.pages');
  const neu = t('palette.groups.new');
  const page = (id: string, to: string, label: string, hint?: string, keywords = '', tech = ''): Item => ({
    id,
    group: pages,
    label,
    hint,
    to,
    keywords: `${keywords} ${tech}`.trim(),
  });
  return [
    page('p:/', '/', t('palette.pages.overview.label')),
    page('p:/supabase', '/supabase', t('palette.pages.supabase.label')),
    page('p:/apps', '/apps', t('palette.pages.apps.label')),
    page(
      'p:/services',
      '/services',
      t('palette.pages.services.label'),
      t('palette.pages.services.hint'),
      t('palette.pages.services.keywords'),
      'postgres mariadb mysql mongodb redis',
    ),
    page(
      'p:/settings/ai',
      '/settings/ai',
      t('palette.pages.ai.label'),
      'MCP',
      t('palette.pages.ai.keywords'),
      'mcp token claude cursor',
    ),
    page(
      'p:/settings/users',
      '/settings/users',
      t('palette.pages.users.label'),
      t('palette.pages.users.hint'),
      t('palette.pages.users.keywords'),
    ),
    page(
      'p:/settings/security',
      '/settings/security',
      t('palette.pages.security.label'),
      undefined,
      t('palette.pages.security.keywords'),
      '2fa ip',
    ),
    page(
      'p:/settings/notifications',
      '/settings/notifications',
      t('palette.pages.notifications.label'),
      undefined,
      t('palette.pages.notifications.keywords'),
      'telegram webhook discord slack ntfy',
    ),
    page(
      'p:/settings/audit',
      '/settings/audit',
      t('palette.pages.audit.label'),
      undefined,
      t('palette.pages.audit.keywords'),
      'audit log',
    ),
    page(
      'p:/settings/backups',
      '/settings/backups',
      t('palette.pages.backups.label'),
      undefined,
      t('palette.pages.backups.keywords'),
      'backup r2 s3',
    ),
    page(
      'p:/settings/email',
      '/settings/email',
      t('palette.pages.email.label'),
      'SMTP',
      t('palette.pages.email.keywords'),
      'smtp',
    ),
    page(
      'p:/settings/uptime',
      '/settings/uptime',
      t('palette.pages.uptime.label'),
      undefined,
      t('palette.pages.uptime.keywords'),
      'uptime status monitor',
    ),
    page(
      'p:/domains',
      '/domains',
      t('palette.pages.domains.label'),
      t('palette.pages.domains.hint'),
      t('palette.pages.domains.keywords'),
      'domain dns',
    ),
    page(
      'p:/domains/dns',
      '/domains/dns',
      t('palette.pages.dns.label'),
      'Cloudflare DNS',
      t('palette.pages.dns.keywords'),
      'dns cloudflare',
    ),
    page(
      'p:/migrate',
      '/migrate',
      t('palette.pages.migrate.label'),
      'supabase.com ⇄ Hangar',
      t('palette.pages.migrate.keywords'),
      'migrate import export cloud',
    ),
    page(
      'p:/settings/system',
      '/settings/system',
      t('palette.pages.system.label'),
      t('palette.pages.system.hint'),
      t('palette.pages.system.keywords'),
      'update',
    ),
    page(
      'p:/account',
      '/account',
      t('palette.pages.account.label'),
      undefined,
      t('palette.pages.account.keywords'),
      'passkey',
    ),
    { id: 'a:new-project', group: neu, label: t('palette.new.project.label'), to: '/supabase?new=1' },
    {
      id: 'a:new-app',
      group: neu,
      label: t('palette.new.app.label'),
      hint: t('palette.new.app.hint'),
      to: '/apps?new=1',
      keywords: `${t('palette.new.app.keywords')} git wordpress umami plausible uptime kuma wireguard vpn`,
    },
    {
      id: 'a:new-service',
      group: neu,
      label: t('palette.new.service.label'),
      hint: 'Postgres, MongoDB, Redis…',
      to: '/services?new=1',
      keywords: `${t('palette.new.service.keywords')} database`,
    },
  ];
}

export function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t, i18n } = useTranslation(['nav', 'common']);
  const navigate = useNavigate();
  const { state } = useAppState();
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const [items, setItems] = useState<Item[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const admin = state.user?.role === 'admin';

  useEffect(() => {
    if (!open) return;
    setQ('');
    setSel(0);
    setTimeout(() => input.current?.focus(), 10);
    Promise.all([
      api<{ projects: Project[] }>('/projects').catch(() => ({ projects: [] })),
      api<{ apps: { slug: string; name: string; status: string; domain: string | null; framework?: string | null }[] }>(
        '/apps',
      ).catch(() => ({ apps: [] })),
      api<{
        services: {
          slug: string;
          name: string;
          status: string;
          template: string;
          templateName: string;
          category: string;
          domain: string | null;
        }[];
      }>('/services').catch(() => ({ services: [] })),
      admin ? api<{ vpns: VpnItem[] }>('/vpns').catch(() => ({ vpns: [] })) : { vpns: [] },
    ]).then(([p, a, s, v]) =>
      setItems([
        ...p.projects.map((x) => ({
          id: `sp:${x.slug}`,
          group: t('palette.groups.supabase'),
          label: x.name,
          hint: x.domain ?? x.slug,
          to: `/projects/${x.slug}`,
          status: x.status,
          keywords: x.slug,
          brand: 'supabase',
        })),
        ...a.apps.map((x) => ({
          id: `ap:${x.slug}`,
          group: t('palette.groups.apps'),
          label: x.name,
          hint: x.domain ?? x.slug,
          to: `/apps/${x.slug}`,
          status:
            x.status === 'live'
              ? 'running'
              : x.status === 'building'
                ? 'starting'
                : x.status === 'failed'
                  ? 'error'
                  : x.status,
          keywords: x.slug,
          brand: x.framework,
        })),
        // Ready-made web apps (Umami…) are listed with the apps.
        ...s.services.filter(isReadyApp).map((x) => ({
          id: `sv:${x.slug}`,
          group: t('palette.groups.apps'),
          label: x.name,
          hint: `${x.templateName} · ${t('palette.readyHint')}`,
          to: servicePath(x),
          status: x.status,
          keywords: `${x.slug} ${x.domain ?? ''} ${t('palette.readyHint')}`,
          brand: x.template,
        })),
        ...v.vpns.map((x) => ({
          id: `vpn:${x.id}`,
          group: t('palette.groups.apps'),
          label: 'WireGuard',
          hint: x.serverName ?? t('common:serverPicker.main'),
          to: vpnPath(x.id),
          status: x.active ? 'running' : 'stopped',
          keywords: 'vpn',
          brand: 'wireguard',
        })),
        ...s.services
          .filter((x) => !isReadyApp(x))
          .map((x) => ({
            id: `sv:${x.slug}`,
            group: t('palette.groups.services'),
            label: x.name,
            hint: `${x.templateName} · ${x.slug}`,
            to: servicePath(x),
            status: x.status,
            keywords: `${x.slug} ${x.templateName}`,
            brand: x.template,
          })),
      ]),
    );
    // The group names are in the language in use: built again when it changes.
  }, [open, i18n.resolvedLanguage]); // eslint-disable-line react-hooks/exhaustive-deps

  const shown = useMemo(() => {
    // A member sees only the pages it can open; Settings has just the AI tab for it.
    const pages = pageItems(t).filter(
      (p) =>
        admin ||
        !(
          p.id === 'p:/' ||
          p.id === 'p:/migrate' ||
          p.id === 'p:/domains/dns' ||
          (p.id.startsWith('p:/settings/') && p.id !== 'p:/settings/ai')
        ),
    );
    const all = [...items, ...pages];
    const needle = foldSearch(q.trim());
    if (!needle) return [...items.slice(0, 8), ...pages];
    return all
      .map((i) => {
        const hay = foldSearch(`${i.label} ${i.hint ?? ''} ${i.keywords ?? ''} ${i.group}`);
        const score = foldSearch(i.label).startsWith(needle)
          ? 0
          : hay.includes(needle)
            ? 1
            : needle.split(/\s+/).every((w) => hay.includes(w))
              ? 2
              : 9;
        return { i, score };
      })
      .filter((x) => x.score < 9)
      .sort((a, b) => a.score - b.score)
      .map((x) => x.i);
  }, [q, items, admin, t]);

  useEffect(() => setSel(0), [q]);
  useEffect(() => {
    list.current?.querySelector(`[data-i="${sel}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [sel]);

  if (!open) return null;
  const go = (i: Item | undefined) => {
    if (!i) return;
    onClose();
    navigate(i.to);
  };
  let lastGroup = '';
  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-start justify-center bg-overlay p-3 pt-[max(0.75rem,6vh)] backdrop-blur-sm sm:p-4 sm:pt-[12vh]"
      onMouseDown={onClose}
    >
      <div
        className="glass-strong rise w-full max-w-xl overflow-hidden rounded-sheet"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-3 border-b border-[var(--line)] px-5">
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="var(--accent-line)"
            strokeWidth="2.2"
            strokeLinecap="round"
          >
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
          <input
            ref={input}
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSel((s) => Math.min(s + 1, shown.length - 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSel((s) => Math.max(s - 1, 0));
              } else if (e.key === 'Enter') go(shown[sel]);
              else if (e.key === 'Escape') onClose();
            }}
            placeholder={t('palette.placeholder')}
            className="!rounded-none !border-0 !bg-transparent !px-0 !py-4 text-[15px] !shadow-none"
          />
          <kbd className="hidden rounded-code border border-[var(--line)] px-2 py-0.5 text-[11px] text-muted sm:inline">
            esc
          </kbd>
          <button
            type="button"
            onClick={onClose}
            className="grid h-8 w-8 shrink-0 place-items-center rounded-control-sm text-muted hover:bg-surface-4 sm:hidden"
            aria-label={t('common:actions.close')}
          >
            ✕
          </button>
        </div>
        <div ref={list} className="max-h-[52vh] overflow-y-auto p-2">
          {shown.length === 0 && (
            <EmptyState
              size="compact"
              icon="search"
              title={t('palette.noResults')}
              description={t('palette.noResultsHint')}
            />
          )}
          {shown.map((i, n) => {
            const head = i.group !== lastGroup ? i.group : null;
            lastGroup = i.group;
            return (
              <div key={i.id}>
                {head && <div className="eyebrow px-3 pt-3 pb-1">{head}</div>}
                <button
                  data-i={n}
                  onMouseEnter={() => setSel(n)}
                  onClick={() => go(i)}
                  className={`flex w-full items-center gap-3 rounded-inner px-3 py-2.5 text-left text-sm transition ${n === sel ? 'bg-surface-3' : ''}`}
                >
                  {i.status ? (
                    <Dot color={statusColor(i.status)} size={7} />
                  ) : (
                    <span className="grid h-[7px] w-[7px] place-items-center text-[var(--accent-text)]">›</span>
                  )}
                  {hasBrand(i.brand) && (
                    <span className="grid h-6 w-6 place-items-center rounded-tile bg-surface-2">
                      <BrandLogo id={i.brand} size={14} />
                    </span>
                  )}
                  <span className="font-medium">{i.label}</span>
                  {i.hint && <span className="truncate text-muted">{i.hint}</span>}
                  {n === sel && <span className="ml-auto text-xs text-muted">↵</span>}
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>,
    document.body,
  );
}
