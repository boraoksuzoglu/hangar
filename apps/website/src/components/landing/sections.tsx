import fs from 'node:fs';
import path from 'node:path';
import summary from '@/generated/mcp-summary.json';
import type { Locale } from '@/lib/i18n';
import { CONTRIBUTING_URL, GITHUB_URL, LICENSE_URL, SECURITY_URL } from '@/lib/site';
import type { Messages } from '@/messages';
import { BrandLogo, type BrandId } from '../brands';
import { Icon, type IconName } from '../icons';
import { HANGAR_ARCH, HANGAR_DOOR, Logo } from '../logo';
import { ArrowLink, Prompt, Section, Terminal } from './chrome';
import { HangarArt } from './hangar-art';

const INSTALL = ['git clone https://github.com/boraoksuzoglu/hangar.git && cd hangar', 'sudo ./install.sh'];

// ---------------------------------------------------------------- hero

export function Hero({ lang, t }: { lang: Locale; t: Messages }) {
  return (
    <section className="relative overflow-hidden pt-10 sm:pt-16" aria-labelledby="hero-title">
      <div className="mx-auto max-w-6xl px-5 text-center sm:px-8">
        <p className="eyebrow anim-door">{t.hero.eyebrow}</p>
        <h1
          id="hero-title"
          className="anim-door mx-auto mt-5 max-w-4xl text-[42px] leading-[1.02] font-light tracking-[-0.045em] text-[var(--text-strong)] sm:text-7xl"
          style={{ animationDelay: '60ms' }}
        >
          {t.hero.titleA}
          <span className="block bg-gradient-to-r from-[var(--accent-text)] via-[var(--text-strong)] to-[var(--cyan)] bg-clip-text pb-[0.12em] text-transparent">
            {t.hero.titleB}
          </span>
        </h1>
        <p
          className="anim-door mx-auto mt-6 max-w-2xl text-[17px] leading-relaxed text-[var(--muted)] sm:text-lg"
          style={{ animationDelay: '120ms' }}
        >
          {t.hero.lead}
        </p>
        <div
          className="anim-door mt-9 flex flex-wrap items-center justify-center gap-3"
          style={{ animationDelay: '180ms' }}
        >
          <a
            href={`/${lang}/docs/quick-start/`}
            className="inline-flex items-center gap-2 rounded-full bg-[var(--accent)] px-6 py-3 text-[15px] font-semibold text-[var(--accent-ink)] shadow-[var(--shadow-primary)] transition hover:brightness-110 active:scale-[0.98]"
          >
            {t.hero.primary}
            <Icon name="arrow" size={17} />
          </a>
          <a
            href={GITHUB_URL}
            className="glass inline-flex items-center gap-2 rounded-full px-6 py-3 text-[15px] font-medium text-[var(--text)] transition hover:text-[var(--text-strong)]"
          >
            <BrandLogo id="github" size={16} mono />
            {t.hero.secondary}
          </a>
        </div>
        <div className="anim-door mx-auto mt-8 max-w-xl text-left" style={{ animationDelay: '240ms' }}>
          <Terminal
            t={t}
            title={t.hero.installLabel}
            copyText={INSTALL.join('\n')}
            lines={INSTALL.map((l) => (
              <>
                <Prompt />
                {l}
              </>
            ))}
          />
        </div>
      </div>
      <div className="relative mx-auto mt-6 max-w-[1280px] px-2 sm:mt-2">
        <HangarArt label={t.hero.artLabel} running={t.hero.running} bay={t.hero.bay} />
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-24 bg-gradient-to-t from-[var(--bg)] to-transparent" />
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- what it runs

const CRAFT_BRANDS: Record<string, BrandId[]> = {
  supabase: ['supabase', 'postgres'],
  apps: ['nextjs', 'node', 'vite', 'docker', 'github'],
  services: ['postgres', 'mongodb', 'redis'],
  ready: ['umami', 'plausible', 'uptime-kuma'],
};

export function Craft({ t }: { t: Messages }) {
  return (
    <Section id="features" eyebrow={t.craft.eyebrow} title={t.craft.title} lead={t.craft.lead}>
      <div className="mt-12 grid gap-4 md:grid-cols-2">
        {t.craft.items.map((c, i) => (
          <article key={c.key} className="glass group relative overflow-hidden rounded-[var(--radius-card)] p-7">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                {CRAFT_BRANDS[c.key].map((b) => (
                  <span
                    key={b}
                    className="grid h-9 w-9 place-items-center rounded-[32%] border border-[var(--line)] bg-[var(--surface-2)] shadow-[var(--highlight)]"
                  >
                    <BrandLogo id={b} size={17} />
                  </span>
                ))}
              </div>
              <span className="font-mono text-xs text-[var(--muted)]">0{i + 1}</span>
            </div>
            <h3 className="mt-6 text-xl font-semibold tracking-tight text-[var(--text-strong)]">{c.title}</h3>
            <p className="mt-3 text-[15px] leading-relaxed text-[var(--muted)]">{c.body}</p>
            <ul className="mt-5 flex flex-wrap gap-2">
              {c.tags.map((tag) => (
                <li
                  key={tag}
                  className="rounded-full border border-[var(--line)] bg-[var(--surface-1)] px-3 py-1 text-xs text-[var(--text)]/80"
                >
                  {tag}
                </li>
              ))}
            </ul>
          </article>
        ))}
      </div>
    </Section>
  );
}

// ---------------------------------------------------------------- how it works

function Node({
  title,
  sub,
  note,
  tone = 'plain',
}: {
  title: string;
  sub: string;
  note?: string;
  tone?: 'plain' | 'lime';
}) {
  return (
    <div
      className={`glass rounded-[var(--radius-panel)] px-4 py-3 ${tone === 'lime' ? 'shadow-[var(--shadow-primary)]' : ''}`}
    >
      <div className="flex items-center gap-2">
        <span className={`h-2 w-2 rounded-full ${tone === 'lime' ? 'bg-[var(--accent)]' : 'bg-[var(--cyan)]'}`} />
        <span className="font-mono text-sm font-semibold text-[var(--text-strong)]">{title}</span>
      </div>
      <p className="mt-1 text-xs text-[var(--muted)]">{sub}</p>
      {note && (
        <p className="mt-2 text-[11px] font-semibold tracking-[0.08em] text-[var(--accent-text)] uppercase">{note}</p>
      )}
    </div>
  );
}

function Wire({ label, vertical }: { label?: string; vertical?: boolean }) {
  return (
    <div
      className={`relative flex items-center justify-center ${vertical ? 'h-10 w-full' : 'h-full min-h-10 w-full lg:w-14'}`}
      aria-hidden
    >
      <svg className="absolute inset-0 h-full w-full overflow-visible" preserveAspectRatio="none">
        <line
          x1={vertical ? '50%' : '0'}
          y1={vertical ? '0' : '50%'}
          x2={vertical ? '50%' : '100%'}
          y2={vertical ? '100%' : '50%'}
          stroke="var(--accent-line)"
          strokeOpacity={0.6}
          strokeWidth={1.5}
          strokeDasharray="4 6"
          className="anim-taxi"
        />
      </svg>
      {label && (
        <span className="relative rounded-full border border-[var(--line)] bg-[var(--bg)] px-2 py-0.5 font-mono text-[10px] text-[var(--muted)]">
          {label}
        </span>
      )}
    </div>
  );
}

export function How({ t }: { t: Messages }) {
  const d = t.how.diagram;
  return (
    <Section id="how" eyebrow={t.how.eyebrow} title={t.how.title}>
      <ol className="mt-12 grid gap-4 md:grid-cols-3">
        {t.how.steps.map((s, i) => (
          <li key={s.title} className="relative rounded-[var(--radius-card)] border border-[var(--line)] p-6">
            <span className="num block text-5xl text-[var(--accent-text)]">0{i + 1}</span>
            <h3 className="mt-4 text-lg font-semibold text-[var(--text-strong)]">{s.title}</h3>
            <p className="mt-2 text-[15px] leading-relaxed text-[var(--muted)]">{s.body}</p>
          </li>
        ))}
      </ol>

      <figure className="glass mt-6 overflow-hidden rounded-[var(--radius-card)] p-5 sm:p-8">
        <div
          role="img"
          aria-label={d.label}
          className="grid items-stretch gap-0 lg:grid-cols-[1fr_auto_1.15fr_auto_1fr]"
        >
          {/* servers */}
          <div className="flex flex-col justify-center gap-3">
            <p className="eyebrow">{d.servers}</p>
            <div className="rounded-[var(--radius-panel)] border border-dashed border-[var(--line-strong)] p-3">
              <p className="font-mono text-xs text-[var(--muted)]">{d.main}</p>
              <p className="mt-1 text-sm text-[var(--text)]">Linux · Docker</p>
            </div>
            {[1, 2].map((n) => (
              <div key={n} className="rounded-[var(--radius-panel)] border border-dashed border-[var(--line)] p-3">
                <p className="font-mono text-xs text-[var(--muted)]">
                  {d.joined} · 0{n}
                </p>
                <p className="mt-1 text-sm text-[var(--text)]">agent → {d.dialOut}</p>
              </div>
            ))}
          </div>
          <Wire />
          {/* the hangar */}
          <div className="relative flex flex-col justify-center gap-3 rounded-[var(--radius-card)] border border-[var(--accent-line)]/40 p-4">
            <div className="flex items-center gap-2">
              <Logo size={24} />
              <p className="eyebrow !text-[var(--accent-text)]">Hangar</p>
            </div>
            <Node title={d.core} sub={d.coreSub} note={d.coreNote} />
            <div className="flex items-center justify-center gap-2 font-mono text-[10px] text-[var(--muted)]">
              <span className="h-px w-6 bg-[var(--line-strong)]" />
              unix socket · token
              <span className="h-px w-6 bg-[var(--line-strong)]" />
            </div>
            <Node title={d.agent} sub={d.agentSub} note={d.agentNote} tone="lime" />
          </div>
          <Wire />
          {/* craft and the proxy */}
          <div className="flex flex-col justify-center gap-3">
            <p className="eyebrow">{d.craft}</p>
            <div className="grid grid-cols-2 gap-2">
              {(['supabase', 'nextjs', 'postgres', 'redis'] as BrandId[]).map((b) => (
                <div
                  key={b}
                  className="flex items-center justify-center gap-2 rounded-[var(--radius-row)] border border-[var(--line)] bg-[var(--surface-1)] py-2.5"
                >
                  <BrandLogo id={b} size={16} />
                </div>
              ))}
            </div>
            <Node title={d.proxy} sub={d.proxySub} />
            <p className="text-center font-mono text-[11px] text-[var(--muted)]">↓ https:// {d.internet}</p>
          </div>
        </div>
        <figcaption className="mt-8 grid gap-2 border-t border-[var(--line)] pt-6 md:grid-cols-[auto_1fr] md:gap-6">
          <span className="flex items-center gap-2 text-sm font-semibold text-[var(--text-strong)]">
            <Icon name="shield" size={18} className="text-[var(--accent-text)]" />
            {t.how.splitTitle}
          </span>
          <span className="text-sm leading-relaxed text-[var(--muted)]">{t.how.splitBody}</span>
        </figcaption>
      </figure>
    </Section>
  );
}

// ---------------------------------------------------------------- the panel

const SHOT_DIR = path.join(process.cwd(), 'public/screenshots');

/** A real screenshot from public/screenshots/<key>.png, or an empty frame until there is one. */
function Shot({ k, title, soon }: { k: string; title: string; soon: string }) {
  const file = ['webp', 'png'].map((ext) => `${k}.${ext}`).find((f) => fs.existsSync(path.join(SHOT_DIR, f)));
  return (
    <div className="overflow-hidden rounded-[var(--radius-inner)] border border-[var(--line)] bg-[var(--panel-solid)]">
      <div className="flex items-center gap-1.5 border-b border-[var(--line)] px-3 py-2" aria-hidden>
        <span className="h-2 w-2 rounded-full bg-[var(--surface-4)]" />
        <span className="h-2 w-2 rounded-full bg-[var(--surface-4)]" />
        <span className="h-2 w-2 rounded-full bg-[var(--surface-4)]" />
      </div>
      {file ? (
        <img
          src={`/screenshots/${file}`}
          alt={title}
          width={1600}
          height={1000}
          loading="lazy"
          decoding="async"
          className="block aspect-[16/10] h-auto w-full object-cover object-top"
        />
      ) : (
        <div className="relative grid aspect-[16/10] place-items-center" role="img" aria-label={`${title}: ${soon}`}>
          <div
            className="absolute inset-0 opacity-70"
            style={{
              backgroundImage: 'radial-gradient(var(--bg-dots) 1px, transparent 1.2px)',
              backgroundSize: '18px 18px',
            }}
          />
          <div className="relative flex flex-col items-center gap-3 text-[var(--muted)]">
            <svg width="44" height="44" viewBox="0 0 32 32" aria-hidden>
              <path d={HANGAR_ARCH} fill="none" stroke="var(--line-strong)" strokeWidth="2" strokeLinecap="round" />
              <path d={HANGAR_DOOR} fill="none" stroke="var(--line-strong)" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
            <span className="text-xs tracking-[0.08em] uppercase">{soon}</span>
          </div>
        </div>
      )}
    </div>
  );
}

export function Showcase({ t }: { t: Messages }) {
  const [first, ...rest] = t.showcase.items;
  return (
    <Section eyebrow={t.showcase.eyebrow} title={t.showcase.title} lead={t.showcase.lead}>
      <div className="mt-12 grid gap-4">
        <article className="glass grid gap-6 rounded-[var(--radius-card)] p-4 sm:p-6 lg:grid-cols-[1fr_2fr] lg:items-center">
          <div className="px-2">
            <h3 className="text-2xl font-light tracking-tight text-[var(--text-strong)]">{first.title}</h3>
            <p className="mt-3 text-[15px] leading-relaxed text-[var(--muted)]">{first.body}</p>
          </div>
          <Shot k={first.key} title={first.title} soon={t.showcase.soon} />
        </article>
        {[rest.slice(0, 2), rest.slice(2)].map((row, i) => (
          <div key={i} className={`grid gap-4 md:grid-cols-2 ${i ? 'lg:grid-cols-3' : ''}`}>
            {row.map((s) => (
              <article key={s.key} className="glass flex flex-col gap-4 rounded-[var(--radius-card)] p-4">
                <Shot k={s.key} title={s.title} soon={t.showcase.soon} />
                <div className="px-2 pb-2">
                  <h3 className="font-semibold text-[var(--text-strong)]">{s.title}</h3>
                  <p className="mt-1.5 text-sm leading-relaxed text-[var(--muted)]">{s.body}</p>
                </div>
              </article>
            ))}
          </div>
        ))}
      </div>
    </Section>
  );
}

// ---------------------------------------------------------------- MCP

const AGENT_CALLS = [
  'supabase_create_project',
  'supabase_apply_migration',
  'app_create',
  'app_write_files',
  'app_get_deployment',
  'hangar_check_url',
];

export function Mcp({ lang, t }: { lang: Locale; t: Messages }) {
  const cmd =
    'claude mcp add --transport http --scope user hangar https://hangar.example.com/mcp --header "Authorization: Bearer hgr_…"';
  return (
    <Section id="mcp" eyebrow={t.mcp.eyebrow} title={t.mcp.title} lead={t.mcp.lead}>
      <div className="mt-12 grid gap-6 lg:grid-cols-[1fr_1.1fr]">
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-2 gap-3">
            {summary.families.map((f) => (
              <div key={f.prefix} className="glass rounded-[var(--radius-panel)] p-4">
                <p className="font-mono text-sm text-[var(--accent-text)]">{f.prefix}*</p>
                <p className="num mt-2 text-3xl text-[var(--text-strong)]">{f.count}</p>
                <p className="mt-1 text-xs leading-snug text-[var(--muted)]">{t.mcp.familyLabels[f.prefix]}</p>
              </div>
            ))}
          </div>
          <div className="rounded-[var(--radius-card)] border border-[var(--line)] p-5">
            <p className="text-sm font-semibold text-[var(--text-strong)]">{t.mcp.scopesTitle}</p>
            <ul className="mt-3 flex flex-wrap gap-2">
              {t.mcp.scopes.map((s) => (
                <li
                  key={s}
                  className="flex items-center gap-1.5 rounded-full bg-[var(--surface-2)] px-3 py-1.5 text-xs"
                >
                  <Icon name="key" size={13} className="text-[var(--accent-text)]" />
                  {s}
                </li>
              ))}
            </ul>
            <p className="mt-4 text-sm leading-relaxed text-[var(--muted)]">{t.mcp.clients}</p>
            <div className="mt-4">
              <ArrowLink href={`/${lang}/docs/mcp/`}>{t.mcp.more}</ArrowLink>
            </div>
          </div>
        </div>
        <div className="flex flex-col gap-4">
          <Terminal
            t={t}
            title="Claude Code"
            copyText={cmd}
            lines={[
              <span key="c" className="whitespace-pre-wrap break-all">
                <Prompt />
                {cmd}
              </span>,
            ]}
          />
          <div className="glass rounded-[var(--radius-card)] p-5">
            <p className="eyebrow">{t.mcp.askLabel}</p>
            <p className="mt-2 rounded-[var(--radius-inner)] bg-[var(--surface-2)] px-4 py-3 text-[15px] text-[var(--text-strong)]">
              “{t.mcp.ask}”
            </p>
            <p className="eyebrow mt-5">{t.mcp.agentLabel}</p>
            <ol className="mt-3 space-y-2">
              {AGENT_CALLS.map((c, i) => (
                <li key={c} className="flex items-center gap-3 font-mono text-[13px]">
                  <span className="w-5 text-right text-[var(--muted)]">{i + 1}</span>
                  <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent)]" />
                  <span className="text-[var(--text)]">{c}</span>
                </li>
              ))}
            </ol>
          </div>
        </div>
      </div>
    </Section>
  );
}

