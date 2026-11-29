# syntax=docker/dockerfile:1
# Web image: the files of the Next.js static export, served by nginx as an unprivileged user. No
# Next.js server runs: every page reads its data in the browser. Node 20 builds it; see "Limitations".
ARG NODE_IMAGE=node:20.19-alpine
ARG NGINX_IMAGE=nginxinc/nginx-unprivileged:1.28-alpine

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc tsconfig.base.json ./
COPY packages/sync-core/package.json packages/sync-core/
COPY packages/test-kit/package.json packages/test-kit/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci --workspace @fieldsync/sync-core --workspace @fieldsync/web --include-workspace-root --ignore-scripts
COPY packages/sync-core packages/sync-core
COPY apps/web apps/web
# NEXT_PUBLIC_* values are compiled into the client bundle, so the API URL is a build argument.
ARG NEXT_PUBLIC_API_URL=http://localhost:3001
ENV NEXT_PUBLIC_API_URL=${NEXT_PUBLIC_API_URL} NEXT_TELEMETRY_DISABLED=1
RUN npm run build:core && npm run build -w @fieldsync/web

FROM ${NGINX_IMAGE} AS runtime
# The Content-Security-Policy lets the pages call the API the bundle was built for, and nothing else.
ARG NEXT_PUBLIC_API_URL=http://localhost:3001
ENV API_ORIGIN=${NEXT_PUBLIC_API_URL}
COPY --from=build /app/apps/web/out /usr/share/nginx/html
COPY --from=build /app/apps/web/build/csp-script-hashes.conf /etc/nginx/fieldsync/csp-script-hashes.conf
COPY apps/web/nginx/templates /etc/nginx/templates
# The base image runs nginx as the unprivileged `nginx` user (uid 101) on port 8080.
USER 101
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/ || exit 1
