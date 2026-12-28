// API tests: the real core against a fake agent (no Docker needed).
//
// One core runs for all of them and they build on each other (the first ones
// create the accounts), so the order below matters. A new test goes into the
// file of its subject in api/.

import './api/sign-in.ts';
import './api/projects.ts';
import './api/apps.ts';
import './api/services.ts';
import './api/restore-all.ts';
import './api/github.ts';
import './api/notifications.ts';
import './api/supabase.ts';
import './api/monitoring.ts';
import './api/restore-drill.ts';
import './api/mcp-tools.ts';
import './api/alerts.ts';
import './api/servers.ts';
import './api/groups.ts';
import './api/quotas.ts';
import './api/addresses.ts';
import './api/versions.ts';
import './api/audit.ts';
import './api/moves.ts';
import './api/mcp-scopes.ts';
import './api/failover.ts';
import './api/vpn.ts';
import './api/sign-out.ts';
