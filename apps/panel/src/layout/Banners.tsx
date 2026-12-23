// What takes the place of, or stands above, every page.

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errorText } from '../lib/api.ts';
import { ask, Button, ErrorBox, Logo, Notice } from '../components/ui/index.ts';
import { CodeBlock } from '../components/CodeBlock.tsx';
import { useAppState } from '../lib/app-state.ts';

// A restored copy in rehearsal mode (./hangar restore-all --rehearsal): it
// sends nothing, backs up nothing and changes no DNS until an admin ends it.
export function RehearsalBanner() {
  const { t } = useTranslation('nav');
  const { state, refresh } = useAppState();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const end = async () => {
    if (!(await ask({ title: t('rehearsal.endTitle'), body: t('rehearsal.endBody'), confirm: t('rehearsal.end') })))
      return;
    setBusy(true);
    setErr(null);
    try {
      await api('/rehearsal/end', { method: 'POST' });
      await refresh();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mb-4">
      <Notice tone="warn">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="font-medium">{t('rehearsal.title')}</div>
            <div className="text-sm text-muted">{t('rehearsal.body')}</div>
          </div>
          {state.user?.role === 'admin' && (
            <Button onClick={end} loading={busy}>
              {t('rehearsal.end')}
            </Button>
          )}
        </div>
      </Notice>
      <ErrorBox error={err} />
    </div>
  );
}

export function SetupMissing() {
  const { t } = useTranslation('nav');
  return (
    <div className="mx-auto mt-24 max-w-md space-y-3 px-4 text-center">
      <div className="flex justify-center">
        <Logo size={40} />
      </div>
      <h1 className="text-xl font-semibold">{t('setupMissing.title')}</h1>
      <p className="text-sm text-muted">{t('setupMissing.body')}</p>
      <CodeBlock lang="bash" className="text-left" code="sudo ./hangar setup-link" />
    </div>
  );
}
