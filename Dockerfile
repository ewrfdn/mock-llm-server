# syntax=docker/dockerfile:1

# ---------- build stage ----------
FROM node:22-alpine AS build

WORKDIR /app
ENV NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false

COPY package.json package-lock.json ./
COPY server/package.json server/package.json
COPY web/package.json web/package.json
RUN npm ci

COPY web ./web
COPY server ./server
RUN npm run build

# ---------- runtime stage ----------
FROM node:22-alpine AS runtime

WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    DATA_DIR=/app/data

COPY package.json package-lock.json ./
COPY server/package.json server/package.json
COPY web/package.json web/package.json
RUN npm ci --omit=dev \
    && npm cache clean --force

COPY server ./server
COPY --from=build /app/web/dist ./web/dist

RUN mkdir -p /app/data && chown -R node:node /app
USER node

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8787/api/v1/health >/dev/null || exit 1

CMD ["node", "server/src/cluster.js"]
