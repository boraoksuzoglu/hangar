// Unsaved changes: the bar and the warning on leaving.

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Button } from './Button.tsx';

/** Ask before leaving the page (reload, closing the tab) while `on`. */
export function useLeaveWarning(on: boolean) {
  useEffect(() => {
    if (!on) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [on]);
}

/**
 * Sticky bar at the bottom of the viewport while a form has unsaved changes
 * (and for a few seconds after a save). Rendered at the page root, like
 * Modal. Save submits the form `formId` or calls `onSave`; `alt` is a
 * second way to save beside it (e.g. "Save only" next to "Save and
 * deploy"). Leaving the page with unsaved changes asks first.
 */
export function SaveBar({
  dirty,
  busy,
  error,
  saved,
  changed = [],
  formId,
  onSave,
  saveLabel,
  saveDisabled = false,
  alt,
  onReset,
}: {
  dirty: boolean;
  busy: boolean;
  error: string | null;
  saved: string | null;
  /** What changed, shown under the title ("Source · Advanced", variable names…). */
  changed?: string[];
  formId?: string;
  onSave?: () => void;
  /** Defaults to "Save". */
  saveLabel?: string;
  saveDisabled?: boolean;
  alt?: { label: string; onClick: () => void };
  onReset: () => void;
}) {
  const { t } = useTranslation('common');
  useLeaveWarning(dirty);
  const [shownSaved, setShownSaved] = useState<string | null>(saved);
  useEffect(() => {
    setShownSaved(saved);
    if (!saved) return;
    const t = setTimeout(() => setShownSaved(null), 4000);
    return () => clearTimeout(t);
  }, [saved]);
  // While the bar is up the page gets room below, so it never covers the last fields.
  const shown = dirty || !!shownSaved;
  useEffect(() => {
    if (!shown) return;
    document.body.style.paddingBottom = '6rem';
    return () => {
      document.body.style.paddingBottom = '';
    };
  }, [shown]);
  if (!shown) return null;
  return createPortal(
    <div className="pointer-events-none fixed inset-x-0 bottom-0 z-40 flex justify-center px-3 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:px-4">
      <div className="glass-strong rise pointer-events-auto flex w-full max-w-2xl flex-wrap items-center gap-x-4 gap-y-2 rounded-card px-4 py-3 shadow-[var(--shadow-float)] sm:px-5">
        {dirty ? (
          <>
            <div className="min-w-0 flex-1 basis-44">
              <div className="flex items-center gap-2 text-sm font-medium">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--warn)] shadow-[0_0_10px_color-mix(in_srgb,var(--warn)_var(--glow-strength),transparent)]" />
                {t('saveBar.unsaved')}
              </div>
              {error ? (
                <div className="text-xs text-[var(--bad-text)]">{error}</div>
              ) : (
                changed.length > 0 && <div className="truncate text-xs text-muted">{changed.join(' · ')}</div>
              )}
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="ghost" onClick={onReset} disabled={busy}>
                {t('actions.cancel')}
              </Button>
              {alt && (
                <Button type="button" onClick={alt.onClick} disabled={busy || saveDisabled}>
                  {alt.label}
                </Button>
              )}
              <Button
                type={formId ? 'submit' : 'button'}
                form={formId}
                onClick={formId ? undefined : onSave}
                variant="primary"
                loading={busy}
                disabled={saveDisabled}
              >
                {saveLabel ?? t('actions.save')}
              </Button>
            </div>
          </>
        ) : (
          <div className="flex items-center gap-2 text-sm">
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)] shadow-[0_0_10px_color-mix(in_srgb,var(--accent)_var(--glow-strength),transparent)]" />
            {shownSaved}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
