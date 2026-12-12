# Changelog

All notable changes to Hangar are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and Hangar uses
[semantic versions](https://semver.org/) (0.x while it is young: a minor
version can change things). The panel shows this file in its system
settings, so entries are short and written for the people who run Hangar.
How to cut a release: [Releasing](https://hangar.borao.dev/docs/contributing/releasing/).

## [Unreleased]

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
