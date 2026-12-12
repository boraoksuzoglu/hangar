// ⌘K: jump to any page, project, app or service, or start something new.
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router';
import { api, type Project } from './api.ts';
import { useAppState } from './App.tsx';
import { Dot, EmptyState, isReadyApp, servicePath, statusColor } from './ui.tsx';
import { BrandLogo, hasBrand } from './brands.tsx';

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

const PAGES: Item[] = [
  { id: 'p:/', group: 'Sayfalar', label: 'Genel bakış', to: '/' },
  { id: 'p:/supabase', group: 'Sayfalar', label: 'Supabase projeleri', to: '/supabase' },
  { id: 'p:/apps', group: 'Sayfalar', label: 'Uygulamalar', to: '/apps' },
  {
    id: 'p:/services',
    group: 'Sayfalar',
    label: 'Servisler',
    hint: 'Veritabanları, kuyruklar, önbellekler',
    to: '/services',
    keywords: 'postgres mongodb redis veritabani',
  },
  {
    id: 'p:/settings/ai',
    group: 'Sayfalar',
    label: 'AI bağlantısı',
    hint: 'MCP',
    to: '/settings/ai',
    keywords: 'mcp token claude cursor ayarlar',
  },
  {
    id: 'p:/settings/users',
    group: 'Sayfalar',
    label: 'Kullanıcılar',
    hint: 'Davet ve kota',
    to: '/settings/users',
    keywords: 'üye davet kota ayarlar',
  },
  {
    id: 'p:/settings/security',
    group: 'Sayfalar',
    label: 'Güvenlik ayarları',
    to: '/settings/security',
    keywords: '2fa ip',
  },
  {
    id: 'p:/settings/notifications',
    group: 'Sayfalar',
    label: 'Bildirimler',
    to: '/settings/notifications',
    keywords: 'telegram webhook discord slack ntfy e-posta kanal',
  },
  { id: 'p:/settings/audit', group: 'Sayfalar', label: 'İşlem kaydı', to: '/settings/audit', keywords: 'audit log' },
  {
    id: 'p:/settings/backups',
    group: 'Sayfalar',
    label: 'Yedek ayarları',
    to: '/settings/backups',
    keywords: 'backup r2 s3 zamanlama',
  },
  {
    id: 'p:/settings/email',
    group: 'Sayfalar',
    label: 'E-posta',
    hint: 'SMTP',
    to: '/settings/email',
    keywords: 'smtp mail eposta',
  },
  {
    id: 'p:/settings/uptime',
    group: 'Sayfalar',
    label: 'Uptime ve durum sayfası',
    to: '/settings/uptime',
    keywords: 'uptime status durum izleme monitor',
  },
  {
    id: 'p:/domains',
    group: 'Sayfalar',
    label: 'Alan adları',
    hint: 'Adresler, yönlendirmeler, yollar',
    to: '/domains',
    keywords: 'domain alan adı adres yol yönlendirme redirect path',
  },
  {
    id: 'p:/domains/dns',
    group: 'Sayfalar',
    label: 'DNS otomasyonu',
    hint: 'Cloudflare DNS',
    to: '/domains/dns',
    keywords: 'dns cloudflare domain alan adı',
  },
  {
    id: 'p:/migrate',
    group: 'Sayfalar',
    label: 'Taşıma',
    hint: 'supabase.com ⇄ Hangar',
    to: '/migrate',
    keywords: 'migrate taşı import export cloud',
  },
  {
    id: 'p:/settings/system',
    group: 'Sayfalar',
    label: 'Sistem',
    hint: 'Güncelleme ve disk',
    to: '/settings/system',
    keywords: 'update güncelle temizlik disk sürüm',
  },
  { id: 'p:/account', group: 'Sayfalar', label: 'Hesabım', to: '/account', keywords: 'şifre passkey' },
  { id: 'a:new-project', group: 'Yeni', label: 'Yeni Supabase projesi', to: '/supabase?new=1' },
  {
    id: 'a:new-app',
    group: 'Yeni',
    label: 'Yeni uygulama',
    hint: 'Kendi kodun ya da hazır uygulama',
    to: '/apps?new=1',
    keywords: 'git umami plausible uptime kuma hazir',
  },
  {
    id: 'a:new-service',
    group: 'Yeni',
    label: 'Yeni servis',
    hint: 'Postgres, MongoDB, Redis…',
    to: '/services?new=1',
    keywords: 'veritabani database',
  },
];

const norm = (s: string) =>
  s
    .toLocaleLowerCase('tr')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ı/g, 'i');

export function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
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
    ]).then(([p, a, s]) =>
      setItems([
        ...p.projects.map((x) => ({
          id: `sp:${x.slug}`,
          group: 'Supabase',
          label: x.name,
          hint: x.domain ?? x.slug,
          to: `/projects/${x.slug}`,
          status: x.status,
          keywords: x.slug,
          brand: 'supabase',
        })),
        ...a.apps.map((x) => ({
          id: `ap:${x.slug}`,
          group: 'Uygulamalar',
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
          group: 'Uygulamalar',
          label: x.name,
          hint: `${x.templateName} · hazır`,
          to: servicePath(x),
          status: x.status,
          keywords: `${x.slug} ${x.domain ?? ''} hazır`,
          brand: x.template,
        })),
        ...s.services
          .filter((x) => !isReadyApp(x))
          .map((x) => ({
            id: `sv:${x.slug}`,
            group: 'Servisler',
            label: x.name,
            hint: `${x.templateName} · ${x.slug}`,
            to: servicePath(x),
            status: x.status,
            keywords: `${x.slug} ${x.templateName}`,
            brand: x.template,
          })),
      ]),
    );
  }, [open]);

  const shown = useMemo(() => {
    // A member sees only the pages it can open; Ayarlar has just the AI tab for it.
    const pages = PAGES.filter(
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
    const t = norm(q.trim());
    if (!t) return [...items.slice(0, 8), ...pages];
    return all
      .map((i) => {
        const hay = norm(`${i.label} ${i.hint ?? ''} ${i.keywords ?? ''} ${i.group}`);
        const score = norm(i.label).startsWith(t)
          ? 0
          : hay.includes(t)
            ? 1
            : t.split(/\s+/).every((w) => hay.includes(w))
              ? 2
              : 9;
        return { i, score };
      })
      .filter((x) => x.score < 9)
      .sort((a, b) => a.score - b.score)
      .map((x) => x.i);
  }, [q, items, admin]);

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
            placeholder="Proje, uygulama, servis ya da sayfa…"
            className="!rounded-none !border-0 !bg-transparent !px-0 !py-4 text-[15px] !shadow-none"
          />
          <kbd className="hidden rounded-code border border-[var(--line)] px-2 py-0.5 text-[11px] text-muted sm:inline">
            esc
          </kbd>
          <button
            type="button"
            onClick={onClose}
            className="grid h-8 w-8 shrink-0 place-items-center rounded-control-sm text-muted hover:bg-surface-4 sm:hidden"
            aria-label="Kapat"
          >
            ✕
          </button>
        </div>
        <div ref={list} className="max-h-[52vh] overflow-y-auto p-2">
          {shown.length === 0 && (
            <EmptyState size="compact" icon="search" title="Sonuç yok" description="Başka bir ad ya da sayfa dene." />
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
