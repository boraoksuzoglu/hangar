// The "more" menu.

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';

// A "⋯" button with a small menu (moved here from Addresses: used on several pages).
export type MenuItem = { label: ReactNode; onClick?: () => void; href?: string; danger?: boolean } | null;

/** A "⋯" button with a small menu (rendered at the page root, so cards never clip it). */
export function Menu({ label, items, disabled = false }: { label: string; items: MenuItem[]; disabled?: boolean }) {
  const [pos, setPos] = useState<{ top: number; right: number; up: boolean } | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const list = items.filter((x): x is NonNullable<MenuItem> => !!x);
  const close = () => setPos(null);
  useEffect(() => {
    if (!pos) return;
    const onDown = (e: MouseEvent) =>
      !box.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node) && close();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        close();
        btn.current?.focus();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [pos]);
  useLayoutEffect(() => {
    if (pos) box.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [pos]);
  const open = () => {
    const r = btn.current!.getBoundingClientRect();
    const up = r.bottom + 44 * list.length + 16 > window.innerHeight;
    setPos({ top: up ? r.top - 6 : r.bottom + 6, right: Math.max(8, window.innerWidth - r.right), up });
  };
  const move = (e: ReactKeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const els = [...(box.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const i = els.indexOf(document.activeElement as HTMLElement);
    els[(i + (e.key === 'ArrowDown' ? 1 : -1) + els.length) % els.length]?.focus();
  };
  const cls = (danger?: boolean) =>
    `block w-full rounded-row px-3 py-2 text-left text-sm outline-none hover:bg-surface-3 focus-visible:bg-surface-3 ${danger ? 'text-[var(--bad-strong)]' : ''}`;
  return (
    <>
      <button
        ref={btn}
        type="button"
        disabled={disabled}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={!!pos}
        onClick={() => (pos ? close() : open())}
        className="grid h-8 w-8 shrink-0 place-items-center rounded-control-sm text-muted transition hover:bg-surface-3 hover:text-strong disabled:opacity-40"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
          <circle cx="5" cy="12" r="1.8" />
          <circle cx="12" cy="12" r="1.8" />
          <circle cx="19" cy="12" r="1.8" />
        </svg>
      </button>
      {pos &&
        createPortal(
          <div
            ref={box}
            role="menu"
            aria-label={label}
            onKeyDown={move}
            className="glass-strong rise fixed z-50 min-w-48 rounded-panel p-1.5"
            style={{ right: pos.right, ...(pos.up ? { bottom: window.innerHeight - pos.top } : { top: pos.top }) }}
          >
            {list.map((it, i) =>
              it.href ? (
                <a
                  key={i}
                  role="menuitem"
                  href={it.href}
                  target="_blank"
                  rel="noreferrer"
                  className={cls(it.danger)}
                  onClick={close}
                >
                  {it.label}
                </a>
              ) : (
                <button
                  key={i}
                  role="menuitem"
                  type="button"
                  className={cls(it.danger)}
                  onClick={() => {
                    close();
                    it.onClick?.();
                  }}
                >
                  {it.label}
                </button>
              ),
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
