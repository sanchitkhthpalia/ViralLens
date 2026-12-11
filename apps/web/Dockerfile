# Build context is the repo root: docker build -f apps/web/Dockerfile .

FROM node:22-bookworm-slim AS base
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
COPY packages/db/package.json packages/db/
COPY packages/shared/package.json packages/shared/
COPY packages/models/package.json packages/models/
COPY eval/package.json eval/

FROM base AS build
RUN npm ci --workspace @docchat/web --include-workspace-root
# Next.js reads its rewrites at build time, so the api origin is a build arg.
ARG API_URL=http://api:4000
ENV API_URL=$API_URL
# Read by next.config at build time for the proxy body limit.
ARG MAX_FILE_SIZE_MB=10
ENV MAX_FILE_SIZE_MB=$MAX_FILE_SIZE_MB
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/web apps/web
RUN npm run build --workspace @docchat/web

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
COPY --from=build --chown=node:node /app/apps/web/.next/standalone ./
COPY --from=build --chown=node:node /app/apps/web/.next/static ./apps/web/.next/static
USER node
EXPOSE 3000
CMD ["node", "apps/web/server.js"]
