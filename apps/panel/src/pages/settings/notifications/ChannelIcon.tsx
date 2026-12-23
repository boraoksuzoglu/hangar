// The logos of the channels.

import { useTranslation } from 'react-i18next';
import { BrandLogo } from '../../../components/brands.tsx';
import { type ChannelType } from './model.ts';

// ---------------- icons ----------------

function SlackLogo({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      role="img"
      aria-label="Slack" // i18n-ignore
    >
      <path
        fill="#E01E5A"
        d="M5.04 15.17a2.53 2.53 0 1 1-2.52-2.53h2.52v2.53zm1.27 0a2.53 2.53 0 0 1 5.05 0v6.31a2.53 2.53 0 1 1-5.05 0v-6.31z"
      />
      <path
        fill="#36C5F0"
        d="M8.83 5.04a2.53 2.53 0 1 1 2.53-2.52v2.52H8.83zm0 1.27a2.53 2.53 0 0 1 0 5.05H2.52a2.53 2.53 0 0 1 0-5.05h6.31z"
      />
      <path
        fill="#2EB67D"
        d="M18.96 8.83a2.53 2.53 0 1 1 2.52 2.53h-2.52V8.83zm-1.27 0a2.53 2.53 0 0 1-5.05 0V2.52a2.53 2.53 0 0 1 5.05 0v6.31z"
      />
      <path
        fill="#ECB22E"
        d="M15.17 18.96a2.53 2.53 0 1 1-2.53 2.52v-2.52h2.53zm0-1.27a2.53 2.53 0 0 1 0-5.05h6.31a2.53 2.53 0 0 1 0 5.05h-6.31z"
      />
    </svg>
  );
}

export function Glyph({ type, size = 18 }: { type: ChannelType; size?: number }) {
  const { t } = useTranslation('settings-notifications');
  if (type === 'telegram' || type === 'discord' || type === 'ntfy') return <BrandLogo id={type} size={size} />;
  if (type === 'slack') return <SlackLogo size={size} />;
  const stroke = {
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
  } as const;
  return type === 'email' ? (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-label={t('types.email.label')} role="img">
      <rect x="3" y="5" width="18" height="14" rx="2.5" {...stroke} />
      <path d="m4 7 8 6 8-6" {...stroke} />
    </svg>
  ) : (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-label={t('types.webhook.label')} role="img">
      <path d="M9 7.5a3 3 0 1 1 4.6 2.5L16.5 15" {...stroke} />
      <path d="M7.4 11.6 4.6 16.5A3 3 0 1 0 9 19h6" {...stroke} />
      <path d="M17 19a3 3 0 1 0-.5-5.95L13.6 8" {...stroke} />
    </svg>
  );
}

export function ChannelIcon({ type }: { type: ChannelType }) {
  return (
    <span className="grid h-10 w-10 shrink-0 place-items-center rounded-tile border border-[var(--line)] bg-surface-2 text-[var(--text)]/80">
      <Glyph type={type} size={20} />
    </span>
  );
}
