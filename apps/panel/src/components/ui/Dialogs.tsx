// Dialogs: a modal, asking before something happens, start/stop buttons that ask.

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { api, errorText } from '../../lib/api.ts';
import { Button } from './Button.tsx';

export function Modal({
  open,
  onClose,
  title,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
}) {
  const { t } = useTranslation('common');
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);
  if (!open) return null;
  // Rendered at the page root: glass (backdrop-filter) and animated ancestors
  // would otherwise become the box a fixed element is placed in.
  return createPortal(
    // Phones: a sheet from the bottom that can grow to the full height; the
    // body scrolls, the title and close button stay.
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-overlay backdrop-blur-sm sm:items-center sm:p-4"
      onMouseDown={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="glass-strong rise flex max-h-[100dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-sheet sm:max-h-[88vh] sm:rounded-sheet"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between gap-3 px-5 pt-5 pb-1 sm:px-6">
          <div className="min-w-0 text-lg font-semibold tracking-tight break-words">{title}</div>
          <button
            className="grid h-8 w-8 shrink-0 place-items-center rounded-control-sm text-muted transition hover:bg-surface-4 hover:text-strong"
            onClick={onClose}
            aria-label={t('actions.close')}
          >
            ✕
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pt-3 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:px-6">
          {children}
        </div>
      </div>
    </div>,
    document.body,
  );
}

// A question before an action (delete, remove, turn off): the panel's own
// dialog instead of the browser's confirm(). `if (await ask({...}))` goes on
// when confirmed. ConfirmHost (mounted once in App.tsx) shows it.
export type AskOptions = {
  title: string;
  body?: ReactNode;
  /** The confirm button's text (default "Confirm"). */
  confirm?: string;
  /** false: an ordinary action (primary button) rather than a destructive one. */
  danger?: boolean;
};

let askHandler: ((o: AskOptions) => Promise<boolean>) | null = null;

export function ask(o: AskOptions): Promise<boolean> {
  if (askHandler) return askHandler(o);
  return Promise.resolve(
    window.confirm([o.title, typeof o.body === 'string' ? o.body : ''].filter(Boolean).join('\n\n')),
  );
}

/**
 * Start / restart / stop of a project, app or service, at the right of its
 * page header (beside the name). Only the actions that make sense now are
 * shown; stopping asks first. `path` is the resource's actions endpoint
 * (POST <path>/<action>).
 */
export function RunActions({
  path,
  running,
  stopped,
  busy = false,
  restart = true,
  kind,
  noun,
  stopNote,
  onDone,
}: {
  path: string;
  running: boolean;
  stopped: boolean;
  /** Something is in progress (creating, deploying…): nothing can be pressed. */
  busy?: boolean;
  restart?: boolean;
  /** What is stopped, for the stop question ("Stop this project?"). */
  kind?: 'project' | 'app' | 'service';
  /** @deprecated Use `kind`. A translated noun for "Stop {{noun}}?". */
  noun?: string;
  /** What stopping means for it (defaults to "uses no memory; its data is kept"). */
  stopNote?: string;
  onDone: () => void;
}) {
  const { t } = useTranslation('common');
  const [doing, setDoing] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const act = async (a: 'start' | 'restart' | 'stop') => {
    if (a === 'stop') {
      const ok = await ask({
        title: kind ? t(`runActions.stopTitle.${kind}`) : t('runActions.stopTitleNoun', { noun: noun ?? '' }),
        body: stopNote ?? t('runActions.stopNote'),
        confirm: t('actions.stop'),
      });
      if (!ok) return;
    }
    setDoing(a);
    setErr(null);
    try {
      await api(`${path}/${a}`, { method: 'POST' });
      onDone();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setDoing(null);
    }
  };
  const off = busy || doing !== null;
  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex flex-wrap items-center justify-end gap-2">
        {stopped && (
          <Button variant="primary" onClick={() => act('start')} loading={doing === 'start'} disabled={off}>
            {t('actions.start')}
          </Button>
        )}
        {running && restart && (
          <Button onClick={() => act('restart')} loading={doing === 'restart'} disabled={off}>
            {t('actions.restart')}
          </Button>
        )}
        {running && (
          <Button onClick={() => act('stop')} loading={doing === 'stop'} disabled={off}>
            {t('actions.stop')}
          </Button>
        )}
      </div>
      {err && <div className="max-w-sm text-right text-xs text-[var(--bad-text)]">{err}</div>}
    </div>
  );
}

export function ConfirmHost() {
  const { t } = useTranslation('common');
  const [cur, setCur] = useState<AskOptions | null>(null);
  const resolver = useRef<((ok: boolean) => void) | null>(null);
  useEffect(() => {
    askHandler = (o) =>
      new Promise<boolean>((resolve) => {
        resolver.current?.(false);
        resolver.current = resolve;
        setCur(o);
      });
    return () => {
      askHandler = null;
    };
  }, []);
  const close = (ok: boolean) => {
    setCur(null);
    resolver.current?.(ok);
    resolver.current = null;
  };
  return (
    <Modal open={!!cur} onClose={() => close(false)} title={cur?.title ?? ''}>
      {cur && (
        <div className="space-y-5">
          {cur.body && <div className="text-sm leading-relaxed text-muted">{cur.body}</div>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" onClick={() => close(false)}>
              {t('actions.cancel')}
            </Button>
            <Button
              type="button"
              autoFocus
              variant={cur.danger === false ? 'primary' : 'danger'}
              onClick={() => close(true)}
            >
              {cur.confirm ?? t('actions.confirm')}
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
