// Tabs.

import { useEffect, useRef, useState, type ReactNode } from 'react';

// Segmented tabs (NavLink className helper + container).
export const tabClass = ({ isActive }: { isActive: boolean }) =>
  `whitespace-nowrap rounded-control-sm px-3.5 py-1.5 text-sm transition ${
    isActive
      ? 'bg-tab text-tab-ink font-medium shadow-[var(--tab-active-shadow)]'
      : 'text-muted hover:text-[var(--text)] hover:bg-surface-2'
  }`;

// A row that scrolls sideways on a narrow screen: the edge that has more
// items behind it fades out, and the active item ([aria-current]) is
// scrolled into view.
export function useScrollRow<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  const activeEl = useRef<Element | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => {
      const left = el.scrollLeft > 2;
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
      setEdges((e) => (e.left === left && e.right === right ? e : { left, right }));
    };
    update();
    el.addEventListener('scroll', update, { passive: true });
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => {
      el.removeEventListener('scroll', update);
      ro.disconnect();
    };
  }, []);
  // After every render: bring a newly active item into view.
  useEffect(() => {
    const el = ref.current;
    const active = el?.querySelector<HTMLElement>('[aria-current]');
    if (!el || !active || active === activeEl.current) return;
    activeEl.current = active;
    if (el.scrollWidth > el.clientWidth)
      el.scrollTo({ left: active.offsetLeft - (el.clientWidth - active.offsetWidth) / 2 });
  });
  const fade = `linear-gradient(to right, ${edges.left ? 'transparent, black 28px' : 'black'}, ${edges.right ? 'black calc(100% - 28px), transparent' : 'black'})`;
  return { ref, style: { maskImage: fade, WebkitMaskImage: fade } };
}

export function Tabs({ children }: { children: ReactNode }) {
  const row = useScrollRow<HTMLElement>();
  return (
    <nav
      ref={row.ref}
      className="glass inline-flex max-w-full gap-1 overflow-x-auto rounded-control p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      style={row.style}
    >
      {children}
    </nav>
  );
}
