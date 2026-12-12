// hangar_domains: every address in one place (domains.ts): list, add,
// change and remove. Hangar decides what an address becomes from what it
// points at: a main domain, a redirect, a Supabase project's extra address or
// a path route (a host + path served by an app); or a redirect to any URL.

import * as D from '../domains.ts';
import { proxyStatus } from '../projects.ts';
import { HttpError } from '../projects.ts';
import { type Tool, need, str } from './tool.ts';

const target = (a: Record<string, any>) => ({
  type: str(a.target_type) || (a.redirect !== undefined && a.redirect !== null && a.redirect !== '' ? 'redirect' : ''),
  slug: str(a.target),
  to: str(a.redirect_to),
  url: a.redirect,
  permanent: a.permanent,
  keepPath: a.keep_path,
  server: a.server,
  stripPrefix: a.strip_prefix,
  timeoutS: a.timeout_s,
  makeMain: a.make_main,
});

export function domainTools(): Tool[] {
  return [
    {
      name: 'hangar_domains',
      title: 'Addresses (domains and paths)',
      description:
        'Every address Hangar serves, grouped by host: main domains of apps, Supabase projects and web services, redirect domains (301 to a main domain), redirects to any URL (a whole host or a path), extra addresses of Supabase projects, and path routes (example.com/api/ served by an app). Actions: ' +
        'list (optional resource "app:<slug>", "project:<slug>", "service:<slug>"); ' +
        'add {address, target_type, target | redirect_to}: address is "example.com", "www.example.com" or "example.com/api". Hangar decides: a host for a target without a main domain becomes its main domain; for a target that has one, a redirect (apps, services) or an extra address (Supabase projects), or the main one with make_main (the old main then redirects to it). A host + path goes to an app as a path route: if another app on the same server owns the host, the path is added to that host; if nothing uses the host yet, it becomes a path-only host (its root answers 404, only the paths are served; certificate and DNS as usual). target_type "redirect" with redirect_to (a main domain of a Hangar resource) adds a 301 redirect that follows that resource. ' +
        'Redirect to ANY URL: {address, redirect: "https://example.org/page", permanent (default true: 301; false: 302), keep_path}: address may be a host (the whole host redirects; keep_path default true: example.com/a?x=1 -> <url>/a?x=1) or a host + path (example.com/old -> only that path and below; keep_path default false; with true example.com/old/a?x=1 -> <url>/a?x=1). A path redirect goes on an app\'s main domain, a path-only host or a redirecting host; on an unused host a path-only host is made. Only http(s) URLs without spaces, quotes, braces, ; $ # \\; no query in the URL with keep_path. server: where a new host is served (default main). ' +
        "update {address, …}: a path's strip_prefix / timeout_s / app (target), make_main for a redirect or extra address, a URL redirect's redirect / permanent / keep_path, or another target (removed and added there). " +
        "remove {address}: removing an app's main domain while other apps serve paths of it keeps those paths working (the host becomes path-only). " +
        'After adding, check DNS with hangar_check_domain (the host, with the server the result names).',
      input: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'add', 'update', 'remove'] },
          address: {
            type: 'string',
            description:
              'Host or host + path, e.g. example.com, www.example.com, example.com/api (a short name becomes <name>.<default domain>).',
          },
          target_type: {
            type: 'string',
            enum: ['app', 'service', 'project', 'redirect'],
            description: 'add/update: what the address points at (project = Supabase project).',
          },
          target: { type: 'string', description: 'add/update: slug of the app, service or Supabase project.' },
          redirect_to: {
            type: 'string',
            description:
              'target_type redirect: the main domain to redirect to (of an app, service or Supabase project).',
          },
          redirect: {
            type: 'string',
            description:
              'add/update: redirect the address to this URL (any http/https URL, e.g. https://example.org/page).',
          },
          permanent: {
            type: 'boolean',
            description: 'redirect: true = 301 permanent (default), false = 302 temporary.',
          },
          keep_path: {
            type: 'boolean',
            description:
              'redirect: append the rest of the path and the query to the URL. Default true for a host, false for a path.',
          },
          server: {
            type: 'string',
            description:
              'redirect on a host nothing uses yet: the server that serves it (name; default the main server).',
          },
          strip_prefix: {
            type: 'boolean',
            description:
              'Paths: remove the prefix before passing the request on (example.com/api/users reaches the app as /users). Default false.',
          },
          timeout_s: {
            type: 'integer',
            description: 'Paths: seconds without data before the proxy closes the connection, 10-86400 (default 60).',
          },
          make_main: {
            type: 'boolean',
            description:
              "Host only: make it the target's main address (add), or make this redirect / extra address the main one (update).",
          },
          resource: { type: 'string', description: 'list: only this resource\'s addresses, e.g. "app:web".' },
        },
        required: ['action'],
      },
      readOnlyOk: true,
      run: async (a, ctx) => {
        const act = need(a, 'action');
        if (act === 'list') {
          const hosts = await D.listAddresses(ctx.user, {
            resource: str(a.resource) || undefined,
            proxy: await proxyStatus().catch(() => ({})),
          });
          return {
            hosts: hosts.map((h) => ({
              host: h.host,
              server: h.serverName,
              ...(h.pathOnly ? { path_only: true, root: '404 (only the paths are served)' } : {}),
              tls: h.tls ? `${h.tls.state}${h.tls.message ? `: ${h.tls.message}` : ''}` : null,
              addresses: h.rows.map((r) => ({
                address: r.address,
                type: r.type,
                target: r.target ? `${r.target.kind}:${r.target.slug}` : null,
                ...(r.type === 'supabase' ? { main: !!r.primary } : {}),
                ...(r.redirectTo !== undefined ? { redirect_to: r.redirectTo } : {}),
                ...(r.url ? { redirect: { url: r.url, permanent: r.permanent, keep_path: r.keepPath } } : {}),
                ...(r.type === 'path' ? { strip_prefix: r.strip, timeout_s: r.timeout, state: r.state } : {}),
                ...(r.note ? { note: r.note } : {}),
              })),
            })),
            catch_all: (await D.catchAllList(ctx.user)).map((x) => ({ app: x.app, server: x.serverName })),
          };
        }
        if (ctx.readOnly) throw new HttpError(403, 'read-only token: only action "list"');
        if (act === 'add') {
          const r = await D.addAddress(ctx.user, { address: need(a, 'address'), ...target(a) });
          return {
            ...r,
            next: `Check DNS: hangar_check_domain {domain: "${r.host}"${r.dnsServer ? `, server: "${r.dnsServer}"` : ''}}. The certificate follows once DNS points at the server.`,
          };
        }
        if (act === 'update') return D.updateAddress(ctx.user, { address: need(a, 'address'), ...target(a) });
        if (act === 'remove') return D.removeAddress(ctx.user, need(a, 'address'));
        throw new HttpError(400, 'action: list, add, update or remove');
      },
    },
  ];
}
