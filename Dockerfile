# syntax=docker/dockerfile:1.7
# Optional container deployment. macOS users should normally run natively (Keychain storage).

FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
# --ignore-scripts: no third-party install scripts (e.g. ffmpeg binary downloads) run at build time.
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM node:24-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build --chown=root:root /app/node_modules ./node_modules
COPY --from=build --chown=root:root /app/dist ./dist
COPY --from=build --chown=root:root /app/package.json ./package.json

# State (rotated refresh token, 0600) and private media live on a volume owned by the unprivileged user.
RUN mkdir -p /data/media && chown -R node:node /data && chmod 700 /data /data/media
ENV NODE_ENV=production \
    RING_MCP_TOKEN_STORE=file \
    RING_MCP_STATE_DIR=/data \
    RING_MCP_MEDIA_DIR=/data/media \
    RING_MCP_FFMPEG_PATH=/usr/bin/ffmpeg \
    RING_MCP_TIMEZONE=Europe/London
USER node
VOLUME ["/data"]
ENTRYPOINT ["/usr/bin/tini", "--", "node", "dist/src/index.js"]
