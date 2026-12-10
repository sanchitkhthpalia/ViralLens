# Build context is the repo root: docker build -f apps/api/Dockerfile .
# Phase 13 hardens this for production; Phase 5 adds the model-weight layer.

FROM node:22-bookworm-slim AS base
WORKDIR /app
# Workspace manifests first, so dependency layers stay cached when code changes.
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
COPY packages/db/package.json packages/db/
COPY packages/shared/package.json packages/shared/
COPY eval/package.json eval/

FROM base AS build
RUN npm ci --workspace @docchat/api --include-workspace-root
COPY tsconfig.base.json ./
COPY scripts scripts
COPY packages packages
COPY apps/worker apps/worker
COPY apps/api apps/api
RUN npm run build --workspace @docchat/api

FROM base AS runtime
ENV NODE_ENV=production
RUN npm ci --omit=dev --workspace @docchat/api && npm cache clean --force
COPY --from=build /app/apps/api/dist apps/api/dist
# SQL migrations for dist/migrate.js (the compose migrate service).
COPY packages/db/migrations packages/db/migrations
ENV MIGRATIONS_DIR=/app/packages/db/migrations
WORKDIR /app/apps/api
USER node
EXPOSE 4000
CMD ["node", "--enable-source-maps", "dist/index.js"]
