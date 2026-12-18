# syntax=docker/dockerfile:1.7
# Multi-stage build: one small runtime image that serves both the API and the built SPA.

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci
COPY server server
COPY web web
RUN npm run build --workspace web && npm run build --workspace server

FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --omit=dev --workspace server

FROM node:22-alpine AS runtime
ENV NODE_ENV=production PORT=3000 WEB_DIST_DIR=/app/web/dist UPLOAD_TMP_DIR=/tmp/uploads
WORKDIR /app
COPY --from=deps /app/node_modules node_modules
COPY --from=build /app/server/dist server/dist
COPY --from=build /app/server/package.json server/
COPY --from=build /app/web/dist web/dist
# Non-root user; uploads go to a writable tmp dir (mount an emptyDir / tmpfs in Kubernetes).
RUN addgroup -S app && adduser -S app -G app && mkdir -p /tmp/uploads && chown app:app /tmp/uploads
USER app
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s CMD wget -qO- http://localhost:3000/health/live || exit 1
CMD ["node", "server/dist/index.js"]
