FROM node:22-bookworm-slim

WORKDIR /app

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
COPY workers/admit-card-worker ./workers/admit-card-worker

RUN npm run build:shared && npm run build --workspace=@parikshahub/admit-card-worker

WORKDIR /app/workers/admit-card-worker

EXPOSE 3011

CMD ["node", "dist/index.js"]
