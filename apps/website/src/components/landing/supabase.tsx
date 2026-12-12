import type { ReactNode } from 'react';
import summary from '@/generated/mcp-summary.json';
import { t, type Mark, type Messages } from '@/messages';
import { BrandLogo } from '../brands';
import { Icon } from '../icons';
import { Logo } from '../logo';
import { ArrowLink, Section } from './chrome';

// The Supabase sections: why Hangar exists (official self-hosting is one
// Compose stack per project; Hangar manages many of them, like supabase.com
// does, on your own servers), and how it keeps each project small. Every
// claim is checked against Supabase's docs and Hangar's code; the full
// comparison is the docs page /docs/supabase-comparison.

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

// ---------------------------------------------------------------- contrast

function Contrast({ s }: { s: S }) {
  return (
    <div className="mt-14 grid gap-4 md:grid-cols-2">
      <div className="rounded-[var(--radius-card)] border border-dashed border-[var(--line-strong)] p-6 sm:p-8">
        <div className="flex items-center gap-2.5">
          <span className="opacity-70 grayscale">
            <BrandLogo id="supabase" size={18} />
          </span>
          <h3 className="text-[15px] font-semibold text-[var(--text-strong)]">{s.before.label}</h3>
        </div>
        <ul className="mt-6 space-y-4">
          {s.before.lines.map((l) => (
            <li key={l} className="flex items-start gap-3 text-[15px] leading-snug text-[var(--muted)]">
              <Icon name="minus" size={16} className="mt-0.5 shrink-0 opacity-60" />
              {l}
            </li>
          ))}
        </ul>
      </div>
      <div className="glass rounded-[var(--radius-card)] p-6 sm:p-8">
        <div className="flex items-center gap-2.5">
          <Logo size={20} />
          <h3 className="text-[15px] font-semibold text-[var(--text-strong)]">{s.after.label}</h3>
        </div>
        <ul className="mt-6 space-y-4">
          {s.after.lines.map((l) => (
            <li key={l} className="flex items-start gap-3 text-[15px] leading-snug text-[var(--text)]">
              <Icon name="check" size={16} className="mt-0.5 shrink-0 text-[var(--accent-text)]" />
              {l}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function ProjectShot({ alt }: { alt: string }) {
  const img = 'block h-auto w-full';
  return (
    <div className="mx-auto mt-10 overflow-hidden rounded-[var(--radius-card)] sm:mt-16 border border-[var(--line)] bg-[var(--panel-solid)] shadow-[var(--shadow-pop)]">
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
      <div className="glass mt-16 hidden overflow-hidden rounded-[var(--radius-card)] lg:block">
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

      {/* Tablets: one card per feature, the three answers stacked. Phones get
          the link to the full comparison instead, to keep the page short. */}
      <ul className="mt-16 hidden gap-3 md:grid md:grid-cols-2 lg:hidden" aria-label={t.caption}>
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

// ---------------------------------------------------------------- the sections

export function SupabaseSection() {
  const s = t.supabase;
  return (
    <Section id="supabase" eyebrow={s.eyebrow} title={s.title} lead={s.lead}>
      <Contrast s={s} />
      <ProjectShot alt={s.shotAlt} />
      <Compare t={s.table} />
      <p className="mt-5 hidden max-w-3xl text-xs leading-relaxed text-[var(--muted)] md:block">{s.note}</p>
      <div className="mt-10 flex flex-wrap gap-x-8 gap-y-3">
        <ArrowLink href="/docs/supabase-comparison/">{s.full}</ArrowLink>
        <ArrowLink href="/docs/supabase/">{s.docs}</ArrowLink>
      </div>
    </Section>
  );
}

const MAX_MB = Math.max(...t.light.presets.map((p) => p.mb));

export function LightSection() {
  const l = t.light;
  return (
    <Section id="light" eyebrow={l.eyebrow} title={l.title} lead={l.lead}>
      <p className="eyebrow mt-14">{l.presetsLabel}</p>
      <ol className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        {l.presets.map((p) => (
          <li
            key={p.name}
            className="flex flex-col rounded-[var(--radius-card)] border border-[var(--line)] p-4 sm:p-5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-[15px] font-semibold text-[var(--text-strong)]">{p.name}</h3>
              {p.tag && (
                <span className="rounded-full border border-[var(--line)] px-2 py-0.5 text-[11px] text-[var(--muted)]">
                  {p.tag}
                </span>
              )}
            </div>
            <p className="mt-2 text-sm leading-snug text-[var(--muted)]">{p.runs}</p>
            <div className="mt-auto pt-6">
              <p className="num text-2xl text-[var(--text-strong)]">
                ~{p.mb}
                <span className="ms-1 text-sm text-[var(--muted)]">MB</span>
              </p>
              <div className="mt-2 h-1 overflow-hidden rounded-full bg-[var(--surface-2)]" aria-hidden>
                <div
                  className="h-full rounded-full bg-[var(--accent)]"
                  style={{ width: `${Math.round((p.mb / MAX_MB) * 100)}%` }}
                />
              </div>
            </div>
          </li>
        ))}
      </ol>
      <p className="mt-4 max-w-3xl text-xs leading-relaxed text-[var(--muted)]">{l.mbNote}</p>

      <div className="glass mt-10 rounded-[var(--radius-card)] p-6 sm:p-8">
        <div className="flex items-center gap-2.5">
          <Icon name="clock" size={18} className="text-[var(--accent-text)]" />
          <p className="eyebrow !text-[var(--accent-text)]">{l.onDemandLabel}</p>
        </div>
        <p className="mt-4 max-w-2xl text-xl leading-snug font-light tracking-tight text-[var(--text-strong)] sm:text-2xl">
          {l.studio}
        </p>
        <ul className="mt-5 space-y-2 text-sm leading-relaxed text-[var(--muted)]">
          {l.others.map((o) => (
            <li key={o}>{o}</li>
          ))}
        </ul>
      </div>
      <div className="mt-6">
        <ArrowLink href="/docs/supabase/#components">{l.docs}</ArrowLink>
      </div>
    </Section>
  );
}
