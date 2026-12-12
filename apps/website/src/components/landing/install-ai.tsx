'use client';
import { useId, useState } from 'react';
import { t } from '@/messages';
import { BrandLogo } from '../brands';
import { CopyButton } from '../copy-button';
import { Icon } from '../icons';

type Kind = 'agent' | 'chat';
const KINDS: Kind[] = ['agent', 'chat'];

/** The prompt with its <placeholders> marked, so people see what to replace. */
function PromptText({ text }: { text: string }) {
  return (
    <>
      {text.split(/(<[^>]+>)/).map((part, i) =>
        part.startsWith('<') ? (
          <span key={i} className="text-[var(--accent-text)]">
            {part}
          </span>
        ) : (
          part
        ),
      )}
    </>
  );
}

/** "Install with AI": a short prompt that points an AI assistant at the install guide (docs/install-with-ai). */
export function InstallWithAi() {
  const a = t.hero.ai;
  const [kind, setKind] = useState<Kind>('agent');
  const id = useId();
  const prompt = a[kind].prompt;
  const open = [
    { name: 'Claude', href: `https://claude.ai/new?${new URLSearchParams({ q: prompt })}`, brand: true },
    { name: 'ChatGPT', href: `https://chatgpt.com/?${new URLSearchParams({ prompt })}`, brand: false },
  ];
  return (
    <div className="glass mt-3 rounded-[var(--radius-inner)] p-4 text-left">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <p className="flex items-center gap-2 text-[13.5px] font-semibold text-[var(--text-strong)]">
          <Icon name="bolt" size={15} className="text-[var(--accent-text)]" />
          {a.title}
        </p>
        <div role="tablist" aria-label={a.tabsLabel} className="flex rounded-full bg-[var(--surface-2)] p-0.5">
          {KINDS.map((k) => (
            <button
              key={k}
              type="button"
              role="tab"
              id={`${id}-${k}`}
              aria-selected={kind === k}
              aria-controls={`${id}-panel`}
              onClick={() => setKind(k)}
              className={`rounded-full px-3 py-1 text-xs transition ${
                kind === k
                  ? 'bg-[var(--tab-active-bg)] font-semibold text-[var(--tab-active-text)] shadow-[var(--tab-active-shadow)]'
                  : 'text-[var(--muted)] hover:text-[var(--text-strong)]'
              }`}
            >
              {a[k].tab}
            </button>
          ))}
        </div>
      </div>
      <div id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${kind}`}>
        <p className="mt-2 text-xs text-[var(--muted)]">{a[kind].hint}</p>
        <div className="mt-3 flex items-start gap-2 rounded-[var(--radius-inner)] bg-[var(--code-bg)] py-2 pr-1.5 pl-3.5">
          <p className="min-w-0 flex-1 py-1 font-mono text-[12.5px] leading-6 [overflow-wrap:anywhere] text-[var(--text)]">
            <PromptText text={prompt} />
          </p>
          <CopyButton text={prompt} label={t.hero.copy} done={t.hero.copied} />
        </div>
        {kind === 'chat' && (
          <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-[var(--muted)]">
            {a.openIn}
            {open.map((o) => (
              <a
                key={o.name}
                href={o.href}
                target="_blank"
                rel="noreferrer noopener"
                className="inline-flex items-center gap-1.5 rounded-full border border-[var(--line)] px-3 py-1 text-[var(--text)] transition hover:bg-[var(--surface-3)] hover:text-[var(--text-strong)]"
              >
                {o.brand && (
                  <span aria-hidden className="contents">
                    <BrandLogo id="claude" size={12} />
                  </span>
                )}
                {o.name}
                <Icon name="external" size={12} className="text-[var(--muted)]" />
              </a>
            ))}
          </div>
        )}
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-[var(--muted)]">
        <span>{a.note}</span>
        <a
          href="/docs/install-with-ai/"
          className="inline-flex items-center gap-1 font-semibold text-[var(--accent-text)] transition hover:text-[var(--text-strong)]"
        >
          {a.guide}
          <Icon name="arrow" size={13} />
        </a>
      </div>
    </div>
  );
}
