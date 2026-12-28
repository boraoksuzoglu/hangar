# Hangar image: core (panel + API + Studio gate) and agent (provisioner).
# The same image runs both; compose picks the command.

FROM node:24-alpine AS build
WORKDIR /src
RUN npm install -g pnpm@10.33.2 >/dev/null
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY apps/panel/package.json apps/panel/
COPY apps/server/package.json apps/server/
COPY apps/agent/package.json apps/agent/
RUN pnpm install --frozen-lockfile
COPY apps ./apps
RUN pnpm --filter panel build

FROM docker:29-cli AS dockercli

FROM node:24-alpine
LABEL org.opencontainers.image.title="Hangar" \
      org.opencontainers.image.source="https://github.com/boraoksuzoglu/hangar" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
COPY --from=dockercli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=dockercli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
COPY --from=dockercli /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx
# age (backup encryption), rclone (S3-compatible upload), git (app sources and
# Hangar's own updates), curl (./hangar waits for the core with it).
# attr: the types of Supabase Storage files are extended attributes.
# wireguard-tools-wg, nftables, iproute2-minimal: the VPN container (vpn-run.ts).
RUN apk add --no-cache age rclone tar attr git curl findutils unzip wireguard-tools-wg nftables iproute2-minimal
WORKDIR /app
RUN npm install -g pnpm@10.33.2 >/dev/null
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY apps/panel/package.json apps/panel/
COPY apps/server/package.json apps/server/
COPY apps/agent/package.json apps/agent/
RUN pnpm install --prod --frozen-lockfile --filter server --filter agent && npm uninstall -g pnpm >/dev/null
COPY apps/server/src apps/server/src
COPY apps/agent/src apps/agent/src
COPY --from=build /src/apps/panel/dist apps/panel/dist
COPY templates templates
COPY supabase-versions.yaml VERSION CHANGELOG.md LICENSE NOTICE ./
ENV NODE_ENV=production \
    HANGAR_TEMPLATES=/app/templates \
    HANGAR_PANEL_DIST=/app/apps/panel/dist
# The commit and version this image was built from (./hangar passes them): a
# joined server reports them, so an update that stopped half-way is retried;
# the panel shows them (the VERSION file above is the fallback).
ARG HANGAR_COMMIT=
ARG HANGAR_VERSION=
ENV HANGAR_BUILD_COMMIT=$HANGAR_COMMIT \
    HANGAR_BUILD_VERSION=$HANGAR_VERSION
CMD ["node", "--disable-warning=ExperimentalWarning", "apps/server/src/main.ts"]
