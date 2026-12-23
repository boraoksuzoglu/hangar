// Read-only code: commands, config files and snippets, highlighted like the
// code editor (same --syn-* colours, both themes) with a copy button and an
// optional file-name bar. The text shows at once; the colours follow when the
// highlighter (highlight.ts, loaded on demand) has run. A single value (one
// URL or key) is a CopyField instead; logs stay plain <pre>.
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { CodeLang, Segment } from '../lib/highlight.ts';

export type { CodeLang };

let mod: Promise<typeof import('../lib/highlight.ts')> | null = null;
const cache = new Map<string, Segment[]>();

function useHighlight(code: string, lang: CodeLang): Segment[] | null {
  const key = `${lang}\0${code}`;
  const [done, setDone] = useState<{ key: string; segs: Segment[] } | null>(null);
  useEffect(() => {
    if (lang === 'text' || cache.has(key)) return;
    let alive = true;
    (mod ??= import('../lib/highlight.ts'))
      .then((m) => m.highlight(code, lang))
      .then((segs) => {
        if (cache.size > 200) cache.delete(cache.keys().next().value!);
        cache.set(key, segs);
        if (alive) setDone({ key, segs });
      })
      .catch(() => {}); // stays plain text
    return () => {
      alive = false;
    };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return cache.get(key) ?? (done?.key === key ? done.segs : null);
}

const CopyIcon = () => (
  <svg
    width="13"
    height="13"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden
  >
    <rect x="9" y="9" width="12" height="12" rx="2.5" />
    <path d="M5 15H4.5A1.5 1.5 0 0 1 3 13.5v-9A1.5 1.5 0 0 1 4.5 3h9A1.5 1.5 0 0 1 15 4.5V5" />
  </svg>
);
const CheckIcon = () => (
  <svg
    width="13"
    height="13"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden
  >
    <path d="M5 12.5l4.5 4.5L19 7.5" />
  </svg>
);

export function CopyButton({
  value,
  label,
  compact = false,
  className = '',
}: {
  value: string;
  label?: string;
  compact?: boolean;
  className?: string;
}) {
  const { t } = useTranslation('common');
  const [copied, setCopied] = useState(false);
  const text = copied ? t('actions.copied') : (label ?? t('actions.copy'));
  return (
    <button
      type="button"
      onClick={async () => {
        await navigator.clipboard.writeText(value);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
      className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-control-sm px-2.5 text-xs font-medium transition ${
        copied ? 'text-[var(--accent-text)]' : 'text-muted hover:bg-surface-3 hover:text-strong'
      } ${className}`}
      aria-label={text}
    >
      {copied ? <CheckIcon /> : <CopyIcon />}
      {/* Beside the code on a phone: the icon alone, so the code keeps the width. */}
      <span className={compact ? 'hidden sm:inline' : ''}>{text}</span>
    </button>
  );
}

export function CodeBlock({
  code,
  lang = 'text',
  title,
  wrap = false,
  copy = true,
  copyValue,
  maxHeight,
  actions,
  className = '',
}: {
  code: string;
  lang?: CodeLang;
  /** A file name or label in a bar above the code (e.g. ".cursor/mcp.json"). */
  title?: ReactNode;
  /** Wrap long lines instead of scrolling sideways (long one-line commands). */
  wrap?: boolean;
  copy?: boolean;
  /** What the copy button copies, when not the code as shown. */
  copyValue?: string;
  /** Scroll inside the block past this height (CSS length or px). */
  maxHeight?: number | string;
  /** Extra controls in the bar, before the copy button. */
  actions?: ReactNode;
  className?: string;
}) {
  const segs = useHighlight(code, lang);
  // Wrapped: long words may break anywhere, but a flag (--scope) stays whole.
  const body = (
    <pre
      className={`min-w-0 flex-1 overflow-auto px-3.5 py-3 font-mono text-[12px] leading-[1.65] text-[var(--text)] ${wrap ? 'whitespace-pre-wrap [overflow-wrap:anywhere] [&_.syn-attr]:whitespace-nowrap' : 'whitespace-pre'}`}
      style={maxHeight !== undefined ? { maxHeight } : undefined}
    >
      <code>
        {segs
          ? segs.map(([text, cls], i) =>
              cls ? (
                <span key={i} className={cls}>
                  {text}
                </span>
              ) : (
                text
              ),
            )
          : code}
      </code>
    </pre>
  );
  const button = copy && <CopyButton value={copyValue ?? code} compact={!title && !actions} />;
  return (
    <div className={`overflow-hidden rounded-inner border border-line bg-code ${className}`}>
      {title || actions ? (
        <>
          <div className="flex min-h-9 items-center justify-between gap-2 border-b border-line bg-code-strong py-1 pr-1 pl-3.5">
            <div className="min-w-0 truncate font-mono text-[11.5px] text-muted">{title}</div>
            <div className="flex shrink-0 items-center gap-1">
              {actions}
              {button}
            </div>
          </div>
          {body}
        </>
      ) : (
        <div className="flex items-start">
          {body}
          {button && <div className="shrink-0 p-1.5 pl-0">{button}</div>}
        </div>
      )}
    </div>
  );
}
