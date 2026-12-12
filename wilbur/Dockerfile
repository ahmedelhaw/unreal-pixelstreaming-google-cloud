# syntax=docker/dockerfile:1
# =============================================================================
# Multi-stage build for Epic Wilbur Signalling Server + Arcade Cards UI Gateway
# Built from Epic's official PixelStreamingInfrastructure repo and packaged for
# Google Cloud Run (single PORT=8080, non-root runtime, Artifact Registry).
# =============================================================================

ARG NODE_VERSION=24-alpine
ARG UE_BRANCH=UE5.8

# -----------------------------------------------------------------------------
# Stage 1: Clone & compile Epic Wilbur (SignallingWebServer) + official Player
# -----------------------------------------------------------------------------
FROM node:${NODE_VERSION} AS wilbur-builder

ARG UE_BRANCH
RUN apk add --no-cache git

WORKDIR /src
RUN git clone --depth 1 --branch "${UE_BRANCH}" \
    https://github.com/EpicGamesExt/PixelStreamingInfrastructure.git .

# Restrict workspaces strictly to Wilbur + TypeScript Frontend (skips unused SFU/mediasoup & Extras)
RUN node -e 'const fs=require("fs"),p=JSON.parse(fs.readFileSync("package.json","utf8"));p.workspaces=["Common","Signalling","SignallingWebServer","Frontend/library","Frontend/ui-library","Frontend/implementations/typescript"];fs.writeFileSync("package.json",JSON.stringify(p,null,2));' \
 && rm -f package-lock.json \
 && npm install --no-audit --no-fund --ignore-scripts

# Build Common -> Signalling -> Wilbur -> Frontend libraries -> Player bundle.
# Calling build:cjs/build:esm directly avoids needing protoc (generated .ts is committed).
RUN npm --prefix Common run build:cjs \
 && npm --prefix Common run build:esm \
 && npm --prefix Signalling run build:cjs \
 && npm --prefix Signalling run build:esm \
 && npm --prefix SignallingWebServer run build \
 && npm --prefix Frontend/library run build:cjs \
 && npm --prefix Frontend/library run build:esm \
 && npm --prefix Frontend/ui-library run build:cjs \
 && npm --prefix Frontend/ui-library run build:esm \
 && npm --prefix Frontend/implementations/typescript run build:prod

# -----------------------------------------------------------------------------
# Stage 2: Install production dependencies for our Cloud Run Gateway
# -----------------------------------------------------------------------------
FROM node:${NODE_VERSION} AS gateway-deps

WORKDIR /gateway
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

# -----------------------------------------------------------------------------
# Stage 3: Minimal non-root runtime image for Cloud Run
# -----------------------------------------------------------------------------
FROM node:${NODE_VERSION} AS runtime

ENV NODE_ENV=production \
    PORT=8080 \
    WILBUR_DIR=/app/wilbur/SignallingWebServer \
    WILBUR_PLAYER_PORT=8081 \
    WILBUR_STREAMER_PORT=8888 \
    WILBUR_SFU_PORT=8889

WORKDIR /app

# Copy compiled Wilbur & workspace packages (Common, Signalling, SignallingWebServer + www)
COPY --from=wilbur-builder /src/package.json /app/wilbur/package.json
COPY --from=wilbur-builder /src/node_modules /app/wilbur/node_modules
COPY --from=wilbur-builder /src/Common/package.json /app/wilbur/Common/package.json
COPY --from=wilbur-builder /src/Common/dist /app/wilbur/Common/dist
COPY --from=wilbur-builder /src/Signalling/package.json /app/wilbur/Signalling/package.json
COPY --from=wilbur-builder /src/Signalling/dist /app/wilbur/Signalling/dist
COPY --from=wilbur-builder /src/SignallingWebServer/package.json /app/wilbur/SignallingWebServer/package.json
COPY --from=wilbur-builder /src/SignallingWebServer/apidoc /app/wilbur/SignallingWebServer/apidoc
COPY --from=wilbur-builder /src/SignallingWebServer/dist /app/wilbur/SignallingWebServer/dist
COPY --from=wilbur-builder /src/SignallingWebServer/www /app/wilbur/SignallingWebServer/www

# Copy Cloud Run Gateway & custom Arcade Cards Portal
COPY --from=gateway-deps /gateway/node_modules /app/gateway/node_modules
COPY package.json /app/gateway/package.json
COPY gateway.mjs /app/gateway/gateway.mjs
COPY launch-guard.mjs /app/gateway/launch-guard.mjs
COPY activity-log.mjs /app/gateway/activity-log.mjs
COPY portal-state.mjs /app/gateway/portal-state.mjs
COPY resolution.mjs /app/gateway/resolution.mjs
COPY portal /app/gateway/portal

RUN mkdir -p /tmp/wilbur-logs && chown -R node:node /app /tmp/wilbur-logs

USER node
EXPOSE 8080

WORKDIR /app/gateway
CMD ["node", "gateway.mjs"]
