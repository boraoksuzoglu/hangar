# One-click services

Each folder is one template: `compose.yml` (Docker Compose, values from the
service's `.env`) and `service.json` (what Hangar needs to know).

`category` in `service.json` decides where the panel shows it:

- `"app"`: a ready-made web app (WordPress, Umami, Plausible, Uptime Kuma). Listed under
  Apps next to the user's own apps, created from "New app" → Ready-made app,
  page `/apps/ready/<slug>`.
- anything else (`"database"` today; a queue, cache or storage template would
  use its own word): a service, infrastructure the apps use behind the
  scenes. Listed under Services; with a `connection` it can be linked to
  apps.

`description` and `firstRun` are English. The panel shows them translated by
template id from `apps/server/src/locales/<lng>/templates.json` (add the
English text there too when you add a template), falling back to these.

Both are the same thing inside Hangar (`/api/services`, MCP `service_*`).

Every service gets, from Hangar, in its `.env` (600):

- `HANGAR_SLUG` – the service's short name. Compose project `hangar_svc_<slug>`,
  network `hangar-svc-<slug>` (apps linked to the service join it), main
  container `hangar-svc-<slug>` (the host name apps use).
- `HANGAR_BIND` – `127.0.0.1` (default) or `0.0.0.0` when the database is
  opened to the internet from the panel.
- `HANGAR_PORT` – the host port (database port, or the web port the proxy uses).
- `HANGAR_MEM` – memory limit of the main container.
- `HANGAR_SIZE` – the size preset (small, medium, large) and the values it
  sets: the other containers' limits (`HANGAR_MEM_DB`, `HANGAR_MEM_CH`) and
  the settings inside them (`PG_*`, `MARIADB_*`, `APACHE_WORKERS`, `MONGO_*`, `REDIS_*`, `NODE_HEAP_MB`;
  ClickHouse gets `clickhouse/hangar-size*.xml`). They are defined in
  `apps/agent/src/services/sizes.ts`; a size change rewrites them and refreshes
  the compose files from the template. Services made before sizes have no
  `HANGAR_SIZE` and keep their files until a size is picked.
- `HANGAR_CPUS` – optional CPU limit in cores for each container (`cpus:`;
  empty or absent = `0`, no limit). Set at creation or with a size change.
- `HANGAR_URL` – the public address (web services only).
- the `secrets` of `service.json`, generated on this server.

All containers carry the label `hangar.service=<slug>`. Data lives in named
volumes (`hangar_svc_<slug>_<name>`), backed up by the steps in `backup`.

A `volume` step stops the services in `stop` while it copies. With `live` the
files are read through the running service instead: only for files that may
change one by one (a website's uploads), never for a database.
