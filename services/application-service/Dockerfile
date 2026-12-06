FROM node:22-bookworm-slim

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json tsconfig.base.json ./
COPY frontend/package.json ./frontend/
COPY shared/contracts/package.json ./shared/contracts/
COPY shared/config/package.json ./shared/config/
COPY shared/messaging/package.json ./shared/messaging/
COPY services/application-service/package.json ./services/application-service/
COPY services/examination-service/package.json ./services/examination-service/
COPY services/evaluation-service/package.json ./services/evaluation-service/
COPY workers/admit-card-worker/package.json ./workers/admit-card-worker/
COPY workers/scoring-worker/package.json ./workers/scoring-worker/

RUN npm ci --no-audit --no-fund

COPY shared ./shared
COPY services/application-service ./services/application-service

RUN npm run build:shared && npm run build --workspace=@parikshahub/application-service

WORKDIR /app/services/application-service

EXPOSE 3001

CMD ["sh", "-c", "npx prisma migrate deploy && npm run prisma:seed && node dist/index.js"]
