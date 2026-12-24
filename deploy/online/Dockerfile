# The online copy: a small server that shows the reports the Mac sends. No Ring code or sign-in goes into it.
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
RUN npm run build

FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json ./
COPY --from=build /app/dist/src/online/server.js ./dist/src/online/server.js
COPY --from=build /app/dist/src/agent/web.js ./dist/src/agent/web.js
COPY assets/dashboard ./assets/dashboard
ENV NODE_ENV=production
# The volume belongs to root when it is first attached. The server itself does not run as root.
CMD ["sh", "-c", "chown node:node /data && chmod 700 /data && exec setpriv --reuid=node --regid=node --clear-groups node dist/src/online/server.js"]
