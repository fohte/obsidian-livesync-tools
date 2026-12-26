# syntax=docker/dockerfile:1.24

FROM node:26.15.1-alpine AS builder
WORKDIR /build

# Node.js images do not bundle corepack, so install it explicitly.
RUN npm install -g corepack@latest && corepack enable

# Install dependencies first for better layer caching
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY backup/package.json ./backup/package.json
COPY livesync/package.json ./livesync/package.json
# A frozen install needs every workspace manifest, even for excluded packages.
COPY mcp/package.json ./mcp/package.json
RUN pnpm install --frozen-lockfile --filter '!mcp'

# Bring in the rest of the sources (incl. vendor/livesync-bridge submodule contents)
COPY tsconfig.json ./
COPY scripts ./scripts
COPY backup ./backup
COPY livesync ./livesync
COPY vendor ./vendor

RUN pnpm run build:vendor && pnpm run build:app

# Trim devDependencies for the runtime image
# With the mcp manifest present, pruning adds its production dependencies.
RUN rm -r mcp && pnpm prune --prod

FROM node:26.15.1-alpine AS runtime
WORKDIR /app

# git is required by simple-git
RUN apk add --no-cache git ca-certificates

ENV NODE_ENV=production
ENV TMPDIR=/tmp

COPY --from=builder /build/node_modules ./node_modules
COPY --from=builder /build/package.json ./package.json
COPY --from=builder /build/dist ./dist
COPY --from=builder /build/livesync/vendor-dist ./livesync/vendor-dist

# Run as a non-root user. Avoid pinning a specific uid so PodSecurity
# restricted policies can override `runAsUser` freely.
USER node

ENTRYPOINT ["node", "dist/main.js"]
