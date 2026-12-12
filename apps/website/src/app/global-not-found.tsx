import '@/styles/global.css';
import type { Metadata } from 'next';
import { Logo } from '@/components/logo';

export const metadata: Metadata = { title: 'Not found · Hangar', robots: { index: false } };

// The 404 page of the static export (404.html). It cannot know the visitor's
// language, so it offers both.
export default function GlobalNotFound() {
  return (
    <html lang="en" className="dark" data-theme="dark">
      <body>
        <div className="hangar-bg" aria-hidden />
        <main className="mx-auto flex min-h-screen max-w-xl flex-col items-start justify-center gap-6 px-6">
          <Logo size={48} />
          <p className="eyebrow">404</p>
          <h1 className="text-4xl font-light tracking-tight text-[var(--text-strong)]">
            This bay is empty.
            <span className="mt-2 block text-2xl text-[var(--muted)]">Bu park yeri boş.</span>
          </h1>
          <p className="text-[var(--muted)]">
            The page you are looking for is not in this hangar. / Aradığın sayfa bu hangarda değil.
          </p>
          <div className="flex flex-wrap gap-3 text-sm">
            <a className="rounded-full bg-[var(--accent)] px-4 py-2 font-semibold text-[var(--accent-ink)]" href="/en/">
              Home
            </a>
            <a className="rounded-full border border-[var(--line)] px-4 py-2" href="/tr/">
              Ana sayfa
            </a>
            <a className="rounded-full border border-[var(--line)] px-4 py-2" href="/en/docs/">
              Docs
            </a>
          </div>
        </main>
      </body>
    </html>
  );
}
