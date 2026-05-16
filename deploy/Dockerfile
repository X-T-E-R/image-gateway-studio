# syntax=docker/dockerfile:1

# ---- Dependency stage for building the Vite frontend ----
FROM --platform=$BUILDPLATFORM node:24-alpine AS build

WORKDIR /app

ENV VITE_MANAGED_PUBLIC_MODE=true \
    VITE_PUBLIC_MANAGED=true

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build

# ---- Production dependency stage ----
FROM node:24-alpine AS prod-deps

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# ---- Managed production runtime ----
FROM node:24-alpine AS runtime

WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    IMAGE_GATEWAY_STUDIO_DB=/data/image-gateway-studio.sqlite \
    GPT_IMAGE_PLAYGROUND_DB=/data/image-gateway-studio.sqlite \
    IMAGE_GATEWAY_STUDIO_PUBLIC_MANAGED=true \
    GPT_IMAGE_PLAYGROUND_PUBLIC_MANAGED=true \
    MAX_BODY_BYTES=83886080

COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node --from=prod-deps /app/node_modules ./node_modules
COPY --chown=node:node --from=build /app/dist ./dist
COPY --chown=node:node server ./server

RUN mkdir -p /data && chown -R node:node /data /app

USER node

VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["sh", "-c", "if [ -z \"$APP_SECRET\" ]; then echo 'APP_SECRET must be set for managed Docker deployments' >&2; exit 1; fi; exec node --no-warnings server/app.mjs"]
