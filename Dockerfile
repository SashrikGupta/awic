# Build stage. better-sqlite3 normally downloads a prebuilt binary; the compiler is only
# a fallback, so a flaky apt mirror must not fail the build.
FROM node:22-slim AS deps
WORKDIR /app
RUN (apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++) \
  || echo "WARN: build tools not installed; relying on prebuilt native binaries"; \
  rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Runtime stage: slim, non-root.
FROM node:22-slim
ENV NODE_ENV=production \
    NODE_OPTIONS="--max-old-space-size=256 --expose-gc" \
    TZ=Asia/Kolkata \
    DATA_DIR=/app/data \
    WEB_HOST=0.0.0.0 \
    WEB_PORT=3000
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
RUN mkdir -p /app/data && chown node:node /app/data
USER node
EXPOSE 3000
HEALTHCHECK --interval=60s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/index.js"]
