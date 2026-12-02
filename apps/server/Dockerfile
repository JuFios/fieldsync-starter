# syntax=docker/dockerfile:1
# Server image; also runs the migrations (see the migrate service in docker-compose.yml).
# Node 24, the long-term support line, pinned to an exact release.
ARG NODE_IMAGE=node:24.23.0-alpine

# Workspace manifests only, so dependency layers are cached until a manifest or the lockfile changes.
FROM ${NODE_IMAGE} AS manifests
WORKDIR /app
COPY package.json package-lock.json .npmrc tsconfig.base.json ./
COPY packages/sync-core/package.json packages/sync-core/
COPY packages/test-kit/package.json packages/test-kit/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/

FROM manifests AS build
RUN npm ci --workspace @fieldsync/sync-core --workspace @fieldsync/server --include-workspace-root --ignore-scripts
COPY packages/sync-core packages/sync-core
COPY apps/server apps/server
RUN npm run build:core && npm run build -w @fieldsync/server

FROM manifests AS prod-deps
RUN npm ci --omit=dev --workspace @fieldsync/sync-core --workspace @fieldsync/server --include-workspace-root --ignore-scripts

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production PORT=3001
WORKDIR /app
COPY --from=prod-deps /app ./
COPY --from=build /app/packages/sync-core/dist packages/sync-core/dist
COPY --from=build /app/apps/server/dist apps/server/dist
USER node
# The API, and the Prometheus endpoint (METRICS_PORT; it listens on METRICS_HOST, loopback by default).
EXPOSE 3001 9464
# Healthy means ready (database, migrations, change listener; see README, Observability), so a service
# that waits for the server to be healthy waits until it can serve.
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/health/ready" || exit 1
CMD ["node", "apps/server/dist/main.js"]
