// Translation resources. One JSON file per namespace and language under
// src/locales/<locale>/<namespace>.json; English is bundled with the panel
// (it is the fallback for every other language), the other languages are
// loaded on demand, one small chunk per namespace, when they are selected.
//
// The namespace list is fixed here. Each namespace belongs to one feature
// (see the ownership table in the i18n guide), so people translating
// different screens never edit the same file. A new namespace: add its JSON
// file for every locale and one import + entry below.
import account from '../locales/en/account.json';
import apps from '../locales/en/apps.json';
import auth from '../locales/en/auth.json';
import backups from '../locales/en/backups.json';
import common from '../locales/en/common.json';
import components from '../locales/en/components.json';
import domains from '../locales/en/domains.json';
import panelErrors from '../locales/en/errors.json';
// API error codes: the server's catalog is the source (apps/server/src/locales/<locale>/errors.json);
// the panel adds only its own client-side codes (NETWORK, UNKNOWN).
import serverErrors from '../../../server/src/locales/en/errors.json';
// The one-click services' texts (size names and hints, modes, tuning notes,
// template descriptions and first-run notes) are also the server's catalogs:
// the server sends them in English with their ids, and the panel names them
// in its language (useServiceTexts in ServiceSize.tsx).
import serverSizes from '../../../server/src/locales/en/sizes.json';
import serverTemplates from '../../../server/src/locales/en/templates.json';
import failover from '../locales/en/failover.json';
import functions from '../locales/en/functions.json';
import groups from '../locales/en/groups.json';
import jobs from '../locales/en/jobs.json';
import migrate from '../locales/en/migrate.json';
import nav from '../locales/en/nav.json';
import overview from '../locales/en/overview.json';
import projects from '../locales/en/projects.json';
import security from '../locales/en/security.json';
import services from '../locales/en/services.json';
import settingsAi from '../locales/en/settings-ai.json';
import settingsAudit from '../locales/en/settings-audit.json';
import settingsBackups from '../locales/en/settings-backups.json';
import settingsEmail from '../locales/en/settings-email.json';
import settingsNotifications from '../locales/en/settings-notifications.json';
import settingsServers from '../locales/en/settings-servers.json';
import settingsSystem from '../locales/en/settings-system.json';
import settingsUptime from '../locales/en/settings-uptime.json';
import settingsUsers from '../locales/en/settings-users.json';
import status from '../locales/en/status.json';
import vpn from '../locales/en/vpn.json';

/** The English resources: the runtime fallback and the source of the typed keys (i18next.d.ts). */
const errors = { ...serverErrors, ...panelErrors };

export const en = {
  account,
  apps,
  auth,
  backups,
  common,
  components,
  domains,
  errors,
  failover,
  functions,
  groups,
  jobs,
  migrate,
  nav,
  overview,
  projects,
  security,
  services,
  'settings-ai': settingsAi,
  'settings-audit': settingsAudit,
  'settings-backups': settingsBackups,
  'settings-email': settingsEmail,
  'settings-notifications': settingsNotifications,
  'settings-servers': settingsServers,
  'settings-system': settingsSystem,
  'settings-uptime': settingsUptime,
  'settings-users': settingsUsers,
  sizes: serverSizes,
  status,
  templates: serverTemplates,
  vpn,
};

export type Namespace = keyof typeof en;
export const NAMESPACES = Object.keys(en) as Namespace[];

// Every other language, one lazy chunk per file. English is excluded: it is
// already in the main bundle above.
const lazy = import.meta.glob<{ default: Record<string, unknown> }>(['../locales/*/*.json', '!../locales/en/*.json']);

// The server's catalogs (errors, sizes, templates) in the other languages, also on demand.
const SERVER_NAMESPACES = ['errors', 'sizes', 'templates'];
const serverLazy = import.meta.glob<{ default: Record<string, unknown> }>([
  '../../../server/src/locales/*/errors.json',
  '../../../server/src/locales/*/sizes.json',
  '../../../server/src/locales/*/templates.json',
  '!../../../server/src/locales/en/*.json',
]);

/** One namespace of a non-English language; an empty object when the file does not exist (English fills in). */
export async function loadNamespace(locale: string, ns: string): Promise<Record<string, unknown>> {
  const load = lazy[`../locales/${locale}/${ns}.json`];
  const own = load ? (await load()).default : {};
  if (!SERVER_NAMESPACES.includes(ns)) return own;
  const server = serverLazy[`../../../server/src/locales/${locale}/${ns}.json`];
  return { ...(server ? (await server()).default : {}), ...own };
}
