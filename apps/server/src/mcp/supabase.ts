// supabase_* tools: everything about the Supabase projects on the Hangar servers.

import type { Tool } from './tool.ts';
import { projectTools } from './supabase/projects.ts';
import { databaseTools } from './supabase/database.ts';
import { authTools } from './supabase/auth.ts';
import { functionTools } from './supabase/functions.ts';
import { storageTools } from './supabase/storage.ts';
import { operationTools } from './supabase/operations.ts';
import { cloudTools } from './supabase/cloud.ts';

export { projectOf } from './supabase/common.ts';

export const supabaseTools = (): Tool[] => [
  ...projectTools(),
  ...databaseTools(),
  ...authTools(),
  ...functionTools(),
  ...storageTools(),
  ...operationTools(),
  ...cloudTools(),
];
