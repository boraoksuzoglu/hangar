# Hangar

Self-hosted control panel for Supabase projects, apps and databases on your own Linux servers.

Hangar runs several isolated Supabase projects on one server, much like supabase.com does, and deploys the apps and services that use them. You get one web panel, an address and TLS certificate for every project, encrypted off-site backups, and one MCP endpoint that lets AI agents manage all of it.

- Supabase projects run from Supabase's official Docker images. The upstream compose files are vendored unmodified; Hangar's changes live in one override file.
- Every project is its own stack, with its own Postgres and services.
- The panel, the provisioner and the MCP server are in this repository.

### Why Hangar

Tools like Coolify and Dokploy make it easy to deploy a self-hosted Supabase. Running many of them is the hard part: every project is its own stack with its own Studio, and secrets, domains, backups and upgrades are up to you. Hangar gives self-hosted Supabase the supabase.com experience:

- every Supabase project, on every server, in one panel;
- one MCP connection that lets AI agents manage all of them;
- backups, point-in-time recovery and upgrades handled for you;
- your hardware and your data, with no subscription and no per-project fee.

It also runs what sits next to your projects (apps, Postgres, Redis, MongoDB), so it is not only for Supabase.

> **Status:** Hangar is young (0.x). It runs real workloads, but expect rough edges, and read [Security considerations](#security-considerations) before you install it.

## Key features

- **Supabase projects.** Each project has its own address, and Studio sits behind the panel login. You choose which components each project runs (Auth, Data API, Storage, imgproxy, Realtime, Edge Functions). From the panel you can upgrade a project's Supabase version, deploy Edge Functions, set resource limits and see usage stats. Projects can move from supabase.com to Hangar and back. Schema diff between projects is experimental.
- **Apps.** Deploy static sites, Next.js, Node, Laravel and other PHP, or any Dockerfile, either from a Git repository or from uploaded source. Deploys switch over without downtime, and you can roll back. Apps have environment variables, secret files, persistent folders, workers and cron jobs. A GitHub App handles private repositories and deploy-on-push, with an option to wait for GitHub checks to pass. The proxy serves static sites directly, with no container, and honours `_redirects` and `_headers`.
- **One-click services.** Postgres, MariaDB, MongoDB and Redis, plus ready-made apps (WordPress, Umami, Plausible, Uptime Kuma), with size presets.
- **WireGuard.** Connect your phone and computers with a QR code, use the internet through your server and reach its databases without opening them. You choose what each device may use.
- **Domains.** Every address is in one list. You can route a path to another app and redirect to any URL. Hangar can create DNS records in Cloudflare. Certificates come from Hangar's own Caddy or from the nginx already running on the server.
- **Backups.** Scheduled backups are encrypted with [age](https://age-encryption.org/) and stored in any S3-compatible bucket. Restore into a new project or recover to a point in time. Weekly verification and a restore drill open backups without touching live data. `./hangar restore-all` rebuilds a whole server after a disaster.
- **Several servers.** Join another server with one command. Its agent dials out to the panel, so it needs no open port. Projects, apps and services can run on any server and move between servers.
- **Multi-user panel.** Two-step login (passkeys, TOTP, recovery codes, trusted networks), login alerts, an audit log, per-member quotas, groups, and light and dark themes.
- **Monitoring and notifications.** Telegram, email, Discord, Slack, ntfy and webhooks. Alerts for 5xx spikes and error logs, uptime checks, a public status page and a weekly health report.
- **MCP for AI agents.** One endpoint (`/mcp`) with `supabase_*`, `app_*`, `service_*` and `hangar_*` tools. Tokens can be limited to one project, made read-only, or barred from destructive tools.
- **Updates.** Hangar updates itself from its Git repository, either from the latest `main` or from stable releases.

## Architecture

```mermaid
flowchart LR
  browser["Browser / MCP client"] -->|HTTPS| proxy["Proxy<br/>Caddy (bundled) or host nginx"]
  proxy --> core["core<br/>API, panel, MCP, Studio gate<br/>no Docker access"]
  proxy --> workloads
  core -->|"unix socket + token"| agent["agent<br/>only process with docker.sock"]
  agent --> workloads["Supabase projects, apps, services<br/>(Docker, bound to 127.0.0.1)"]
  agent -->|"age-encrypted backups"| bucket[("S3-compatible bucket")]
  node["Joined server<br/>agent only"] -->|"WebSocket, dials out"| core
  node --> bucket
```

- **core** (`apps/server`) is a Node.js service. It serves the REST API, the React panel (`apps/panel`), the MCP endpoint and the gate that protects Studio. It runs as an unprivileged user and has no Docker access.
- **agent** (`apps/agent`) is the only process that can reach the Docker socket. It exposes a fixed set of operations on a unix socket, authenticated with a token, and runs commands without a shell.
- **Joined servers** run only the agent. It connects out to the panel over a WebSocket and takes the same requests as the local agent.
- Hangar keeps its own state in SQLite. Project secrets stay in each project's `.env` file (mode 600) on the server that runs it.

## Quick start

On a fresh Linux server, with a DNS record for the panel's domain pointing at it:

```bash
sudo git clone https://github.com/boraoksuzoglu/hangar.git /opt/hangar/src
cd /opt/hangar/src && sudo ./install.sh
```

The installer:

1. checks Docker and Compose;
2. asks for the panel address (`https://…`) and the proxy mode:
   - `caddy` (Hangar's own Caddy on ports 80 and 443) for a clean server;
   - `nginx` to reuse the nginx and certbot already on the server;
   - `none` to put your own proxy in front;
3. writes `/opt/hangar/hangar.env` with freshly generated secrets;
4. builds and starts Hangar;
5. prints a one-time setup link where you create the first admin account.

The checkout in `/opt/hangar/src` is the Hangar folder: run `./hangar` there, and updates from the panel pull into it. You can clone somewhere else; updates then pull into that folder, so keep it.

To see the setup link again, run `sudo ./hangar setup-link`.

For a non-interactive install, pass the answers as environment variables:

```bash
sudo HANGAR_PANEL_URL=https://hangar.example.com HANGAR_PROXY_MODE=caddy HANGAR_YES=1 ./install.sh
```

Day-to-day commands: `sudo ./hangar status`, `sudo ./hangar logs core` (or `agent`) and `sudo git pull && sudo ./hangar update`. You can also update from the panel. Run `./hangar` with no arguments to list every command.

## System requirements

- **OS:** Linux on amd64 or arm64. The Hangar image is built on the server, and every image it pulls is published for both architectures.
- **Docker:** Docker Engine with the Compose plugin, version 2.24 or later.
- **Tools:** `git`, `openssl` and `curl`; the installer must run as root.
- **Proxy mode:**
  - `caddy` mode needs ports 80 and 443 free;
  - `nginx` mode needs nginx, certbot and systemd on the host.
- **Domain:** a domain for the panel, with its DNS record pointing at the server.
- **Memory:** Hangar's own containers are capped at 512 MB (core) and 256 MB (agent), plus 256 MB for Caddy in `caddy` mode. An idle Supabase project uses about 0.7 GB of RAM. Studio, Edge Functions and load add to that.
- **Disk:** the Supabase images take about 6 GB, pulled once.

## Screenshots

From a demo install (example data). The images follow your GitHub theme; every screen exists in light and dark.

**Overview:** the server, what runs on it, and the last backup.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="apps/website/public/screenshots/overview-light.png">
  <img src="apps/website/public/screenshots/overview.png" alt="Hangar overview: server CPU, memory and disk, and the resources running on it" width="100%">
</picture>

**A Supabase project:** its address, Studio and connection details.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="apps/website/public/screenshots/project-light.png">
  <img src="apps/website/public/screenshots/project.png" alt="A Supabase project page in Hangar" width="100%">
</picture>

**A group:** an app with the Supabase project and the services it uses.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="apps/website/public/screenshots/groups-light.png">
  <img src="apps/website/public/screenshots/groups.png" alt="A group canvas linking an app to a Supabase project, Redis and Postgres" width="100%">
</picture>

More screens (deploys, domains, backups) are in [apps/website/public/screenshots](apps/website/public/screenshots).

## Configuration

`install.sh` writes all settings to `$HANGAR_HOME/hangar.env`, which defaults to `/opt/hangar/hangar.env` with mode 600. It holds the panel URL, the proxy mode, the port ranges, the agent token and the proxy options. Most other settings (backups, SMTP, notifications, DNS automation, users) are made in the panel.

After editing `hangar.env`, run `sudo ./hangar up` so the containers pick up the change.

[`hangar.env.example`](hangar.env.example) lists every variable with its default and a short description; the [configuration reference](https://hangar.borao.dev/docs/configuration/) explains them.

## Documentation

Full documentation is at **[hangar.borao.dev](https://hangar.borao.dev/docs/)**. It covers installation, proxy modes and Cloudflare, apps, domains, backups and disaster recovery, multiple servers, MCP setup, upgrades and how Hangar differs from Supabase Cloud.

In this repository:

- [CHANGELOG.md](CHANGELOG.md): release notes
- [CONTRIBUTING.md](CONTRIBUTING.md): development setup, tests and translations
- [DESIGN.md](DESIGN.md): the panel's design system
- [AGENTS.md](AGENTS.md): rules for AI coding agents
- [SECURITY.md](SECURITY.md): threat model and how to report a vulnerability

## Security considerations

Hangar is an infrastructure control plane. Treat it like root access to your servers.

- **The agent has root-equivalent access.** It holds the Docker socket on every server, so anyone who controls the panel controls every joined server too. Joined servers trust the panel completely.
- **Protect the panel.** It must use HTTPS. Plain HTTP is accepted only for localhost unless you opt in explicitly. Two-step login is required for admins by default.
- **Opening a service bypasses ufw.** Docker-published ports skip ufw. Hangar binds project, app and service ports to `127.0.0.1` unless you make a service public.
- **Backups are encrypted, not signed.** Lock the bucket against deletion, and keep the age private key off the server.
- **Self-update trusts this repository.** Updates are pulled from Git without signature verification.

Read [SECURITY.md](SECURITY.md) for the full threat model, hardening advice and how to report a vulnerability privately.

## Roadmap

These are plans, not promises; none has a date. Each comes from known limitations in the current code.

- Signed releases, with signature checks before self-update and before a joined server downloads code
- Authenticated (signed) backups, and an allowlist for the settings a restore may bring back
- Per-server backup credentials limited to that server's prefix, instead of one shared key
- Stronger build isolation between users: separate build cache per user, and stricter handling of symlinks in sources
- API and MCP tool references generated from the code
- DNS automation for providers other than Cloudflare
- More panel languages from community translations; English and Turkish ship first

Ideas and bug reports are welcome in [GitHub issues](https://github.com/boraoksuzoglu/hangar/issues).

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) for the development setup, the checks to run and the pull request rules. If you change the panel, follow [DESIGN.md](DESIGN.md). Everyone taking part is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

Hangar is licensed under the [GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`). Third-party files under `templates/` keep their own licenses: the Supabase Docker setup, Supabase CLI scripts, splinter and Plausible CE. See [NOTICE](NOTICE) for details.

Hangar is not affiliated with or endorsed by Supabase, Inc.
