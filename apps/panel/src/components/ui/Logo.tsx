// The Hangar logo.

import { useId } from 'react';

export function Logo({ size = 28 }: { size?: number }) {
  // A unique gradient id per logo: a copy inside a hidden (display: none)
  // part of the page would otherwise leave the visible one without colour.
  const id = `hangar-logo-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden>
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#e9ff9e" />
          <stop offset="1" stopColor="#9fd62a" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="10" fill="#0c0e0f" stroke="rgb(255 255 255 / 0.1)" />
      <path
        d="M6.5 24V17a9.5 9.5 0 0 1 19 0v7"
        fill="none"
        stroke={`url(#${id})`}
        strokeWidth="2.8"
        strokeLinecap="round"
      />
      <path
        d="M12 24v-5h8v5"
        fill="none"
        stroke={`url(#${id})`}
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
