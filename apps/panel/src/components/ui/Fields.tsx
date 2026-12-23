// Form fields, copying and secrets.

import { useState, type ReactNode, type InputHTMLAttributes } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, type BtnVariant } from './Button.tsx';

// `group`: for a set of buttons (option cards, pills) rather than one input;
// a <label> would forward clicks on its text to the first button.
export function Field({
  label,
  hint,
  group = false,
  children,
}: {
  label: string;
  hint?: ReactNode;
  group?: boolean;
  children: ReactNode;
}) {
  const body = (
    <>
      <span className="block text-[13px] font-medium text-[var(--text)]/90">{label}</span>
      {children}
      {hint && <span className="block text-xs text-muted">{hint}</span>}
    </>
  );
  return group ? <div className="space-y-1.5">{body}</div> : <label className="block space-y-1.5">{body}</label>;
}

export function CopyField({
  value,
  secret = false,
  onReveal,
}: {
  value: string | null;
  secret?: boolean;
  onReveal?: () => Promise<void>;
}) {
  const { t } = useTranslation('common');
  const [busy, setBusy] = useState(false);
  const hidden = secret && value === null;
  return (
    <div className="flex items-center gap-2">
      <code className="min-w-0 flex-1 truncate rounded-control border border-line bg-code px-3 py-2 font-mono text-xs text-[var(--text)]/90">
        {hidden ? '••••••••••••••••••••••••••••••••' : value}
      </code>
      {hidden && onReveal ? (
        <Button
          loading={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await onReveal();
            } finally {
              setBusy(false);
            }
          }}
        >
          {t('actions.show')}
        </Button>
      ) : (
        <CopyButton value={value ?? ''} />
      )}
    </div>
  );
}

/** A "Copy" button that says "Copied" for a moment. */
export function CopyButton({
  value,
  label,
  variant = 'secondary',
  className = '',
}: {
  value: string | (() => string);
  /** Defaults to "Copy". */
  label?: string;
  variant?: BtnVariant;
  className?: string;
}) {
  const { t } = useTranslation('common');
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      variant={variant}
      className={className}
      onClick={async () => {
        const text = typeof value === 'function' ? value() : value;
        if (!text) return;
        await navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? t('actions.copied') : (label ?? t('actions.copy'))}
    </Button>
  );
}

const EYE =
  'M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12zM12 14.75a2.75 2.75 0 1 0 0-5.5 2.75 2.75 0 0 0 0 5.5z';

const EYE_OFF =
  'M3 3l18 18M10.6 5.6A9.6 9.6 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a16 16 0 0 1-2.9 3.7M6.6 6.6C3.9 8.3 2.5 12 2.5 12s3.5 6.5 9.5 6.5c1.6 0 3-.4 4.2-1M9.9 9.9a2.75 2.75 0 0 0 3.9 3.9';

/**
 * A secret that is not a login password (API keys, tokens, SMTP and webhook
 * secrets, env values): a text input masked with CSS (.secret-masked), not
 * type="password". Browsers treat password fields as a login form (Firefox
 * offers to save the panel password on route changes and may autofill it
 * into them); password managers are told to keep out. The eye shows the value.
 */
export function SecretInput({
  value,
  onChange,
  className = '',
  inputClassName = '',
  revealable = true,
  ...rest
}: {
  value: string;
  onChange: (v: string) => void;
  /** Classes of the wrapper (width, flex). */
  className?: string;
  /** Classes of the input itself (font, size). */
  inputClassName?: string;
  revealable?: boolean;
} & Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type' | 'className'>) {
  const { t } = useTranslation('common');
  const [shown, setShown] = useState(false);
  return (
    <span className={`relative block min-w-0 ${className}`}>
      <input
        {...rest}
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        data-1p-ignore=""
        data-lpignore="true"
        data-bwignore=""
        data-form-type="other"
        className={`${shown || !value ? '' : 'secret-masked'} ${revealable ? '!pr-10' : ''} ${inputClassName}`}
      />
      {revealable && (
        <button
          type="button"
          onClick={() => setShown(!shown)}
          disabled={rest.disabled}
          aria-label={shown ? t('secret.hideValue') : t('secret.showValue')}
          aria-pressed={shown}
          title={shown ? t('actions.hide') : t('actions.show')}
          className="absolute top-1/2 right-1.5 grid h-7 w-7 -translate-y-1/2 place-items-center rounded-control-sm text-muted transition outline-none hover:bg-surface-3 hover:text-strong focus-visible:ring-4 focus-visible:ring-[var(--focus-ring)] disabled:opacity-40"
        >
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.7}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden
          >
            <path d={shown ? EYE_OFF : EYE} />
          </svg>
        </button>
      )}
    </span>
  );
}
