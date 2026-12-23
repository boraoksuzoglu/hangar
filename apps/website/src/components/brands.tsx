// Brand logos (Simple Icons, CC0), drawn the way the dashboard draws them
// (apps/panel/src/components/brands.tsx): brand colour, near-black logos in the text colour.
import {
  siClaude,
  siCloudflare,
  siDiscord,
  siDocker,
  siGithub,
  siGooglegemini,
  siMariadb,
  siMongodb,
  siNextdotjs,
  siNginx,
  siCaddy,
  siNodedotjs,
  siNtfy,
  siPlausibleanalytics,
  siPostgresql,
  siRedis,
  siSupabase,
  siTelegram,
  siUmami,
  siUptimekuma,
  siVite,
  siWordpress,
  type SimpleIcon,
} from 'simple-icons';

export const BRANDS = {
  supabase: siSupabase,
  postgres: siPostgresql,
  mariadb: siMariadb,
  mongodb: siMongodb,
  redis: siRedis,
  wordpress: siWordpress,
  umami: siUmami,
  'uptime-kuma': siUptimekuma,
  plausible: siPlausibleanalytics,
  nextjs: siNextdotjs,
  node: siNodedotjs,
  vite: siVite,
  docker: siDocker,
  github: siGithub,
  cloudflare: siCloudflare,
  telegram: siTelegram,
  discord: siDiscord,
  ntfy: siNtfy,
  claude: siClaude,
  gemini: siGooglegemini,
  nginx: siNginx,
  caddy: siCaddy,
} satisfies Record<string, SimpleIcon>;

export type BrandId = keyof typeof BRANDS;

const luminance = (hex: string) => {
  const n = parseInt(hex, 16);
  const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};

export function brandColor(id: BrandId): string {
  const b = BRANDS[id];
  return luminance(b.hex) < 0.06 ? 'var(--text)' : `#${b.hex}`;
}

export function BrandLogo({ id, size = 18, mono }: { id: BrandId; size?: number; mono?: boolean }) {
  const b = BRANDS[id];
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" role="img" aria-label={b.title}>
      <path d={b.path} fill={mono ? 'currentColor' : brandColor(id)} />
    </svg>
  );
}

/** Inside another SVG, centred on (0, 0). */
export function BrandGlyph({ id, size = 18 }: { id: BrandId; size?: number }) {
  const b = BRANDS[id];
  return (
    <g transform={`translate(${-size / 2},${-size / 2}) scale(${size / 24})`} aria-hidden>
      <path d={b.path} fill={brandColor(id)} />
    </g>
  );
}
