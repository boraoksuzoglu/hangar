import type { Metadata } from 'next';
import { Logo } from '@/components/logo';

export const metadata: Metadata = { title: 'Not found', robots: { index: false } };

// The 404 page of the static export (404.html).
export default function NotFound() {
  return (
    <>
      <div className="hangar-bg" aria-hidden />
      <main className="mx-auto flex min-h-screen max-w-xl flex-col items-start justify-center gap-6 px-6">
        <Logo size={48} />
        <p className="eyebrow">404</p>
        <h1 className="text-4xl font-light tracking-tight text-[var(--text-strong)]">This bay is empty.</h1>
        <p className="text-[var(--muted)]">The page you are looking for is not in this hangar.</p>
        <div className="flex flex-wrap gap-3 text-sm">
          <a className="rounded-full bg-[var(--accent)] px-4 py-2 font-semibold text-[var(--accent-ink)]" href="/">
            Home
          </a>
          <a className="rounded-full border border-[var(--line)] px-4 py-2" href="/docs/">
            Docs
          </a>
        </div>
      </main>
    </>
  );
}
