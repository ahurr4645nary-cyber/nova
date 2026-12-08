# NOVA AI STUDIO 2.0 — production image
#
# better-sqlite3 is a native module, so both stages stay on the same supported
# Node LTS (22.x) and the build stage keeps a compiler toolchain available in
# case no prebuilt binary matches the platform.

FROM node:22-alpine AS build
RUN apk upgrade --no-cache \
    && apk add --no-cache python3 make g++
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# The build needs dev dependencies (vite, esbuild, typescript); they are pruned
# before the runtime stage copies the tree.
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine
# The date keys the build cache so this layer installs today's OS fixes; AppJet keeps it current on deploy.
RUN echo "os-refresh 2026-12-08" && apk upgrade --no-cache
WORKDIR /app
COPY --from=build /app ./
ENV NODE_ENV=production
ENV PORT=3000
ENV DATA_DIR=/app/data
EXPOSE 3000
# Runtime state (SQLite database + uploads) lives under /app/data, owned by the
# unprivileged runtime user.
RUN mkdir -p /app/data /home/appjet && chown -R 10001:10001 /app /home/appjet
ENV HOME=/home/appjet
USER 10001:10001
CMD ["npm", "start"]
