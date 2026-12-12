import type { ReactNode } from 'react';
import summary from '@/generated/mcp-summary.json';
import type { Locale } from '@/lib/i18n';
import type { Messages } from '@/messages';
import type { Mark } from '@/messages/en';
import { BrandLogo } from '../brands';
import { Icon } from '../icons';
import { Logo } from '../logo';
import { ArrowLink, Section } from './chrome';

// The Supabase section: why Hangar exists. Official self-hosting is one
// Compose stack per project; Hangar manages many of them, like supabase.com
// does, on your own servers. Every claim in the comparison is checked
// against Supabase's docs and Hangar's own (see the note under the table).

type S = Messages['supabase'];
type Col = 'self' | 'cloud' | 'hangar';
const COLS: Col[] = ['self', 'cloud', 'hangar'];

const SUPABASE_TOOLS = summary.families.find((f) => f.prefix === 'supabase_')?.count ?? 0;

/** Copy with `code` spans and a {n} placeholder for the number of supabase_ tools. */
function rich(text: string): ReactNode[] {
  return text
    .replace('{n}', String(SUPABASE_TOOLS))
    .split('`')
    .map((part, i) =>
      i % 2 ? (
        <code
          key={i}
          className="rounded-[var(--radius-code)] border border-[var(--line)] bg-[var(--surface-2)] px-1 py-px font-mono text-[12px] [overflow-wrap:anywhere] text-[var(--text-strong)]"
        >
          {part}
        </code>
      ) : (
        part
      ),
    );
}

// ---------------------------------------------------------------- before / after

const STACKS = ['shop', 'blog', 'crm'];

function Before({ s }: { s: S['before'] }) {
  return (
    <article className="relative flex flex-col rounded-[var(--radius-card)] border border-dashed border-[var(--line-strong)] p-5 sm:p-7">
      <div className="flex items-center justify-between gap-3">
        <p className="eyebrow">{s.label}</p>
        <span className="shrink-0 rounded-full border border-[var(--line)] px-2.5 py-0.5 font-mono text-[11px] text-[var(--muted)]">
          {s.times}
        </span>
      </div>
      <h3 className="mt-3 text-xl font-semibold tracking-tight text-[var(--text-strong)]">{s.title}</h3>

      <div className="mt-6 space-y-2" aria-hidden>
        {STACKS.map((p, i) => (
          <div
            key={p}
            className="flex items-center gap-2.5 rounded-[var(--radius-row)] border border-[var(--line)] bg-[var(--surface-1)] px-3 py-2.5 font-mono text-[12px] sm:text-[12.5px]"
            style={{ marginInlineStart: `${i * 14}px` }}
          >
            <span className="opacity-70 grayscale">
              <BrandLogo id="supabase" size={14} />
            </span>
            <span className="text-[var(--text)]">~/{p}/</span>
            <span className="min-w-0 truncate text-[var(--muted)]">docker-compose.yml · .env</span>
            <span className="ms-auto shrink-0 text-[var(--muted)]">:{8000 + i}</span>
          </div>
        ))}
      </div>

      <ul className="mt-7 mb-7 space-y-3 border-t border-dashed border-[var(--line)] pt-6">
        {s.chores.map((c) => (
          <li key={c} className="flex items-start gap-3 text-sm leading-snug text-[var(--muted)]">
            <span className="mt-px grid h-[18px] w-[18px] shrink-0 place-items-center rounded-full border border-[var(--line-strong)]">
              <Icon name="minus" size={11} />
            </span>
            {c}
          </li>
        ))}
      </ul>

      <div
        aria-hidden
        className="rounded-[var(--radius-inner)] border border-[var(--line)] bg-[var(--code-bg)] px-4 py-3 font-mono text-[11.5px] leading-[1.75] text-[var(--muted)] sm:text-[12px] lg:mt-auto"
      >
        {['cd ~/crm', 'sh utils/generate-keys.sh --update-env', 'docker compose up -d'].map((l) => (
          <p key={l} className="truncate">
            <span className="text-[var(--accent-text)] opacity-60">$ </span>
            <span className="text-[var(--text)]">{l}</span>
          </p>
        ))}
        <p className="truncate text-[var(--syn-comment)] italic">{s.again}</p>
      </div>
    </article>
  );
}

