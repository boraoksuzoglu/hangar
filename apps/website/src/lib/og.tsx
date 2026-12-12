// Open Graph images (1200×630), drawn at build time with next/og: the
// dashboard's dark theme, the ambient glows, the hangar arches and the page's
// title. One image per landing page and per docs page, in each language.
import fs from 'node:fs';
import path from 'node:path';
import { ImageResponse } from 'next/og';

const FONT_DIR = path.join(process.cwd(), 'node_modules/@fontsource/manrope/files');
const font = (subset: string, weight: number) =>
  fs.readFileSync(path.join(FONT_DIR, `manrope-${subset}-${weight}-normal.woff`));

let fonts: { name: string; data: Buffer; weight: 300 | 400 | 600 | 700; style: 'normal' }[] | null = null;
function loadFonts() {
  fonts ??= ([300, 400, 600] as const).flatMap((w) =>
    ['latin', 'latin-ext'].map((s) => ({ name: 'Manrope', data: font(s, w), weight: w, style: 'normal' as const })),
  );
  return fonts;
}

const ARCH = 'M6.5 24V17a9.5 9.5 0 0 1 19 0v7';
const DOOR = 'M12 24v-5h8v5';

function Arches() {
  // Nested arches, drawn smaller and fainter towards the back of the hangar.
  const ribs = [0, 1, 2, 3, 4, 5];
  return (
    <svg width="500" height="500" viewBox="0 0 32 32" style={{ position: 'absolute', right: -70, bottom: -120 }}>
      <defs>
        <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#e9ff9e" />
          <stop offset="1" stopColor="#9fd62a" />
        </linearGradient>
      </defs>
      {ribs.map((i) => {
        const k = 1 - i * 0.13;
        return (
          <path
            key={i}
            d={ARCH}
            fill="none"
            stroke={i === 0 ? 'url(#g)' : '#cdf25f'}
            strokeOpacity={i === 0 ? 1 : 0.42 - i * 0.06}
            strokeWidth={i === 0 ? 0.9 : 0.35}
            strokeLinecap="round"
            transform={`translate(${16 - 16 * k} ${24 - 24 * k}) scale(${k})`}
          />
        );
      })}
      <path d={DOOR} fill="none" stroke="url(#g)" strokeWidth={0.7} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function ogImage({ title, description, section }: { title: string; description?: string; section: string }) {
  return new ImageResponse(
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        padding: '64px 72px',
        position: 'relative',
        overflow: 'hidden',
        fontFamily: 'Manrope',
        color: '#eef1ec',
        backgroundColor: '#050607',
        backgroundImage:
          'radial-gradient(900px 520px at 0% -10%, rgba(205,242,95,0.16), transparent 62%), radial-gradient(800px 600px at 110% 120%, rgba(94,230,230,0.13), transparent 62%)',
      }}
    >
      <Arches />
      <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
        <svg width="64" height="64" viewBox="0 0 32 32">
          <defs>
            <linearGradient id="l" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stopColor="#e9ff9e" />
              <stop offset="1" stopColor="#9fd62a" />
            </linearGradient>
          </defs>
          <rect width="32" height="32" rx="10" fill="#0c0e0f" stroke="rgba(255,255,255,0.12)" />
          <path d={ARCH} fill="none" stroke="url(#l)" strokeWidth="2.8" strokeLinecap="round" />
          <path d={DOOR} fill="none" stroke="url(#l)" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <div style={{ display: 'flex', fontSize: 34, fontWeight: 600, letterSpacing: '-0.02em' }}>Hangar</div>
        <div
          style={{
            display: 'flex',
            marginLeft: 10,
            padding: '6px 16px',
            borderRadius: 999,
            border: '1px solid rgba(205,242,95,0.35)',
            color: '#cdf25f',
            fontSize: 20,
            fontWeight: 600,
            letterSpacing: '0.08em',
            textTransform: 'uppercase',
          }}
        >
          {section}
        </div>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 22, maxWidth: 760 }}>
        <div
          style={{
            display: 'flex',
            fontSize: title.length > 48 ? 56 : 72,
            fontWeight: 300,
            lineHeight: 1.05,
            letterSpacing: '-0.04em',
            color: '#ffffff',
          }}
        >
          {title}
        </div>
        {description ? (
          <div style={{ display: 'flex', fontSize: 28, lineHeight: 1.35, color: '#a3aaa5' }}>
            {description.length > 130 ? `${description.slice(0, 127).replace(/\s+\S*$/, '')}…` : description}
          </div>
        ) : null}
      </div>
      <div style={{ display: 'flex', fontSize: 22, color: '#8b928e', letterSpacing: '0.02em' }}>hangar.borao.dev</div>
    </div>,
    { width: 1200, height: 630, fonts: loadFonts() },
  );
}
