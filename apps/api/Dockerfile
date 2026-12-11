# Build context is the repo root: docker build -f apps/api/Dockerfile .
# Phase 13 hardens this for production.

FROM node:22-bookworm-slim AS base
WORKDIR /app
# jemalloc instead of glibc malloc: onnxruntime and tesseract allocate and
# free large buffers, and glibc keeps the freed memory, so the process grows
# toward the 512 MB limit. Measured after 20 embedding runs: 203 MB with
# jemalloc, 333 MB with glibc. The symlink gives one path on amd64 and arm64.
RUN apt-get update \
  && apt-get install -y --no-install-recommends libjemalloc2 \
  && rm -rf /var/lib/apt/lists/* \
  && ln -s "/usr/lib/$(uname -m)-linux-gnu/libjemalloc.so.2" /usr/local/lib/libjemalloc.so.2
ENV LD_PRELOAD=/usr/local/lib/libjemalloc.so.2
# Return freed pages to the OS after a second instead of keeping them.
ENV MALLOC_CONF=background_thread:true,dirty_decay_ms:1000,muzzy_decay_ms:0
# Workspace manifests first, so dependency layers stay cached when code changes.
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
COPY packages/db/package.json packages/db/
COPY packages/shared/package.json packages/shared/
COPY packages/models/package.json packages/models/
COPY eval/package.json eval/

FROM base AS models
# Model weights are downloaded here, at build time, and never at runtime.
# This stage depends only on the models package, so code changes don't
# trigger a new download.
RUN npm ci --workspace @docchat/models --include-workspace-root
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY packages/models packages/models
ARG EMBEDDING_MODEL=Xenova/bge-small-en-v1.5
ARG RERANKER_MODEL=Xenova/ms-marco-MiniLM-L-6-v2
ENV MODELS_DIR=/app/models
RUN EMBEDDING_MODEL=$EMBEDDING_MODEL RERANKER_MODEL=$RERANKER_MODEL npm run models:download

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
COPY --from=models /app/models /app/models
ENV MODELS_DIR=/app/models
COPY --from=build /app/apps/api/dist apps/api/dist
# SQL migrations for dist/migrate.js (the compose migrate service).
COPY packages/db/migrations packages/db/migrations
ENV MIGRATIONS_DIR=/app/packages/db/migrations
WORKDIR /app/apps/api
USER node
EXPOSE 4000
CMD ["node", "--enable-source-maps", "dist/index.js"]
