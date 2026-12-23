// Security headers of the panel site. The core serves the panel itself (the
// proxy in front only forwards), so they are set here and apply the same in
// every proxy mode (nginx, Caddy, none):
//   - every panel-host response: HSTS (only when the panel URL is https),
//     X-Content-Type-Options;
//   - the panel page (index.html, also /status): Content-Security-Policy,
//     X-Frame-Options, Referrer-Policy.
// The CSP allows only this origin: Vite's chunks, CodeMirror, the bundled
// fonts (fontsource) and the API are same-origin. The inline theme script in
// index.html (it runs before the first paint) is allowed by its hash,
// computed from the very file that is served, so editing it needs no other
// change. Styles may be inline (React style attributes, CodeMirror's
// injected styles). The favicon and the TOTP QR code are data: URLs.
// WebAuthn (passkeys) needs nothing in the CSP.

import { createHash } from 'node:crypto';

/** 'sha256-…' sources of the inline (no src) scripts of an HTML page. */
export function inlineScriptHashes(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\bsrc\s*=/i.test(m[1])) continue;
    out.push(`'sha256-${createHash('sha256').update(m[2], 'utf8').digest('base64')}'`);
  }
  return out;
}

export function panelCsp(html: string, https: boolean): string {
  return [
    `default-src 'self'`,
    `script-src 'self' ${inlineScriptHashes(html).join(' ')}`.trim(),
    `style-src 'self' 'unsafe-inline'`,
    `img-src 'self' data: blob:`,
    `font-src 'self' data:`,
    `connect-src 'self'`,
    `object-src 'none'`,
    `base-uri 'none'`,
    `form-action 'self'`,
    `frame-ancestors 'none'`,
    ...(https ? ['upgrade-insecure-requests'] : []),
  ].join('; ');
}

// One year. Not includeSubDomains: other sites may live under the panel's name.
export const HSTS = 'max-age=31536000';