const RAIL = [
  { name: 'Shop Backend', domain: 'shop.example.com', on: true, server: 1, active: true },
  { name: 'Blog', domain: 'blog.example.com', on: true, server: 2 },
  { name: 'CRM staging', domain: 'crm.example.com', on: false, server: 1 },
];

function Rail({ s }: { s: S['after'] }) {
  return (
    <div
      aria-hidden
      className="glass-strong w-full rounded-[var(--radius-panel)] border border-[var(--line)] p-1.5 shadow-[var(--shadow-pop)] sm:w-[248px]"
    >
      <p className="eyebrow px-2.5 pt-1.5 pb-1">{s.railLabel}</p>
      <ul>
        {RAIL.map((p) => (
          <li
            key={p.name}
            className={`relative flex items-center gap-2.5 rounded-[var(--radius-row)] px-2.5 py-2 ${p.active ? 'bg-[var(--surface-3)]' : ''}`}
          >
            {p.active && <span className="absolute inset-y-2 start-0 w-[2px] rounded-full bg-[var(--accent-line)]" />}
            <span
              className="h-2 w-2 shrink-0 rounded-full"
              style={{
                background: p.on ? 'var(--ok)' : 'var(--idle)',
                boxShadow: p.on ? '0 0 10px color-mix(in srgb, var(--ok) var(--glow-strength), transparent)' : 'none',
              }}
            />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-medium text-[var(--text-strong)]">{p.name}</span>
              <span className="block truncate font-mono text-[11px] text-[var(--muted)]">{p.domain}</span>
            </span>
            <span className="shrink-0 text-end text-[10.5px] leading-tight text-[var(--muted)]">
              {p.on ? s.running : s.stopped}
              <span className="block font-mono">
                {s.server} {p.server}
              </span>
            </span>
          </li>
        ))}
      </ul>
      <p className="m-1 mt-1.5 rounded-full bg-[var(--accent)] py-1.5 text-center text-[12.5px] font-semibold text-[var(--accent-ink)]">
        {s.newProject}
      </p>
    </div>
  );
}

function ProjectShot({ alt }: { alt: string }) {
  const img = 'block aspect-[16/10] h-auto w-full object-cover object-left-top';
  return (
    <div className="overflow-hidden rounded-[var(--radius-inner)] border border-[var(--line)] bg-[var(--panel-solid)]">
      <img
        src="/screenshots/project.png"
        alt={alt}
        width={1440}
        height={900}
        loading="lazy"
        decoding="async"
        className={`${img} light:hidden`}
      />
      <img
        src="/screenshots/project-light.png"
        alt={alt}
        width={1440}
        height={900}
        loading="lazy"
        decoding="async"
        className={`${img} hidden light:block`}
      />
    </div>
  );
}

