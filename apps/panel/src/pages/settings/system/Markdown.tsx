// The little Markdown the changelog uses.

import { type ReactNode } from 'react';

// ---------------- markdown-lite (release notes, changelog) ----------------

// **bold**, `code` and [links](https://…); other link targets stay plain text.
function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /\*\*([^*]+)\*\*|`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const k = out.length;
    if (m[1] !== undefined)
      out.push(
        <strong key={k} className="font-semibold text-[var(--text)]">
          {m[1]}
        </strong>,
      );
    else if (m[2] !== undefined)
      out.push(
        <code key={k} className="rounded-code bg-surface-3 px-1 py-px font-mono text-[0.92em]">
          {m[2]}
        </code>,
      );
    else if (/^https?:\/\//.test(m[4]))
      out.push(
        <a
          key={k}
          href={m[4]}
          target="_blank"
          rel="noreferrer noopener"
          className="text-[var(--accent)] hover:underline"
        >
          {m[3]}
        </a>,
      );
    else out.push(m[3]);
    last = re.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Headings, bullet lists and paragraphs: enough for CHANGELOG.md (no raw HTML). */
export function Markdown({ text, skipTitle = false }: { text: string; skipTitle?: boolean }) {
  type Block = { t: 'h'; level: number; text: string } | { t: 'ul'; items: string[] } | { t: 'p'; text: string };
  const blocks: Block[] = [];
  let list: string[] | null = null;
  let para: string[] = [];
  const flush = () => {
    if (para.length) blocks.push({ t: 'p', text: para.join(' ') });
    if (list) blocks.push({ t: 'ul', items: list });
    para = [];
    list = null;
  };
  for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.trimEnd();
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    const li = /^\s*[-*]\s+(.*)$/.exec(line);
    if (/^\[[^\]]+\]:\s*\S+$/.test(line)) continue; // link definitions
    if (h) {
      flush();
      if (!(skipTitle && h[1].length === 1))
        blocks.push({ t: 'h', level: h[1].length, text: h[2].replace(/^\[([^\]]+)\]/, '$1') });
    } else if (li) {
      if (para.length) flush();
      (list ??= []).push(li[1]);
    } else if (!line.trim()) flush();
    else if (list && /^\s+\S/.test(raw)) list[list.length - 1] += ` ${line.trim()}`;
    else {
      if (list) flush();
      para.push(line.trim());
    }
  }
  flush();
  return (
    <div className="space-y-2 text-sm leading-relaxed text-[var(--text)]/85">
      {blocks.map((b, i) =>
        b.t === 'h' ? (
          b.level <= 2 ? (
            <h3 key={i} className={`text-[15px] font-semibold tracking-tight text-[var(--text)] ${i ? 'pt-4' : ''}`}>
              {inline(b.text)}
            </h3>
          ) : (
            <h4 key={i} className="pt-1 text-xs font-semibold tracking-wide text-muted">
              {inline(b.text)}
            </h4>
          )
        ) : b.t === 'ul' ? (
          <ul key={i} className="list-disc space-y-1 pl-5 marker:text-muted">
            {b.items.map((x, j) => (
              <li key={j}>{inline(x)}</li>
            ))}
          </ul>
        ) : (
          <p key={i} className="text-muted">
            {inline(b.text)}
          </p>
        ),
      )}
    </div>
  );
}