// ---------------------------------------------------------------- backups

const BACKUP_ICONS: IconName[] = ['backup', 'clock', 'check', 'server'];

export function Backups({ lang, t }: { lang: Locale; t: Messages }) {
  return (
    <Section id="backups" eyebrow={t.backups.eyebrow} title={t.backups.title} lead={t.backups.lead}>
      <ol className="relative mt-14 grid gap-8 md:grid-cols-4 md:gap-5">
        <div
          aria-hidden
          className="absolute top-6 right-[12%] left-[12%] hidden h-px bg-gradient-to-r from-[var(--accent-line)] via-[var(--line-strong)] to-[var(--cyan)] opacity-60 md:block"
        />
        {t.backups.items.map((b, i) => (
          <li key={b.title} className="relative">
            <span className="glass relative mx-auto grid h-12 w-12 place-items-center rounded-full text-[var(--accent-text)] md:mx-0">
              <Icon name={BACKUP_ICONS[i]} size={20} />
            </span>
            <h3 className="mt-5 font-semibold text-[var(--text-strong)]">{b.title}</h3>
            <p className="mt-2 text-sm leading-relaxed text-[var(--muted)]">{b.body}</p>
          </li>
        ))}
      </ol>
      <div className="mt-12 flex flex-col gap-4 rounded-[var(--radius-card)] border border-[var(--line)] p-5 sm:flex-row sm:items-center sm:justify-between">
        <p className="flex items-start gap-3 text-sm leading-relaxed text-[var(--text)]">
          <Icon name="key" size={18} className="mt-0.5 shrink-0 text-[var(--accent-text)]" />
          {t.backups.keyNote}
        </p>
        <ArrowLink href={`/${lang}/docs/backups/`}>{t.nav.docs}</ArrowLink>
      </div>
    </Section>
  );
}

