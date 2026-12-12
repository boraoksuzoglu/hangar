import type { ReactNode } from 'react';

// `/` only: it sends the visitor to /en/ or /tr/ (see page.tsx).
export default function RootRedirectLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body style={{ background: '#050607', color: '#eef1ec', fontFamily: 'system-ui, sans-serif' }}>{children}</body>
    </html>
  );
}
