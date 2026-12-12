'use client';
import { RootProvider } from 'fumadocs-ui/provider/next';
import type { ComponentProps, ReactNode } from 'react';
import StaticSearchDialog from './search-dialog';

type I18n = ComponentProps<typeof RootProvider>['i18n'];

// The same theme switch as the dashboard: data-theme="light|dark" plus the
// .dark class, stored as "hangar-theme", following the system by default.
export function Providers({ i18n, children }: { i18n: I18n; children: ReactNode }) {
  return (
    <RootProvider
      i18n={i18n}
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
