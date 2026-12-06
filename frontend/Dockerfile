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

COPY frontend ./frontend

ARG VITE_APPLICATION_SERVICE_URL=http://localhost:3001
ARG VITE_EXAMINATION_SERVICE_URL=http://localhost:3002
ARG VITE_EVALUATION_SERVICE_URL=http://localhost:3003
ENV VITE_APPLICATION_SERVICE_URL=$VITE_APPLICATION_SERVICE_URL
ENV VITE_EXAMINATION_SERVICE_URL=$VITE_EXAMINATION_SERVICE_URL
ENV VITE_EVALUATION_SERVICE_URL=$VITE_EVALUATION_SERVICE_URL

RUN npm run build --workspace=@parikshahub/frontend

WORKDIR /app/frontend

EXPOSE 5173

CMD ["npx", "vite", "preview", "--host", "0.0.0.0", "--port", "5173", "--strictPort"]
