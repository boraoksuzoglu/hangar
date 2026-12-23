// Name formats shared by the core and the agent (the core imports this file
// by relative path). The agent checks every name again on its side (defence
// in depth), with the same patterns.
//
// No imports: anything may use these.

/** Short name (slug) of a project, app, service or group: 3-32 characters, starts with a letter. */
export const SLUG_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;

/** A lowercase host name with at least two labels (example.com, www.example.com). */
export const DOMAIN_RE = /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Name of a joined server: up to 31 characters, lowercase letters, digits and hyphens. */
export const SERVER_NAME_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;

export const isSlug = (v: unknown): v is string => typeof v === 'string' && SLUG_RE.test(v);
export const isDomain = (v: unknown): v is string => typeof v === 'string' && DOMAIN_RE.test(v);

/** A TCP/UDP port: an integer 1-65535. */
export const isPort = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 65535;
