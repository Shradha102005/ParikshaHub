# ParikshaHub

**ParikshaHub** is a distributed examination management platform designed around isolated microservices, asynchronous event-driven communication, and dedicated background workers.

This repository currently implements **Phase 1: Architecture and Project Setup**.

## Technology Stack

- **Frontend:** React 19, Vite 6, TypeScript (strict mode)
- **Backend Services:** Node.js 22, Express.js, TypeScript, Prisma ORM 6
- **Background Workers:** Node.js 22, TypeScript
- **Messaging:** RabbitMQ (`amqplib` with topic exchanges, durable queues, persistent messages, manual acknowledgements, retries, and dead-letter queues)
- **Databases & Storage:** PostgreSQL 16 (isolated database per service), Redis 7, MinIO (S3-compatible object storage)
- **Testing:** Vitest, Supertest
- **Containerization:** Docker & Docker Compose

## Folder Structure

```text
ParikshaHub/
├── frontend/                  # Minimal React + Vite + TypeScript status UI
├── services/
│   ├── application-service/   # Candidate applications domain (port 3001)
│   ├── examination-service/   # Exam & center scheduling domain (port 3002)
│   └── evaluation-service/    # Scoring & results domain (port 3003)
├── workers/
│   ├── admit-card-worker/     # Asynchronous admit card worker (health port 3011)
│   └── scoring-worker/        # Asynchronous answer sheet scoring worker (health port 3012)
├── shared/
│   ├── contracts/             # Event envelopes, payload validators, health types
│   ├── config/                # Env helpers, structured logger, connectivity & worker runtime
│   └── messaging/             # Reusable RabbitMQ client (publish, consume, retry, DLQ)
├── infrastructure/
│   ├── postgres/              # Init SQL creating 3 isolated service databases
│   ├── rabbitmq/              # RabbitMQ configuration
│   └── minio/                 # Object storage bucket notes
├── docs/
│   └── architecture.md        # Detailed system architecture documentation
├── tests/
│   ├── unit/                  # Offline unit tests (envelopes, health endpoints, workers)
│   └── integration/           # Live RabbitMQ and Docker stack integration tests
├── scripts/
│   └── verify-phase1.ps1      # PowerShell smoke verification script
├── compose.yaml
├── package.json
├── tsconfig.base.json
├── vitest.config.ts
└── .env.example
```

## Prerequisites

- **Node.js** `>= 22.0.0`
- **npm** `>= 10.0.0`
- **Docker** and **Docker Compose**

## Installation & Environment Setup

1. Install workspace dependencies:

   ```powershell
   npm install
   ```

2. Create your local environment file from the example template:

   ```powershell
   Copy-Item .env.example .env
   ```

3. Build shared packages, backend services, workers, and frontend:

   ```powershell
   npm run build
   ```

## Docker Startup Instructions

Start all infrastructure components (PostgreSQL, Redis, RabbitMQ, MinIO), backend services, and background workers using Docker Compose:

```powershell
docker compose up -d --build
```

Check container health:

```powershell
docker compose ps
```

Stop the stack (preserving persistent volumes):

```powershell
docker compose down
```

## Starting the Frontend

Run the Vite development server locally:

```powershell
npm run dev:frontend
```

The frontend will be available at `http://localhost:5173` and connects to the backend services configured via `VITE_*` variables in `.env`.

## Running Tests

Run offline unit tests (event envelopes, service health endpoints, worker startup/shutdown):

```powershell
npm test
```

Run live integration tests (requires `docker compose up -d --build` to be running):

```powershell
npm run test:integration
```

Run all tests:

```powershell
npm run test:all
```

Verify live Phase 1 event flow in Windows PowerShell:

```powershell
./scripts/verify-phase1.ps1
```

## Service URLs & Ports

| Component | URL / Endpoint | Port |
| --- | --- | --- |
| Frontend (Vite dev) | `http://localhost:5173` | `5173` |
| Application Service | `http://localhost:3001/health` | `3001` |
| Examination Service | `http://localhost:3002/health` | `3002` |
| Evaluation Service | `http://localhost:3003/health` | `3003` |
| Admit Card Worker | `http://localhost:3011/health` | `3011` |
| Scoring Worker | `http://localhost:3012/health` | `3012` |
| PostgreSQL | `localhost:5432` (`application_db`, `examination_db`, `evaluation_db`) | `5432` |
| Redis | `localhost:6379` | `6379` |
| RabbitMQ AMQP | `amqp://localhost:5672` | `5672` |
| RabbitMQ Management UI | `http://localhost:15672` | `15672` |
| MinIO S3 API | `http://localhost:9000` | `9000` |
| MinIO Console | `http://localhost:9001` | `9001` |