function After({ s }: { s: S['after'] }) {
  return (
    <article className="glass relative overflow-hidden rounded-[var(--radius-card)] p-4 sm:p-6">
      <div
        aria-hidden
        className="pointer-events-none absolute -top-32 -right-24 h-80 w-80 rounded-full opacity-25 blur-3xl light:opacity-30"
        style={{ background: 'radial-gradient(closest-side, var(--accent), transparent)' }}
      />
      <div className="relative px-1 sm:px-0">
        <div className="flex items-center gap-2">
          <Logo size={22} />
          <p className="eyebrow !text-[var(--accent-text)]">{s.label}</p>
        </div>
        <h3 className="mt-3 text-xl font-semibold tracking-tight text-[var(--text-strong)]">{s.title}</h3>
      </div>

      <div className="relative mt-5 sm:pb-10">
        <ProjectShot alt={s.shotAlt} />
        <div className="mt-3 sm:absolute sm:-bottom-0 sm:left-4 sm:mt-0">
          <Rail s={s} />
        </div>
      </div>

      <div className="relative mt-4 rounded-[var(--radius-inner)] border border-[var(--line)] bg-[var(--surface-1)] p-4">
        <p className="eyebrow">{s.mcpLabel}</p>
        <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-2 font-mono text-[12.5px]">
          <span className="text-[var(--accent-text)]">supabase_create_project</span>
          <span className="text-[var(--muted)]">{'{ slug: "crm", … }'}</span>
          <Icon name="arrow" size={14} className="text-[var(--muted)]" />
          <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--surface-2)] px-2.5 py-0.5 font-sans text-xs text-[var(--text)]">
            <span
              className="h-1.5 w-1.5 rounded-full bg-[var(--ok)]"
              style={{ boxShadow: '0 0 8px color-mix(in srgb, var(--ok) var(--glow-strength), transparent)' }}
            />
            {s.mcpResult}
          </span>
        </div>
      </div>

      <div className="relative mt-5 px-1 sm:px-0">
        <p className="eyebrow">{s.featuresLabel}</p>
        <ul className="mt-3 flex flex-wrap gap-2">
          {s.features.map((f) => (
            <li
              key={f}
              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--line)] bg-[var(--surface-1)] px-3 py-1 text-xs text-[var(--text)]"
            >
              <Icon name="check" size={12} className="text-[var(--accent-text)]" />
              {f}
            </li>
          ))}
        </ul>
      </div>
    </article>
  );
}

// ---------------------------------------------------------------- comparison

function MarkIcon({ mark, strong, label }: { mark: Mark; strong?: boolean; label: string }) {
  const base = 'grid h-5 w-5 shrink-0 place-items-center rounded-full';
  const look: Record<Mark, string> = {
    yes: strong
      ? 'bg-[var(--accent)] text-[var(--accent-ink)] shadow-[0_0_12px_color-mix(in_srgb,var(--accent)_var(--glow-strength),transparent)]'
      : 'border border-[var(--accent-line)]/60 text-[var(--accent-text)]',
    part: 'border border-[var(--warn)]/60 text-[var(--warn-text)]',
    no: 'border border-[var(--line-strong)] text-[var(--muted)]',
    na: 'border border-[var(--line-strong)] text-[var(--muted)]',
  };
  return (
    <span className={`${base} ${look[mark]}`}>
      {mark === 'yes' && <Icon name="check" size={12} />}
      {mark === 'no' && <Icon name="minus" size={12} />}
      {mark === 'part' && (
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
          <path d="M5 1a4 4 0 0 1 0 8z" fill="currentColor" />
        </svg>
      )}
      {mark === 'na' && <span className="h-1 w-1 rounded-full bg-current" />}
      <span className="sr-only">{label}</span>
    </span>
  );
}

function Cell({ cell, col, marks }: { cell: [Mark, string]; col: Col; marks: S['table']['marks'] }) {
  const [mark, text] = cell;
  return (
    <span className="flex items-start gap-2.5">
      <MarkIcon mark={mark} strong={col === 'hangar'} label={marks[mark]} />
      <span className={`text-[13.5px] leading-snug ${col === 'hangar' ? 'text-[var(--text)]' : 'text-[var(--muted)]'}`}>
        {rich(text)}
      </span>
    </span>
  );
}

const HANGAR_TINT =
  'bg-[color-mix(in_srgb,var(--accent)_5%,transparent)] light:bg-[color-mix(in_srgb,var(--accent)_14%,transparent)]';

function ColHead({ t, col }: { t: S['table']; col: Col }) {
  return (
    <span className="flex items-center gap-2.5">
      {col === 'hangar' ? (
        <Logo size={22} />
      ) : (
        <span className="grid h-[22px] w-[22px] place-items-center rounded-[32%] border border-[var(--line)] bg-[var(--surface-2)]">
          <BrandLogo id="supabase" size={12} />
        </span>
      )}
      <span>
        <span className="block text-sm font-semibold text-[var(--text-strong)]">{t.cols[col]}</span>
        <span className="block text-xs font-normal text-[var(--muted)]">{t.colNotes[col]}</span>
      </span>
    </span>
  );
}

