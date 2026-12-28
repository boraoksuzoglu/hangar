# Changelog

All notable changes to Hangar are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and Hangar uses
[semantic versions](https://semver.org/) (0.x while it is young: a minor
version can change things). The panel shows this file in its system
settings, so entries are short and written for the people who run Hangar.
How to cut a release: [Releasing](https://hangar.borao.dev/docs/contributing/releasing/).

## [Unreleased]

## [0.8.9] - 2026-12-28

### Added

- WireGuard: "Recent use" shows which device used which database, and when. Websites are never recorded.

### Fixed

- Failover: switching an app to the other server by hand is no longer refused when a file is just being copied there; it waits for it.

## [0.8.8] - 2026-12-28

### Added

- WireGuard is on the Overview map, with how many devices are connected.
- You get a notification when WireGuard should run and does not, and another one when it runs again.

### Fixed

- Taking over a WireGuard: a note elsewhere in the old file no longer becomes a device's name.

## [0.8.7] - 2026-12-28

### Added

- **WireGuard** (New app → Ready-made): connect your phone and computers to a server with a QR code, use the internet through it, and reach its databases without opening them to the internet. You choose for each device what it may use; everything else is refused. For admins. [How it works](https://hangar.borao.dev/docs/wireguard/)
- `./hangar vpn import` takes over a WireGuard you set up yourself (`wg-quick`): same keys, port and addresses, so the devices need no change.

## [0.8.6] - 2026-12-24

### Added

- **Failover tells you when it could not help**: if something has not been protected for ten minutes, you get a notification with the reason, and another one when all is well again. New reasons are shown too: the storage does not answer, the servers do not reach each other, the DNS records cannot be changed.
- **Failover tries its copies**: after each deploy and once a week, the other server starts each copy for a few seconds, closed off from network and data, to see whether it would run.

### Changed

- While Hangar is updated, two versions of the failover guard work together for some minutes. This is now tested, and an older one takes nothing over that needs a newer one.

### Security

- Failover with persistent folders: a program inside a protected app could make the failover guard write to files outside the app's folder. This matters if people you do not fully trust have apps on servers with failover. Nothing changes for installations without failover.
- Failover: such a program could also hold up the guard for all apps, with a pipe or a very large number of files in its folder, or fill the other server's disk with a file that only claims to be large. A folder is now copied up to 300,000 files, and only what fits on the disk.
- Failover: many connections to the port between the two servers that never say anything no longer keep the other server out.
- Failover: people who are not admins see only their own apps and services on the failover card, and no messages from the servers.

### Fixed

- Failover: when a lot was written at once over a slow line between the two servers, every other change in the database could wait for minutes. The database now goes on without the copy after about 10 seconds, as it does when the copy cannot be reached, and it catches up by itself.
- Failover: a planned switch is refused before anything is stopped if the other server is too far behind. Before, the app was down for up to a minute first.
- Failover: on a server whose disk was full, protected apps that ran well could be stopped.
- After an update with `./hangar update`, the panel could go on offering the version that was just installed, or an older one, until the next daily check. It now checks again right after an update.

## [0.8.5] - 2026-12-23

### Fixed

- Failover of a project with point-in-time recovery: if a switch cut off a full copy and the server was lost soon after, the next full copy came up to 30 minutes late. Until then no moment after the takeover could be restored. It is now made at once.

## [0.8.4] - 2026-12-23

### Added

- **Failover with a separate bucket**: if your backup bucket has a lock (recommended for backups on Cloudflare R2), choose another bucket for failover's records when you pair two servers. The lock on the backups stays. Its access keys can be renewed without turning failover off.

### Changed

- **Pair servers** says step by step what to do: which two servers, the firewall command for each, and what comes after. Addresses are found automatically; the rest is under Advanced.

### Fixed

- Pairing two servers with a locked backup bucket said that the storage "cannot refuse a second write". It now names the lock and what to do.

## [0.8.3] - 2026-12-23

### Fixed

- The **Stable releases** channel offered a new version as soon as its tag existed, before its tests had passed. It now waits for the published release.
- Overview: in windows about 1024 pixels wide the map was partly covered by the panels beside it.

## [0.8.2] - 2026-12-23

### Added

- **Failover for the panel itself** (beta): if the main server is lost, the panel starts on the other one by itself, at the same address and with the same accounts, and goes on managing everything. Turn it on in Settings → Servers.
- **Failover for WordPress, MariaDB, Redis, Umami and Uptime Kuma**, and for apps with persistent folders (beta). MariaDB loses no confirmed change; Redis and files can lack the last seconds after a crash. When a lost server returns, what only it had is kept, not overwritten.
- **Failover for Supabase projects with point-in-time recovery**: it goes on, on whichever server the project runs.
- `service_failover` and `hangar_failover` for AI clients.

### Fixed

- An upload that could not be saved (a full disk, for example) ended the panel's server; now only that upload fails.
- A project with failover could not be restored as a new one from its backup with its keys kept, or from point-in-time recovery.
- If the main server was lost within seconds after a planned switch back to it, an app with files on the disk was not started on the other server.

## [0.8.1] - 2026-12-22

### Fixed

- PHP apps could fail to build with `Cannot find php_phpser_api.h` since the Redis extension 6.4.0 came out: Hangar now installs a fixed version of it.
- Apps that need PHP 8.6 never built: its image has no PECL, so the Redis extension is only added there if the app asks for it.

## [0.8.0] - 2026-12-22

### Added

- **Failover for Supabase projects** (beta): the database, sign-in, Data API, Realtime, functions and Vault move to the other server together, with the apps that use them, and no confirmed write to the database is lost. Storage files can be in a bucket, which both servers use, or stay on the server's disk: they are copied every 15 seconds then, so the newest ones can be missing after a crash until the lost server is back.
- **Supabase Storage in a bucket:** a project can keep its files on Cloudflare R2, AWS S3 or a compatible service instead of the server's disk, and move them back. Backups and copies include them either way.
- `supabase_failover` for AI clients: the state of a project's failover, turning it on or off, switching.

### Fixed

- The `app_failover` tool for AI clients asked for `slug` but only worked with `app`.

## [0.7.0] - 2026-12-22

### Added

- **Failover** (optional, beta): pair two servers, and each keeps ready copies of the other's protected apps. If one is lost, the other starts them by itself within about two and a half minutes and moves their addresses; an app never runs on both. Going back is one button, or happens at night. PostgreSQL services move along with the apps that use them: their copy is live, and a takeover loses nothing that was saved. Other services, persistent folders and Supabase projects follow. Needs Cloudflare R2 or AWS S3 as backup storage and one open port between the two servers. See [Failover](https://hangar.borao.dev/docs/failover/).

### Fixed

- **Supabase Storage files keep their type** in backups, copies, moves and restores. They came back as `application/octet-stream`, so a browser saved an image instead of showing it. Files that lost their type this way get it back by themselves after the update; older backups are put right when they are restored.

## [0.6.1] - 2026-12-22

### Fixed

- A **wrong backup key is an error at once**. With a backup larger than about 100 KB, a restore, a move or a verification with the wrong key waited for hours instead, and an app or service being moved stayed stopped meanwhile. Uploads that fail no longer leave `pg_dump` waiting either.

## [0.6.0] - 2026-12-22

### Added

- Apps with **persistent folders can move to another server**. The app stops, a fresh backup of its folders is restored on the new server, and it starts there; if anything fails, it starts again where it was. The move needs the backup key. A service such an app uses can move too.
- **Backup verification and the restore drill open the backups of persistent folders**: verification checks that every archive opens, the drill unpacks them and counts the files.

### Fixed

- Backup verification no longer reports good Redis and MongoDB backups as damaged.

## [0.5.0] - 2026-12-22

### Added

- **Laravel, Symfony and plain PHP** apps, from Git or uploaded files, without a Dockerfile. For Laravel, Hangar makes the app key, connects a linked database, runs migrations before a new version goes live, and offers the queue worker and the scheduler on the Jobs tab.
- **Command before going live** (app settings → Advanced): runs once from the new version before it starts, for example database migrations. If it fails, the old version keeps running.
- **Persistent folders** for apps (the app's Folders page): uploads, a SQLite file and other files an app writes are kept by every deploy, backed up every night and restored from the panel. Disaster recovery brings them back before the app starts. An app that has them cannot be moved to another server yet.

## [0.4.0] - 2026-12-22

### Added

- **WordPress**, as a ready-made app with its own database (New app → Ready-made app). Hangar installs it and gives you the admin password; backups include the database and all files, without stopping the site.
- **MariaDB** (MySQL-compatible) as a service your apps can link to, with sizes, backups and restore.

### Changed

- Deleting a service also removes its Docker image when nothing else uses it.
- The last backup before a service is deleted stops its app first, so nothing the app accepts meanwhile is lost.

### Fixed

- Restoring a ready-made app works when the app itself no longer starts: its database is loaded first, and the app starts on the restored data.
- Restoring Redis works when its append-only file is damaged and Redis no longer starts.
- Backing up a stopped service (Uptime Kuma) no longer starts it.

## [0.3.2] - 2026-12-22

### Changed

- The installer says which program uses port 80 or 443 when it cannot start its own proxy.

### Security

- The panel's web server (`@hono/node-server` 2.1.13) refuses requests whose Host header does not match its own name, or whose path hides `..` in an encoded form, and one bad response header can no longer stop it.

## [0.3.1] - 2026-12-16

### Security

- A new Supabase project with the name of a deleted one is no longer linked to apps of other members that used the old one: their next deploy got the new project's keys. Links that came about this way before this version stay; check the apps linked to a project if several people use your Hangar.

## [0.3.0] - 2026-12-16

### Added

- **MCP tokens for exactly what you choose:** any mix of Supabase projects, apps and services, a whole group, or a whole server (Settings → AI). Before, a token reached everything or one Supabase project. What a token reaches can be changed later without a new token.

### Changed

- `hangar_status` shows a limited token only its own things and the servers they are on, without the quota.

### Fixed

- Changing how long logs are kept while a clean-up was running did nothing until the next night. The clean-up runs once more now, with the new number.

### Security

- Turning on "pass the secret key" for an app now needs access to the linked Supabase project.
- Logs of a background worker are read only from the app's own worker; an app could read one of another app whose names ran together the same way (`a` + `b-c`, `a-b` + `c`).

## [0.2.1] - 2026-12-16

### Fixed

- Moving from supabase.com: Edge Functions uploaded with the Supabase CLI were refused ("invalid file name: /tmp/user_fn_…"). They are taken over with their shared files now, and one that still cannot be is in the to-do list.
- Edge Functions with a `deno.json` beside a nested entry point, or an `import_map.json`, were deployed but did not start. Deploy such a function again to fix it.
- Moving from supabase.com no longer reports an error for every column (`unrecognized parameter "pg_attver"`), which hid real ones.

## [0.2.0] - 2026-12-16

### Added

- **Account linking** for Supabase projects (Auth settings): signed-in users, anonymous guests included, can link Google, Apple and other sign-in methods to their account with `linkIdentity()` and keep their data.
- **Auth e-mail templates:** change the subject and HTML of every e-mail a project's Auth sends, with a preview, and turn on security notices (password changed, sign-in method linked…). A template with a mistake is refused when you save it. They are part of backups, copies and moves.
- More Auth settings: how long e-mail links and codes work, how many digits a code has, and whether Auth keeps its event log in the database.
- **Rate limits** in Auth settings (and over MCP): e-mails per hour for the project, and sign-ups, codes tried, sign-ins and anonymous sign-ins per visitor.
- **Keeping logs** (Settings → System): delete container log lines older than a number of days, every night on every server, without restarting anything. Off by default. Auth's event log has its own limit in each project's Auth settings.
- MCP: `supabase_get_email_templates` and `supabase_update_email_templates`; `supabase_update_auth_config` also takes the settings above.
- Moving a project from or to supabase.com also moves these settings, the e-mail templates and the extra Google and Apple client IDs.

### Changed

- A project shows **Update available** also when only Hangar's own settings for it are newer (after a Hangar update), so new protections reach existing projects.
- Google and Apple take several client IDs separated by commas (web, iOS, Android), and Apple works without a secret when you only use native sign-in.
- "Skip the nonce check" is now for Google ID tokens only.

### Security

- **Moving from supabase.com could give more permissions than the source had:** tables and functions got Hangar's default grants on top, so `anon` could read columns or call functions it could not before (row level security stayed on). The move keeps the source's permissions now and compares them at the end. If you moved a project with 0.1.0, check its grants or move it again.
- **Auth had no limit per visitor:** passwords and 6-digit e-mail codes could be tried without end. The limits of supabase.com are on now. Existing projects get them with **Update** on their page, or the next time their Auth settings are saved. Behind Cloudflare or another CDN, the server must know the visitors' real addresses (see the installation guide), or they share one limit.

### Fixed

- **Social sign-in (Google, Apple, GitHub, Microsoft, Discord, GitLab) had no effect:** the settings were saved but never reached Auth. An existing project takes them over with **Update** on its page or the next time you save its Auth settings, so check that only the providers you want are on.
- Caddy mode: projects and apps always get the visitor's real address in `X-Real-IP`; a visitor could send a made-up one before.
- Moving from or to supabase.com left out, without saying so, access rules on Storage and Realtime, triggers on `auth.users`, event triggers, scheduled jobs, Vault secrets and the applied migrations. They are moved now (scheduled jobs switched off), and anything that could not be is in the to-do list, together with functions and jobs that still use the old address.
- The name fields of new projects, apps and restores check the format again.

## [0.1.0] - 2026-12-12

First public release.

### Added

- **Supabase projects** on your own server: each project is an isolated stack built from Supabase's official images, with its own address and Studio behind the panel's login. Per-project components (Auth, Data API, Storage, imgproxy, Realtime, Edge Functions) with presets, Supabase version upgrades per project, Edge Functions deployed from the panel, schema diff, resource limits and stats, and moving projects from supabase.com.
- **Backups:** scheduled, encrypted (age) backups to any S3-compatible storage, restore into a new project (Vault's secrets included: backups and point-in-time base backups carry Vault's key, and a project copy gets the source's; a backup whose key file is missing or cannot be read while Vault holds secrets fails, the manifest says whether the key is in it and a restore or verification holds it to that; a restore that leaves them unreadable says so), point-in-time recovery (an archive period per database, base backups that count only once their WAL is in storage, a moment the archive cannot reach is refused, never an earlier period's newest state or an old-format archive without choosing it, to the millisecond), backup verification, a restore drill that opens every backup without touching live data, and `./hangar restore-all` to bring a whole server back after a disaster (`--at` for one point in time, `--rehearsal` to practise without touching notifications, backups or DNS and without starting apps, `--resume` / `--rollback` for one cut off while installing or rolling back; what it does not bring back is held from the proxy, the internet and apps until you restore or start it; a lost joined server is rebuilt from the backups the same way, its resources held and off its proxy until each is back, and nothing restored there before its proxy confirms their addresses are gone, for nginx once the running nginx answers with the configuration generation written before its reload). Admins can restore projects whose backups are only in the bucket.
- **Apps:** build from a Git repo (static sites, Next.js, Node, Dockerfile) or from uploaded source; zero-downtime deploys, rollback, environment variables, secret files, workers and cron jobs, watch paths, deploy after GitHub checks pass, and a GitHub App for private repos and deploy on push. Static sites are served by the proxy without a container, with `_redirects` / `_headers`, clean URLs and SPA mode.
- **One-click services and ready-made apps:** Postgres, MongoDB and Redis, plus Umami, Plausible and Uptime Kuma, with size presets.
- **Domains:** every address in one list, path routes between apps, redirects to any URL, automatic Cloudflare DNS records, and certificates through Hangar's own Caddy or the server's existing nginx.
- **Several servers:** join a server with one command (its agent dials out to the panel, no open ports needed), run projects, apps and services on any server and move them between servers (writes fenced for the whole move, backups included, a project's restore accepted only when its row counts match exactly, and the original kept on the old server, stopped, until you remove it or start it again; starting it again checks it is the very copy the move kept, the copy in use is never removed, and a removal only takes the copy it was confirmed for). Servers watch each other.
- **Panel** for several users with two-step login (passkeys, TOTP, recovery codes, trusted networks), login alerts, an audit log, per-member quotas and CPU limits for sharing a server, groups with an architecture view, and a light and a dark theme.
- **Monitoring and notifications:** Telegram, e-mail, Discord, Slack, ntfy and webhooks, each with its own events; alerts for 5xx responses and error logs, uptime checks from every server, a public status page and a weekly health report.
- **One MCP server** for AI agents with `supabase_*`, `app_*`, `service_*` and `hangar_*` tools.
- **Updates:** Hangar updates itself from its Git repository (latest `main` or stable release tags), shows what an update brings, and cleans up disk space every week.
- **Install with AI:** a guide in the docs that an AI agent follows to install Hangar over SSH, asking you before each decision; the installer's last line sums up the result for scripts and agents (`hangar-install: done …`). The docs are also available as Markdown (`/docs/<page>.md`, `llms.txt`), and static sites serve `.md` files as Markdown and `.txt` files as UTF-8 text.
- **Host setup:** `./hangar up` and `./hangar update` reserve Hangar's localhost ports (`net.ipv4.ip_local_reserved_ports`), so the kernel never hands them out as source ports and a project or service does not fail to start with "address already in use".
