'use client';
import { useState } from 'react';
import { Icon } from './icons';

export function CopyButton({ text, label, done }: { text: string; label: string; done: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1600);
        });
      }}
      className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-[var(--muted)] transition hover:bg-[var(--surface-3)] hover:text-[var(--text-strong)]"
      aria-label={copied ? done : label}
      title={copied ? done : label}
    >
      <Icon name={copied ? 'check' : 'copy'} size={15} />
    </button>
  );
}
