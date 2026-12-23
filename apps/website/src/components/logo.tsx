import { useId } from 'react';

// The Hangar mark, as in the dashboard (apps/panel/src/components/ui/Logo.tsx → Logo): an
// arch with a door, lime on a dark tile. public/logo.svg is the same mark.
export const HANGAR_ARCH = 'M6.5 24V17a9.5 9.5 0 0 1 19 0v7';
export const HANGAR_DOOR = 'M12 24v-5h8v5';

export function Logo({ size = 28, className }: { size?: number; className?: string }) {
  const id = `hangar-logo-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden className={className}>
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#e9ff9e" />
          <stop offset="1" stopColor="#9fd62a" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="10" fill="#0c0e0f" stroke="rgb(255 255 255 / 0.1)" />
      <path d={HANGAR_ARCH} fill="none" stroke={`url(#${id})`} strokeWidth="2.8" strokeLinecap="round" />
      <path
        d={HANGAR_DOOR}
        fill="none"
        stroke={`url(#${id})`}
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function Wordmark({ size = 30 }: { size?: number }) {
  return (
    <span className="inline-flex items-center gap-2.5">
      <Logo size={size} />
      <span className="text-[15px] font-semibold tracking-tight text-[var(--text-strong)]">Hangar</span>
    </span>
  );
}

/** The mark as an image (its own SVG document, so several copies on a page never share gradient ids). */
export function LogoImage({ size = 28 }: { size?: number }) {
  return <img src="/logo.svg" width={size} height={size} alt="" aria-hidden className="shrink-0" />;
}

export function WordmarkImage({ size = 28 }: { size?: number }) {
  return (
    <span className="inline-flex items-center gap-2.5">
      <LogoImage size={size} />
      <span className="text-[15px] font-semibold tracking-tight text-[var(--text-strong)]">Hangar</span>
    </span>
  );
}
