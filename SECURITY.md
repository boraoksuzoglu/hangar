# Security policy

Hangar is an infrastructure control plane: it creates and deletes containers, holds database credentials and runs builds on your servers. We take reports about it seriously.

## Supported versions

Hangar is in its 0.x series. Security fixes go to `main` and to the latest release; older releases do not get backports.

| Version                                                             | Supported |
| ------------------------------------------------------------------- | --------- |
| Latest `0.x` release (stable channel, the default for new installs) | Yes       |
| `main` (the main channel)                                           | Yes       |
| Older releases                                                      | No        |

Installations update themselves from the repository (Settings → System in the panel, or `git pull && sudo ./hangar update`), so staying on a supported version is one click.

## Reporting a vulnerability

**Please do not open a public issue for security problems.**

Report them privately through GitHub: **[Report a vulnerability](https://github.com/boraoksuzoglu/hangar/security/advisories/new)** (the repository's Security tab → "Report a vulnerability"). Include:

- what an attacker can do, and what access they need first (none, a member account, an MCP token, a joined server, write access to the backup bucket…);
- the steps or a proof of concept, and the Hangar version or commit;
- the proxy mode (`caddy`, `nginx` or `none`) if it matters.

Never include real credentials, backups or data from a production system.

### What to expect

Hangar is maintained by a small team, so these are goals rather than guarantees:

- an acknowledgement within 7 days;
- an assessment (confirmed or not, and the severity we see) within 14 days;
- a fix or a mitigation as fast as the severity calls for, released on `main` and in a patch release, with a GitHub Security Advisory that credits you unless you ask us not to.

Please give us a reasonable time to ship a fix before you disclose the issue publicly. We will keep you informed and agree on a disclosure date with you.

## Threat model

Read this before you install Hangar or give someone access to it.

### Trust boundaries

- **The agent is root-equivalent.** The `agent` container holds `/var/run/docker.sock`, which is equivalent to root on the host. It exposes a fixed list of operations on a unix socket (mode 0660), authenticated with `HANGAR_AGENT_TOKEN`, and runs commands without a shell. The agent refuses to start without a token.
- **The failover guard** (optional, only on two servers that were paired) reaches Docker like the agent does. It listens on one TCP port for the other server: TLS 1.3 with a key made for this pair, a fixed list of requests, no commands. The key of the backup storage and the DNS token are then kept on both servers.
- **The core has no Docker access.** The `core` container (API, panel, MCP, Studio gate) runs as an unprivileged user and reaches Docker only through the agent. Still, whoever controls the core controls what the agent does.
- **Joined servers trust the panel completely.** A joined server's agent dials out to the panel and carries out what the panel asks. If the main server is compromised, every joined server is too. Joined servers also receive the backup bucket credentials (see below).
- **Admins are root-equivalent** on every server, through the panel and through unrestricted MCP tokens.
- **Members are isolated by Hangar's checks, not by the kernel.** A member sees and manages only their own projects, apps and services, within their quota. Inside a Supabase project they own, a member (or their Studio session) is a Postgres superuser of that database. From there, isolation between tenants rests on container hardening. Only give member accounts to people you would trust with a container on your server.
- **Apps run untrusted code.** App containers drop capabilities, set `no-new-privileges` and get memory and process limits. Builds run in a BuildKit builder and its cache is shared by all users. Hangar does not yet isolate builds per user.

### MCP and API tokens

- Tokens (`hgr_…`) act as the user who created them. They can be limited to chosen projects, apps, services, groups and servers, made read-only, or made "no destructive tools", and they can expire.
- **Read-only does not mean "limited data".** A read-only token gets only reading tools. Its SQL runs as one statement in a rolled-back read-only transaction, as Supabase's read-only database role, and that role can read every table, including `auth` tables. Row-level security does not narrow it. Treat a read-only token as read access to the whole database.
- **A limited token reaches only what it was given,** through the same access checks the panel makes. It sees the names of things directly linked to them. It can change the code of its apps, and that code can read the keys of what the app is linked to.
- "No destructive tools" hides the tools that delete things. SQL, migrations, file writes and environment changes stay available.

### Backups

- Backups are encrypted with [age](https://age-encryption.org/) to a public key on the server. The private key is not on the server unless you turn on weekly backup verification. In that case it is stored on the main server, encrypted with Hangar's data key, and handed to joined servers for restore drills. A compromise of the main server then exposes your past backups.
- **Backups are encrypted, not signed.** Anyone who can write to the bucket and knows the public key (it is not secret) can make a backup that decrypts and restores. Restore only backups you trust, and treat write access to the bucket as sensitive.
- **The same bucket credentials are given to every joined server.** A compromised joined server can delete or overwrite the backups of all servers. Turn on bucket lock (object lock) and versioning, and set a lifecycle rule for retention.

### Network exposure

- Projects, apps and services listen on `127.0.0.1`. Only the proxy (ports 80 and 443) faces the internet, and the core listens on `127.0.0.1` by default.
- **WireGuard** (optional, added by an admin) opens one UDP port to the internet, or two. It does not answer anyone whose key it does not know. It runs in a container with `NET_ADMIN` in a network of its own, without the Docker socket, and joins the networks of the databases that devices may reach. A device reaches only what an admin allowed for it; its private key is shown once and not stored. The server's own public address counts as internet: a device that may use the internet reaches it from inside your provider's firewall.
- **Making a service public bypasses your firewall.** Docker-published ports skip ufw and iptables rules on the host, and a public Postgres, MongoDB or Redis is protected by its password only, with no TLS. Prefer an SSH tunnel.
- The panel must use HTTPS. Plain HTTP is allowed only for `localhost`, `127.0.0.1` and `[::1]`, or with `HANGAR_ALLOW_INSECURE_PANEL=1`. On HTTP, logins, session cookies and the join command travel unencrypted.
- The client IP is used for trusted-network logins, rate limits and the audit log. It is taken from `X-Real-IP` / `X-Forwarded-For` only when the request comes from Hangar's own proxy or from an address listed in `HANGAR_TRUSTED_PROXIES`.

### Updates and supply chain

- **Self-update trusts this repository.** Updates fast-forward the checkout to `main` or to a release tag and rebuild, without verifying signatures. Joined servers download their code from the panel. Signed releases are on the [roadmap](README.md#roadmap).
- Supabase images and the ready-made apps (Umami, Plausible, Uptime Kuma) are pinned to exact versions. The database services follow a major-version tag (for example `postgres:17-alpine`, `redis:8-alpine`, `mongo:8.0`), so they get that line's minor and patch updates when the image is pulled again.

## Hardening recommendations

- Run Hangar on a server dedicated to it, and keep the host OS and Docker up to date.
- Keep the panel on HTTPS, keep two-step login required (the default for admins; consider "everyone"), and register a passkey.
- Give admin accounts only to people you would give root to. Prefer member accounts with quotas for everyone else.
- Create MCP tokens with the smallest scope that works (only the projects, apps and services it needs, read-only, no destructive tools, an expiry date). Revoke tokens you no longer use.
- Allow only ports 22, 80 and 443 in your firewall. Do not make databases public; if you have to, use a strong password and allow only known addresses at the provider's firewall (ufw does not apply to Docker ports).
- Behind a CDN or your own proxy, set the trusted proxy ranges (`HANGAR_CADDY_TRUSTED_PROXIES`, the nginx real-IP include, or `HANGAR_TRUSTED_PROXIES` in `none` mode) so client IPs are real.
- For backups:
  - keep the age private key offline, for example in a password manager;
  - use a bucket with object lock, versioning and a lifecycle rule;
  - give Hangar a key limited to that one bucket.
- Run the restore drill regularly, so you know your backups work before you need them.
- Keep `/opt/hangar` (or your `HANGAR_HOME`) readable by root only. `hangar.env`, `data/secret.key` and each project's `.env` hold secrets, and the installer creates them with mode 600.
- Watch the audit log and the login alerts.
