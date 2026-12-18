# syntax=docker/dockerfile:1
# Keysong: static app + YouTube analysis API in one stateless container.

FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY . .
RUN npm run build

FROM node:24-slim
ARG TARGETARCH
# Pin for reproducible builds (e.g. --build-arg YTDLP_VERSION=2026.12.12);
# "latest" keeps up with YouTube changes, which yt-dlp needs to do often.
ARG YTDLP_VERSION=latest
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ffmpeg ca-certificates curl; \
    case "${TARGETARCH:-amd64}" in \
      amd64) f=yt-dlp_linux ;; \
      arm64) f=yt-dlp_linux_aarch64 ;; \
      *) echo "unsupported arch ${TARGETARCH}"; exit 1 ;; \
    esac; \
    base=https://github.com/yt-dlp/yt-dlp/releases; \
    if [ "$YTDLP_VERSION" = latest ]; then url="$base/latest/download"; else url="$base/download/$YTDLP_VERSION"; fi; \
    cd /tmp; \
    curl -fsSL -o "$f" "$url/$f"; \
    curl -fsSL -o SHA2-256SUMS "$url/SHA2-256SUMS"; \
    grep " $f\$" SHA2-256SUMS | sha256sum -c -; \
    install -m 0755 "$f" /usr/local/bin/yt-dlp; \
    rm -f "$f" SHA2-256SUMS; \
    apt-get purge -y curl; apt-get autoremove -y; rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=build /app/dist ./dist
COPY server ./server
COPY src/dsp ./src/dsp
COPY src/lib/ytid.ts ./src/lib/ytid.ts
COPY security.config.ts package.json ./

ENV NODE_ENV=production PORT=8080 HOST=0.0.0.0
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "server/index.ts"]
