import { ImageResponse } from 'next/og';

// The Hangar mark as a 180×180 PNG for iOS home screens.
export const dynamic = 'force-static';
export const revalidate = false;

const size = { width: 180, height: 180 };

export function GET() {
  return new ImageResponse(
    <div style={{ width: '100%', height: '100%', display: 'flex', background: '#0c0e0f' }}>
      <svg width="180" height="180" viewBox="0 0 32 32">
        <defs>
          <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#e9ff9e" />
            <stop offset="1" stopColor="#9fd62a" />
          </linearGradient>
        </defs>
        <path
          d="M6.5 24V17a9.5 9.5 0 0 1 19 0v7"
          fill="none"
          stroke="url(#g)"
          strokeWidth="2.8"
          strokeLinecap="round"
        />
        <path
          d="M12 24v-5h8v5"
          fill="none"
          stroke="url(#g)"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </div>,
    size,
  );
}
