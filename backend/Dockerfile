# Backend of the trading app. Build from the project folder, because it also needs shared/:
#   docker compose up -d --build
FROM node:24-bookworm-slim

WORKDIR /app
COPY package.json package-lock.json ./
COPY backend/package.json backend/
COPY frontend/package.json frontend/
RUN npm ci -w backend --include-workspace-root --omit=dev --no-audit --no-fund

COPY shared shared
COPY backend/src backend/src

# The app saves its state in these folders; docker-compose.yml puts volumes there.
RUN mkdir -p backend/.data backend/.cache backend/audit && chown -R node:node backend/.data backend/.cache backend/audit

ENV NODE_ENV=production PORT=8080 TZ=Asia/Kolkata
WORKDIR /app/backend
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s CMD ["node", "-e", "fetch('http://127.0.0.1:8080/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "src/server.js"]
