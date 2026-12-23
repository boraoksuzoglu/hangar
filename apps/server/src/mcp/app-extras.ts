// app_secret_files, app_folders and app_routes: secret files mounted into an
// app's containers, folders whose content deploys keep, and path prefixes of other apps' domains an app serves.

import { audit } from '../lib/db.ts';
import * as A from '../apps/apps.ts';
import { HttpError } from '../lib/errors.ts';
import {
  deleteSecretFile,
  listSecretFiles,
  MAX_SECRET_FILES,
  secretFilesPending,
  setSecretFile,
} from '../apps/secret-files.ts';
import { backupFolders, folderBackupHistory, listFolders } from '../apps/folders.ts';
import { incomingRoutes, routesView, setRoutes } from '../apps/path-routes.ts';
import { type Tool, appArg, need, str } from './tool.ts';

export function appExtraTools(): Tool[] {
  return [
    {
      name: 'app_secret_files',
      title: 'Secret files of an app',
      description: `Files mounted read-only into the app's containers (the app, its workers and cron jobs) at a path you choose, e.g. an Apple .p8 key at /run/secrets/apple.p8 or a Google service-account JSON. Stored encrypted; write-only: list returns path, size, sha256 prefix and time, never the content. Max ${MAX_SECRET_FILES} files of 256 KB. Changes apply on the next deploy (app_deploy); a restart (app_manage) is enough when only the content of an existing path changed. Not available at build time and not for static sites. Not the app's source files (those are app_write_files).`,
      input: {
        type: 'object',
        properties: {
          app: appArg,
          action: { type: 'string', enum: ['list', 'set', 'delete'] },
          path: {
            type: 'string',
            description:
              'Absolute path inside the container, e.g. /run/secrets/apple.p8 (letters, digits and . _ @ + = -; not system paths like /etc/hosts or /proc).',
          },
          content: { type: 'string', description: 'set: the file content.' },
          encoding: {
            type: 'string',
            enum: ['text', 'base64'],
            description: 'set: text (default, utf8) or base64 for binary files.',
          },
        },
        required: ['app', 'action'],
      },
      readOnlyOk: true,
      limited: 'app',
      run: async (a, ctx) => {
        const x = A.appForUser(ctx.user, need(a, 'app'));
        const action = str(a.action);
        if (action === 'list') return { files: listSecretFiles(x), pending_redeploy: secretFilesPending(x) };
        if (ctx.readOnly) throw new HttpError(403, 'TOKEN_READ_ONLY');
        if (action === 'set') {
          const r = setSecretFile(ctx.user, x, { path: a.path, content: a.content, encoding: a.encoding });
          audit(ctx.user.id, 'mcp.app.secret_file', x.slug, String(a.path));
          return {
            ...r,
            next: r.restartEnough
              ? 'Redeploy with app_deploy (or restart with app_manage) to apply.'
              : 'Redeploy with app_deploy to apply.',
          };
        }
        if (action === 'delete') {
          const r = deleteSecretFile(ctx.user, x, a.path);
          audit(ctx.user.id, 'mcp.app.secret_file', x.slug, `delete ${String(a.path)}`);
          return { ...r, next: 'Redeploy with app_deploy to apply.' };
        }
        throw new HttpError(400, 'MCP_ACTION_LIST_SET_DELETE');
      },
    },
    {
      name: 'app_folders',
      title: 'Persistent folders of an app',
      description:
        "The app's persistent folders with the size of their data, and their backups. Choose the folders with app_update (folders). backup takes an encrypted backup now. Restoring a backup and deleting a folder's data are done in the panel.",
      input: {
        type: 'object',
        properties: { app: appArg, action: { type: 'string', enum: ['list', 'backup'] } },
        required: ['app', 'action'],
      },
      readOnlyOk: true,
      limited: 'app',
      run: async (a, ctx) => {
        const x = A.appForUser(ctx.user, need(a, 'app'));
        const action = str(a.action);
        if (action === 'list') return { folders: await listFolders(x), backups: folderBackupHistory(x, 20) };
        if (ctx.readOnly) throw new HttpError(403, 'TOKEN_READ_ONLY');
        if (action !== 'backup') throw new HttpError(400, 'MCP_ACTION_LIST_BACKUP');
        const b = await backupFolders(x, 'manual', ctx.user.id);
        if (!b) throw new HttpError(409, 'APP_FOLDERS_NONE');
        return b;
      },
    },
    {
      name: 'app_routes',
      title: 'Path routes of an app',
      description:
        "Lets an app also serve path prefixes of another app's domain on the same server, e.g. a static website owns example.com and this API app serves example.com/api/ (strip_prefix: /api/x reaches the app as /x) and example.com/socket.io/ (not stripped), with WebSockets. The domain must be the main domain of another live app on the same server, or a path-only host there (made with hangar_domains: a host whose root answers 404 and that only serves paths). set replaces the whole list ([] removes all); at most 20. list also shows routes other apps add to this app's domain, and why a route is off (owner moved, deleted or not live). A route whose app is stopped answers 503.",
      input: {
        type: 'object',
        properties: {
          app: { type: 'string', description: 'Slug of the app that serves the paths.' },
          action: { type: 'string', enum: ['list', 'set'] },
          routes: {
            type: 'array',
            description: 'set: the full list.',
            items: {
              type: 'object',
              properties: {
                domain: { type: 'string', description: 'Main domain of the other app, e.g. example.com.' },
                path_prefix: {
                  type: 'string',
                  description: 'Starts and ends with "/", e.g. /api/ (not "/"). Letters, digits and . _ ~ -.',
                },
                strip_prefix: {
                  type: 'boolean',
                  description: 'Remove the prefix before passing the request on (default false).',
                },
                timeout_s: {
                  type: 'integer',
                  description:
                    'Seconds without data before the proxy closes the connection, 10-86400 (default 60). Raise it for WebSockets without pings or long requests.',
                },
              },
              required: ['domain', 'path_prefix'],
            },
          },
        },
        required: ['app', 'action'],
      },
      readOnlyOk: true,
      limited: 'app',
      run: async (a, ctx) => {
        const x = A.appForUser(ctx.user, need(a, 'app'));
        const action = str(a.action);
        const view = (list: ReturnType<typeof routesView>) =>
          list.map((r) => ({
            domain: r.domain,
            path_prefix: r.pathPrefix,
            strip_prefix: r.stripPrefix,
            timeout_s: r.timeoutS,
            state: r.state,
            ...(r.message ? { note: r.message } : {}),
          }));
        if (action === 'list')
          return {
            routes: view(routesView(x)),
            on_my_domain: incomingRoutes(x).map((r) => ({
              app: r.app,
              path_prefix: r.pathPrefix,
              strip_prefix: r.stripPrefix,
              state: r.state,
            })),
          };
        if (ctx.readOnly) throw new HttpError(403, 'TOKEN_READ_ONLY');
        if (action !== 'set') throw new HttpError(400, 'MCP_ACTION_LIST_SET');
        const r = await setRoutes(ctx.user, x, a.routes ?? []);
        audit(ctx.user.id, 'mcp.app.routes', x.slug);
        return { routes: view(r), next: 'Live at once (no deploy needed). Check with hangar_check_url.' };
      },
    },
  ];
}
