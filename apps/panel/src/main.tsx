// Starts the panel in the browser.

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import { App } from './App.tsx';
import { watchTheme } from './lib/theme.tsx';
import { initI18n } from './i18n/index.ts';

watchTheme();
// The language's translations are loaded before the first render (English is
// bundled; another language is one round of small chunks).
initI18n().finally(() =>
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  ),
);
