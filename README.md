# ParikshaHub

**ParikshaHub** is a distributed examination and recruitment management platform built around isolated microservices, transactional outbox event publishing, RabbitMQ asynchronous messaging, MinIO object storage, and a React + TypeScript frontend.

This repository implements **Phase 1 (Infrastructure & Messaging)** and **Phase 2 (Candidate & Application Management)**.

## Technology Stack

- **Frontend:** React 19, React Router 7, Vite 6, TypeScript (strict mode)
- **Backend Services:** Node.js 22, Express.js, TypeScript, Prisma ORM 6, Zod
- **Authentication & Security:** Argon2id password hashing, HS256 JWT access tokens
- **Background Workers:** Node.js 22, TypeScript
- **Messaging:** RabbitMQ (`amqplib` with topic exchanges, durable queues, persistent messages, manual acknowledgements, retries, and dead-letter queues)
- **Databases & Storage:** PostgreSQL 16 (isolated database per service), Redis 7, MinIO (`@aws-sdk/client-s3`)
- **Testing:** Vitest, Supertest

## Folder Structure

```text
ParikshaHub/
├── frontend/                  # React + Vite + TypeScript candidate portal & status UI
├── services/
│   ├── application-service/   # Candidate auth, profiles, recruitments, applications, outbox, MinIO (3001)
│   ├── examination-service/   # Exam & center orchestration + RabbitMQ consumer (3002)
│   └── evaluation-service/    # Scoring & results domain (3003)
├── workers/
│   ├── admit-card-worker/     # Asynchronous admit card worker (3011)
│   └── scoring-worker/        # Asynchronous answer sheet scoring worker (3012)
├── shared/
│   ├── contracts/             # Event envelopes, payload validators, health types
│   ├── config/                # Env helpers, structured logger, connectivity & worker runtime
│   └── messaging/             # Reusable RabbitMQ client (publish, consume, retry, DLQ)
├── infrastructure/
│   ├── postgres/              # Init SQL creating 3 isolated service databases
│   ├── rabbitmq/              # RabbitMQ configuration
│   └── minio/                 # Object storage notes
├── docs/
│   ├── architecture.md        # System architecture, database models, outbox & event flows
│   └── api-phase2.md          # Phase 2 API endpoints, auth, application lifecycle & MinIO docs
├── tests/
│   ├── unit/                  # Offline unit tests
│   └── integration/           # Live Postgres, MinIO, RabbitMQ, and Docker stack tests
├── scripts/
│   └── verify-phase1.ps1      # PowerShell Phase 1 smoke verification script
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

### Environment Variables

See `.env.example` for the full list. Key Phase 2 additions for `application-service`:

| Variable | Description | Default / Example |
| --- | --- | --- |
| `JWT_SECRET` | HS256 signing secret for candidate JWT tokens | Required in `application-service` |
| `JWT_EXPIRES_IN` | JWT access token lifetime | `1d` |
| `MINIO_ENDPOINT` | MinIO S3 endpoint URL | `http://minio:9000` (Docker) / `http://localhost:9000` |
| `MINIO_ROOT_USER` / `MINIO_ACCESS_KEY` | MinIO access key | `pariksha_minio` |
| `MINIO_ROOT_PASSWORD` / `MINIO_SECRET_KEY` | MinIO secret key | Defined in `.env` |
| `MINIO_BUCKET` | Bucket name for candidate documents | `candidate-documents` |
| `OUTBOX_POLL_INTERVAL_MS` | Polling interval (ms) for outbox relay | `2000` |
| `OUTBOX_BATCH_SIZE` | Batch size per outbox poll cycle | `10` |
| `PAYMENT_WEBHOOK_SECRET` | HMAC secret for simulator payment webhooks | Defined in `.env` |
| `PAYMENT_ADMIN_SECRET` | Dev/admin secret for fee waiver approval | Defined in `.env` |
| `RAZORPAY_KEY_ID` | Razorpay Test Mode public key ID (enables Razorpay Checkout) | Optional |
| `RAZORPAY_KEY_SECRET` | Razorpay Test Mode secret key (backend-only) | Optional |
| `RAZORPAY_WEBHOOK_SECRET` | HMAC secret for `/payments/webhooks/razorpay` | Falls back to `PAYMENT_WEBHOOK_SECRET` |

## Docker Startup, Migrations & Seeding

1. Start all infrastructure, backend services (which run `npx prisma migrate deploy` on boot for `application-service`), and workers:

   ```powershell
   docker compose up -d --build
   ```

2. Seed the initial `OPEN` recruitment record (`Combined State Civil & Technical Services Examination 2026`):

   ```powershell
   $env:DATABASE_URL="postgresql://pariksha_admin:change_me_postgres_password@localhost:5432/application_db?schema=public"
   npm run prisma:seed
   ```

   *(Or inside the running container: `docker compose exec application-service npm run prisma:seed`)*

3. To run Prisma migrations manually from host against `application_db`:

   ```powershell
   $env:DATABASE_URL="postgresql://pariksha_admin:change_me_postgres_password@localhost:5432/application_db?schema=public"
   npm run prisma:migrate
   ```

## Starting the Frontend

```powershell
npm run dev:frontend
```

The frontend runs at `http://localhost:5173`.
- Candidate portal routes: `/register`, `/login`, `/dashboard`, `/profile`, `/recruitments`, `/recruitments/:id`, `/applications/:id/edit`, `/applications/:id/documents`, `/applications/:id/review`, `/applications/:id/confirmation`, `/applications/:id`.
- Phase 1 System Status page: `/status`.

## Running Tests

Run offline unit tests (17 tests across envelopes, auth/validation, outbox unit behavior, document upload failure handling, health endpoints, and workers):

```powershell
npm test
```

Run live integration tests (requires `docker compose up -d --build` to be running):

```powershell
npm run test:integration
```

Run the complete test suite (unit + integration):

```powershell
npm run test:all
```

Run TypeScript typechecking across all workspaces:

```powershell
npm run typecheck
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
| RabbitMQ AMQP / Management | `amqp://localhost:5672` / `http://localhost:15672` | `5672` / `15672` |
| MinIO S3 API / Console | `http://localhost:9000` / `http://localhost:9001` | `9000` / `9001` |

See [docs/architecture.md](docs/architecture.md), [docs/api-phase2.md](docs/api-phase2.md), [docs/payments.md](docs/payments.md), [docs/examination-allocation.md](docs/examination-allocation.md), and [docs/admit-cards.md](docs/admit-cards.md) for detailed architecture, database models, outbox design, payment state machine, examination centre allocation, admit card generation, and API documentation.

### Run Mandatory Payment Scenario 1

```powershell
npm run scenario:1
```

### Run Mandatory Examination Allocation Scenario 2

Demonstrates the full admin-controlled allocation lifecycle (`NOT_STARTED` -> candidate submission stays `PENDING` -> initial admin batch -> post-completion pending isolation -> centre cancellation `REALLOCATION_REQUIRED` -> targeted reallocation preserving unaffected centres & history -> candidate JWT privacy):

```powershell
npm run scenario:2
```

### Run Mandatory Admit Card Recovery Scenario 4

Demonstrates asynchronous admit-card PDF+QR generation, abrupt mid-batch worker termination (`SIGKILL`), restart recovery without duplicates or missing candidates, and ownership-protected candidate PDF download:

```powershell
npm run scenario:4
```