function Compare({ t }: { t: S['table'] }) {
  return (
    <>
      {/* Laptops and up: a real table, with the Hangar column lit. */}
      <div className="glass mt-6 hidden overflow-hidden rounded-[var(--radius-card)] lg:block">
        <table className="w-full table-fixed border-collapse text-start">
          <caption className="sr-only">{t.caption}</caption>
          <colgroup>
            <col className="w-[22%]" />
            <col />
            <col />
            <col className="w-[28%]" />
          </colgroup>
          <thead>
            <tr>
              <th scope="col" className="px-5 pt-5 pb-4 text-start align-bottom">
                <span className="eyebrow">{t.feature}</span>
              </th>
              {COLS.map((c) => (
                <th
                  key={c}
                  scope="col"
                  className={`px-5 pt-5 pb-4 text-start align-bottom ${c === 'hangar' ? `${HANGAR_TINT} border-t-2 border-[var(--accent-line)]` : ''}`}
                >
                  <ColHead t={t} col={c} />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {t.rows.map((r) => (
              <tr key={r.label} className="border-t border-[var(--line)]">
                <th
                  scope="row"
                  className="px-5 py-4 text-start align-top text-sm font-medium text-[var(--text-strong)]"
                >
                  {r.label}
                </th>
                {COLS.map((c) => (
                  <td key={c} className={`px-5 py-4 align-top ${c === 'hangar' ? HANGAR_TINT : ''}`}>
                    <Cell cell={r[c]} col={c} marks={t.marks} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Phones and tablets: one card per feature, the three answers stacked. */}
      <ul className="mt-6 grid gap-3 md:grid-cols-2 lg:hidden" aria-label={t.caption}>
        {t.rows.map((r) => (
          <li key={r.label} className="glass rounded-[var(--radius-card)] p-4">
            <h4 className="px-1 text-[15px] font-semibold tracking-tight text-[var(--text-strong)]">{r.label}</h4>
            <dl className="mt-3 space-y-1">
              {COLS.map((c) => (
                <div
                  key={c}
                  className={`rounded-[var(--radius-inner)] px-3 py-2.5 ${c === 'hangar' ? `${HANGAR_TINT} ring-1 ring-[var(--accent-line)]/30` : ''}`}
                >
                  <dt
                    className={`mb-1.5 text-[11px] font-semibold tracking-[0.08em] uppercase ${c === 'hangar' ? 'text-[var(--accent-text)]' : 'text-[var(--muted)]'}`}
                  >
                    {t.cols[c]}
                  </dt>
                  <dd>
                    <Cell cell={r[c]} col={c} marks={t.marks} />
                  </dd>
                </div>
              ))}
            </dl>
          </li>
        ))}
      </ul>
    </>
  );
}

// ---------------------------------------------------------------- the section

export function SupabaseSection({ lang, t }: { lang: Locale; t: Messages }) {
  const s = t.supabase;
  return (
    <Section id="supabase" eyebrow={s.eyebrow} title={s.title} lead={s.lead}>
      <div className="mt-12 grid gap-4 lg:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)]">
        <Before s={s.before} />
        <After s={s.after} />
      </div>
      <Compare t={s.table} />
      <div className="mt-6 flex flex-col gap-4 rounded-[var(--radius-card)] border border-[var(--line)] p-5 lg:flex-row lg:items-center lg:justify-between">
        <p className="flex items-start gap-3 text-sm leading-relaxed text-[var(--muted)] lg:max-w-2xl">
          <Icon name="docs" size={18} className="mt-0.5 shrink-0 text-[var(--accent-text)]" />
          {s.note}
        </p>
        <div className="flex shrink-0 flex-wrap gap-x-6 gap-y-2 ps-8 lg:ps-0">
          <ArrowLink href={`/${lang}/docs/supabase/`}>{s.docs}</ArrowLink>
          <ArrowLink href={`/${lang}/docs/supabase-cloud/`}>{s.cloudDocs}</ArrowLink>
        </div>
      </div>
    </Section>
  );
}
