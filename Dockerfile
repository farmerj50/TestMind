# -------------------------
# deps: install workspace deps (dev deps included for build)
# -------------------------
FROM node:20-bullseye-slim AS deps
WORKDIR /workspace

RUN corepack enable && corepack prepare pnpm@9 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY packages/runner/package.json ./packages/runner/package.json
COPY packages/testmind-core/package.json ./packages/testmind-core/package.json

ENV NPM_CONFIG_PRODUCTION=false
RUN pnpm install --frozen-lockfile --prod=false


# -------------------------
# builder: copy sources + build
# -------------------------
FROM node:20-bullseye-slim AS builder
WORKDIR /workspace

RUN corepack enable && corepack prepare pnpm@9 --activate

COPY --from=deps /workspace/node_modules ./node_modules
COPY --from=deps /workspace/pnpm-lock.yaml ./pnpm-lock.yaml
COPY --from=deps /workspace/pnpm-workspace.yaml ./pnpm-workspace.yaml
COPY --from=deps /workspace/package.json ./package.json

ARG CACHEBUST=174
RUN echo "cachebust=$CACHEBUST"

COPY apps/api ./apps/api
COPY packages/runner ./packages/runner
COPY packages/testmind-core ./packages/testmind-core

ENV NPM_CONFIG_PRODUCTION=false
RUN pnpm install --frozen-lockfile --prod=false

# Generate Prisma client in builder (keeps build consistent)
RUN pnpm --filter api exec prisma generate

# Build API
RUN pnpm --filter api build

# Install Playwright browsers only (no OS deps here)
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright


# -------------------------
# runner: prod deps + runtime only
# -------------------------
FROM mcr.microsoft.com/playwright:v1.58.2-jammy AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

# Install runtime OS deps (including Playwright/Chromium deps) with retries
RUN set -eux; \
  for i in 1 2 3; do \
    apt-get update && break || sleep 5; \
  done; \
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    git \
    openjdk-17-jre-headless \
    xvfb \
  && rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare pnpm@9 --activate

# Copy manifests
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY packages/runner/package.json ./packages/runner/package.json
COPY packages/testmind-core/package.json ./packages/testmind-core/package.json

# Install prod deps for the api workspace
RUN pnpm --filter api... install --frozen-lockfile --prod

# The base image ships revision 1208 for vanilla Playwright 1.58.2. Patchright 1.62.2 needs
# revision 1234, but its installer garbage-collects "unused" browsers from its target directory.
# Install into an isolated temporary directory, then copy only Patchright's Chromium payloads
# alongside the base image browsers so neither runtime can remove the other's pinned revision.
RUN set -eux; \
  patchright_browsers=/tmp/ms-patchright; \
  installed=0; \
  for i in 1 2 3; do \
    if PLAYWRIGHT_BROWSERS_PATH="$patchright_browsers" pnpm --filter api exec patchright install chromium; then \
      installed=1; \
      break; \
    fi; \
    sleep 5; \
  done; \
  test "$installed" = 1; \
  cp -a "$patchright_browsers"/chromium-* /ms-playwright/; \
  cp -a "$patchright_browsers"/chromium_headless_shell-* /ms-playwright/; \
  rm -rf "$patchright_browsers"

# Prisma schema needed for generate
COPY --from=builder /workspace/apps/api/prisma /app/apps/api/prisma

# Generate Prisma client in runtime (matches runtime pnpm layout)
RUN pnpm --filter api exec prisma generate

# Copy Playwright browsers from builder
ARG CACHEBUST=174
RUN echo "runner-cachebust=$CACHEBUST"

# Copy built output only
COPY --from=builder /workspace/apps/api/dist ./apps/api/dist
COPY --from=builder /workspace/packages/testmind-core ./packages/testmind-core
COPY tm-ai.playwright.config.mjs ./tm-ai.playwright.config.mjs

# Live Security Testing's "Headed manual browser" capture mode (runner/auth-session-stream.ts,
# runner/live-security-session.ts) launches Chromium/patchright with headless: false — a real
# (non-headless) browser process is used specifically to avoid the headless-detection signals
# some login/MFA/bot-management pages key on. That still needs an X server to launch against,
# which a production container has none of by default ("Missing X server or $DISPLAY"). The user
# never sees this display directly either way - both headed and headless modes stream frames to
# the browser via CDP screencast - so xvfb-run wraps the whole process in a virtual framebuffer
# instead of a real display, satisfying the launch requirement without changing any UX.
#
# Deployment-safety fix: this previously ran `prisma db push --accept-data-loss`, which
# bypasses migration history and can silently drop/alter columns on every single boot.
# `migrate deploy` only applies pending, already-reviewed migrations and no-ops when none
# are pending, making it safe to run on every container start. REQUIRES the production
# database to already have a populated `_prisma_migrations` table matching its real current
# schema before this image is deployed - a database that has only ever been synced via
# `db push` has no such table, and `migrate deploy` will fail (or attempt to recreate
# already-existing objects) until it is baselined with `prisma migrate resolve --applied
# <migration>` for every migration already reflected in the live schema. Do not deploy this
# image until that baseline has been confirmed against the real production database.
CMD ["sh", "-c", "pnpm --filter api exec prisma migrate deploy && xvfb-run -a --server-args='-screen 0 1280x800x24' node apps/api/dist/index.js"]