// ---------------------------------------------------------------- the rest

export function More({ t }: { t: Messages }) {
  return (
    <Section eyebrow={t.more.eyebrow} title={t.more.title}>
      <div className="mt-12 grid gap-px overflow-hidden rounded-[var(--radius-card)] border border-[var(--line)] bg-[var(--line)] sm:grid-cols-2 lg:grid-cols-4">
        {t.more.items.map((m) => (
          <article key={m.title} className="bg-[var(--bg)] p-6">
            <Icon name={m.icon as IconName} size={22} className="text-[var(--accent-text)]" />
            <h3 className="mt-4 font-semibold text-[var(--text-strong)]">{m.title}</h3>
            <p className="mt-2 text-sm leading-relaxed text-[var(--muted)]">{m.body}</p>
          </article>
        ))}
      </div>
    </Section>
  );
}

// ---------------------------------------------------------------- open source + quick start

export function OpenSource({ lang, t }: { lang: Locale; t: Messages }) {
  const links = [
    [GITHUB_URL, t.open.github],
    [LICENSE_URL, t.open.license],
    [SECURITY_URL, t.open.security],
    [CONTRIBUTING_URL, t.open.contributing],
  ];
  return (
    <section className="py-20 sm:py-28" aria-labelledby="quick-title">
      <div className="mx-auto grid max-w-6xl gap-6 px-5 sm:px-8 lg:grid-cols-2">
        <div className="glass relative overflow-hidden rounded-[var(--radius-card)] p-8">
          <svg
            className="pointer-events-none absolute -right-10 -bottom-16 opacity-60"
            width="260"
            height="260"
            viewBox="0 0 32 32"
            aria-hidden
          >
            {[1, 0.82, 0.66, 0.52].map((k) => (
              <path
                key={k}
                d={HANGAR_ARCH}
                fill="none"
                stroke="var(--accent-line)"
                strokeOpacity={k * 0.5}
                strokeWidth={0.6}
                transform={`translate(${16 - 16 * k} ${24 - 24 * k}) scale(${k})`}
              />
            ))}
          </svg>
          <p className="eyebrow">{t.open.eyebrow}</p>
          <h2 className="mt-3 text-3xl font-light tracking-[-0.035em] text-[var(--text-strong)]">{t.open.title}</h2>
          <p className="mt-4 max-w-md text-[15px] leading-relaxed text-[var(--muted)]">{t.open.body}</p>
          <ul className="relative mt-6 flex flex-wrap gap-2">
            {links.map(([href, label]) => (
              <li key={href}>
                <a
                  href={href}
                  className="inline-flex items-center gap-1.5 rounded-full border border-[var(--line)] bg-[var(--surface-1)] px-3.5 py-1.5 text-sm transition hover:border-[var(--line-strong)] hover:text-[var(--text-strong)]"
                >
                  {label}
                  <Icon name="external" size={13} className="text-[var(--muted)]" />
                </a>
              </li>
            ))}
          </ul>
          <p className="relative mt-6 text-xs text-[var(--muted)]">{t.open.disclaimer}</p>
        </div>
        <div className="flex flex-col justify-center gap-5 p-2 sm:p-4">
          <p className="eyebrow">{t.quick.eyebrow}</p>
          <h2
            id="quick-title"
            className="text-3xl font-light tracking-[-0.035em] text-[var(--text-strong)] sm:text-[44px]"
          >
            {t.quick.title}
          </h2>
          <p className="text-[15px] leading-relaxed text-[var(--muted)]">{t.quick.lead}</p>
          <Terminal
            t={t}
            copyText={INSTALL.join('\n')}
            lines={[
              ...INSTALL.map((l) => (
                <>
                  <Prompt />
                  {l}
                </>
              )),
              <span key="c" className="text-[var(--syn-comment)] italic">
                {t.quick.comment}
              </span>,
            ]}
          />
          <ArrowLink href={`/${lang}/docs/installation/`}>{t.quick.docs}</ArrowLink>
        </div>
      </div>
    </section>
  );
}
