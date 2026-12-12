'use client';
import { RootProvider } from 'fumadocs-ui/provider/next';
import type { ReactNode } from 'react';
import StaticSearchDialog from './search-dialog';

// The same theme switch as the dashboard: data-theme="light|dark" plus the
// .dark class, stored as "hangar-theme", following the system by default.
export function Providers({ children }: { children: ReactNode }) {
  return (
    <RootProvider
      theme={{
        attribute: ['class', 'data-theme'],
        defaultTheme: 'system',
        enableSystem: true,
        storageKey: 'hangar-theme',
      }}
      search={{ SearchDialog: StaticSearchDialog }}
    >
      {children}
    </RootProvider>
  );
}
