// MCP prompts: ready-made instructions for longer jobs.

import { config } from '../config.ts';
import { BUILD_APP } from './skills.ts';

export type Prompt = {
  name: string;
  title: string;
  description: string;
  arguments: { name: string; description: string; required?: boolean }[];
  admin?: boolean;
  text: (a: Record<string, string>) => string;
};

const MOVE_RULES = `
General rules:
- Talk to the user in their language. Explain each step briefly before doing it.
- Never ask the user to paste the supabase.com access token into the chat; it is saved in the Hangar panel (${config.panelUrl}/migrate).
- The database password is needed once; do not repeat it back or store it anywhere.
- After starting, call supabase_cloud_move_status about every 30 seconds until status is "done" or "failed". Summarise progress, not every log line.
- If it fails, read the log, explain the cause and suggest a fix. Do not retry blindly; a failed import leaves a half-filled Hangar project the user may delete first.
- "SQL errors" in the log are often harmless ("already exists"). Errors about the user's own tables, functions or policies matter; errors about platform schemas usually do not.`;

export const PROMPTS: Prompt[] = [
  {
    name: 'build_app',
    title: 'Build and ship an app on Hangar',
    description: 'Make (or change) a web app with a Supabase backend and put it live on Hangar.',
    arguments: [
      { name: 'idea', description: 'What the app should do.', required: true },
      { name: 'address', description: 'Where it should run, e.g. todo.example.com (optional).' },
      { name: 'stack', description: 'Default: Next.js + Supabase.' },
    ],
    text: (a) =>
      `${a.idea ? `Build this app and ship it on Hangar: ${a.idea}` : 'Build an app and ship it on Hangar.'}${a.address ? `\nAddress: ${a.address}` : ''}\nStack: ${a.stack || 'Next.js (App Router) + Supabase'}\n\nFollow these instructions:\n\n${BUILD_APP.replace(/^---[\s\S]*?---\n/, '')}`,
  },
  {
    name: 'move_from_supabase',
    title: 'supabase.com → Hangar',
    description: 'Move a Supabase Cloud project into Hangar, check it, and help switch the apps over.',
    arguments: [{ name: 'project', description: 'Name or ref of the supabase.com project (optional).' }],
    admin: true,
    text: (a) => `I want to move my supabase.com project${a.project ? ` "${a.project}"` : ''} into Hangar (self-hosted).

Plan:
1. Call supabase_cloud_list_projects and find the project (ask me if it is ambiguous). Call supabase_list_projects to see the Hangar projects already there.
2. Tell me what will be copied: database (tables, data, Auth users with passwords, RLS policies, functions, triggers, custom roles), Storage files, Edge Functions, Auth settings. And what will NOT: secret values (Edge Function secrets, OAuth client secrets, SMTP password), logs, backups, supabase.com-only features. Signed-in users will need to sign in again (new JWT secret); passwords keep working.
3. Ask me for the database password of the supabase.com project and for the name/address of the new Hangar project (suggest defaults).
4. Call supabase_cloud_import, then follow it with supabase_cloud_move_status.
5. When done, check the Hangar side: supabase_list_tables, row counts with supabase_execute_sql (auth.users and the biggest public tables), supabase_list_buckets, supabase_list_functions, supabase_get_advisors.
6. Walk me through todo_for_user. Edge Function secrets: ask me the values and set them with supabase_set_function_secrets. OAuth secrets: supabase_update_auth_config.
7. Apps: if my app runs on Hangar (app_list), offer to link it to the new project (app_update supabase_project) and redeploy. Otherwise tell me which env variables to change (supabase_get_project has the URL and keys).
8. Suggest keeping the supabase.com project paused (not deleted) for a few days.
${MOVE_RULES}`,
  },
  {
    name: 'move_to_supabase',
    title: 'Hangar → supabase.com',
    description: 'Copy a Hangar project into a new supabase.com project, check it, and help switch the apps over.',
    arguments: [
      { name: 'project', description: 'Hangar project slug (optional).' },
      { name: 'ref', description: 'Target supabase.com project ref (optional).' },
    ],
    admin: true,
    text: (
      a,
    ) => `I want to move my Hangar project${a.project ? ` "${a.project}"` : ''} to supabase.com${a.ref ? `, into the project ${a.ref}` : ''}.

Plan:
1. Call supabase_list_projects and supabase_cloud_list_projects; pick source and target with me.
2. The target must be a NEW, EMPTY supabase.com project on the same or a newer Postgres major version. If there is none, tell me to create one (region near my users; note the database password).
3. Tell me what will be copied: database (with Auth users), Storage files, Edge Functions with their secrets, Auth settings with OAuth/SMTP secrets. Signed-in users sign in again once.
4. Ask me for the target's database password. Call supabase_cloud_export, then follow it with supabase_cloud_move_status. If the target is not empty, explain and ask; use force only if I clearly agree.
5. When done, compare row counts (supabase_execute_sql on Hangar; on supabase.com through the official Supabase MCP if connected, or ask me).
6. Walk me through todo_for_user (OAuth callback URLs, app env variables).
7. Apps on Hangar using this project (app_list): set their env to the new URL and keys (app_set_env, redeploy).
8. Keep the Hangar project until I confirm everything works.
${MOVE_RULES}`,
  },
];
