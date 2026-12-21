# syntax=docker/dockerfile:1

<<<<<<< before updating
FROM node:26.8.2-alpine AS base
||||||| last update
# Keep the Node.js version in sync with .mise.toml.
FROM node:24.20.0-slim AS base
=======
# Keep the Node.js version in sync with .mise.toml.
FROM node:24.21.0-slim AS base
>>>>>>> after updating
WORKDIR /app
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN npm install -g corepack@latest && corepack enable

FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY backup/package.json backup/package.json
COPY livesync/package.json livesync/package.json
COPY mcp/package.json mcp/package.json
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm install --frozen-lockfile

FROM deps AS builder
COPY . .
RUN pnpm --filter mcp build

FROM base AS runtime
ENV NODE_ENV=production
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY backup/package.json backup/package.json
COPY livesync/package.json livesync/package.json
COPY mcp/package.json mcp/package.json
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm install --frozen-lockfile --prod
COPY --from=builder /app/mcp/dist ./mcp/dist
USER node
WORKDIR /app/mcp
EXPOSE 8080
CMD ["node", "--import", "@fohte/service-kit/otel-register", "dist/index.js"]
