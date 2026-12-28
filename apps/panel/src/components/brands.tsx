// Brand logos (Simple Icons, CC0). Logos stay in their brand colour; black
// ones (Next.js, Umami, GitHub) are drawn light on the dark theme.
import {
  siClaude,
  siCloudflare,
  siCursor,
  siDiscord,
  siDocker,
  siGithub,
  siGooglegemini,
  siHtml5,
  siLaravel,
  siMariadb,
  siMongodb,
  siNextdotjs,
  siNodedotjs,
  siNtfy,
  siPhp,
  siPlausibleanalytics,
  siPostgresql,
  siReact,
  siRedis,
  siSupabase,
  siTelegram,
  siUmami,
  siUptimekuma,
  siVite,
  siWireguard,
  siWordpress,
  type SimpleIcon,
} from 'simple-icons';

const BRANDS: Record<string, SimpleIcon> = {
  supabase: siSupabase,
  postgres: siPostgresql,
  mariadb: siMariadb,
  mongodb: siMongodb,
  redis: siRedis,
  wordpress: siWordpress,
  umami: siUmami,
  'uptime-kuma': siUptimekuma,
  plausible: siPlausibleanalytics,
  wireguard: siWireguard,
  nextjs: siNextdotjs,
  node: siNodedotjs,
  laravel: siLaravel,
  php: siPhp,
  vite: siVite,
  react: siReact,
  html: siHtml5,
  docker: siDocker,
  github: siGithub,
  cloudflare: siCloudflare,
  telegram: siTelegram,
  discord: siDiscord,
  ntfy: siNtfy,
  // AI tools (Ayarlar → AI).
  claude: siClaude,
  cursor: siCursor,
  gemini: siGooglegemini,
};

const luminance = (hex: string) => {
  const n = parseInt(hex, 16);
  const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};

// A near-black logo (GitHub, Next.js…) takes the text colour: light on dark, dark on light.
export function brandColor(id: string): string {
  const b = BRANDS[id];
  if (!b) return 'var(--text)';
  return luminance(b.hex) < 0.06 ? 'var(--text)' : `#${b.hex}`;
}

// The glow of a resource's card: its logo's colour (a near-black logo glows
// in the text colour), or the given fallback when it has no known logo.
export const brandGlow = (id: string | null | undefined, fallback: string) =>
  id && BRANDS[id] ? brandColor(id) : fallback;

export const hasBrand = (id: string | null | undefined): id is string => !!id && id in BRANDS;

// As an <svg> (HTML) …
export function BrandLogo({ id, size = 18, color }: { id: string; size?: number; color?: string }) {
  const b = BRANDS[id];
  if (!b) return null;
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" role="img" aria-label={b.title}>
      <path d={b.path} fill={color ?? brandColor(id)} />
    </svg>
  );
}

// … or inside another SVG, centred on (0, 0).
export function BrandGlyph({ id, size = 18, color }: { id: string; size?: number; color?: string }) {
  const b = BRANDS[id];
  if (!b) return null;
  const k = size / 24;
  return (
    <g transform={`translate(${-size / 2},${-size / 2}) scale(${k})`}>
      <path d={b.path} fill={color ?? brandColor(id)} />
    </g>
  );
}
