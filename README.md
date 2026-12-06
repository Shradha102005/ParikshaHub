# ParikshaHub

**ParikshaHub** is a distributed examination and recruitment management platform built around isolated microservices, transactional outbox event publishing, RabbitMQ asynchronous messaging, MinIO object storage, and a React + TypeScript frontend implementing the full public recruitment lifecycle (Candidate Applications & Job-Post Eligibility, Payments/Razorpay Test Mode, Deterministic Centre Allocation & Auto-Scheduler, Admit Card Generation/Replacement, Scanning Hub Simulation & Raster OMR Processing, Answer-Key Revision & Normalisation, and Department Merit Handoff).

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

1. Start the complete platform (Postgres, Redis, RabbitMQ, MinIO, all 3 services with automatic Prisma migrations & seeding, both background workers, and the React frontend at `http://localhost:5173`) with one command:

   ```powershell
   docker compose up -d --build
   ```

2. (Optional, if running services manually outside Docker) Run idempotent seeding from the host:

   ```powershell
   npm run prisma:seed
   ```

3. Run full evaluator benchmarks including result-lookup load tests:

   ```powershell
   npm run load:scanning
   npm run load:scoring
   npm run load:results
   ```

See [docs/demo.md](docs/demo.md) for the step-by-step live demo walkthrough.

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
- Admin & Operator portal routes: `/admin/admit-cards`, `/admin/evaluation`, `/status`.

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

See [docs/architecture.md](docs/architecture.md), [docs/solution.md](docs/solution.md), [docs/openapi.yaml](docs/openapi.yaml), [docs/events.md](docs/events.md), [docs/operations.md](docs/operations.md), [docs/omr-template.md](docs/omr-template.md), [docs/api-phase2.md](docs/api-phase2.md), [docs/payments.md](docs/payments.md), [docs/examination-allocation.md](docs/examination-allocation.md), and [docs/admit-cards.md](docs/admit-cards.md) for detailed architecture, database models, outbox design, OMR raster template, event topology, payment state machine, examination centre allocation, admit card generation, and API documentation.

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

### Run Mandatory Scanning Ingestion Scenario 7 & Re-scoring Scenario 10

```powershell
npm run scenario:7
npm run scenario:10
```

### Run Scaled Load Tests

```powershell
npm run load:scanning
npm run load:scoring
npm run load:results
```

### Scanning Hub Simulator (`npm run simulate:scanning`)

The standalone CLI simulator (`scripts/scanning-hub-simulator.ts`) emulates a remote district OMR scanning hub communicating strictly over HTTP (`Authorization: Hub <apiKey>` — plaintext keys are never logged or written into output).

- **Defaults:** `--shift-code SHIFT-1`, `--batches 1`, `--sheets 3`, `--chunk-size 32768`, `--max-retries 3`, `--base-backoff-ms 40`, `--failure-mode 503`, `--seed 20261206` (auto-provisions an isolated test exam + hub in `--demo` mode when `--hub-api-key`/`--exam-id` are omitted).
- **Provisioning & Auth (External Hub Mode):** Admin registers a hub via `POST /scanning/hubs` (receiving a one-time `apiKey`) and runs with `--hub-code`, `--hub-api-key`, `--exam-id`, and `--references`:
  ```powershell
  npm run simulate:scanning -- "--hub-code" "HUB-HYD-01" "--hub-api-key" "$env:HUB_KEY" "--exam-id" "<EXAM_UUID>" "--references" "PH-2026-0001,PH-2026-0002,PH-2026-0003"
  ```
- **Failure-Mode Commands (Note: in PowerShell quote `"--"` arguments or use `simulate:scanning:mixed`):**
  - Normal raster OMR upload: `npm run simulate:scanning`
  - Interrupted & resumed chunked upload: `npm run simulate:scanning -- "--demo" "--interrupt-after-chunk" "1"`
  - Poor-network latency + HTTP 503/timeout/connection retries: `npm run simulate:scanning -- "--demo" "--latency-ms" "25" "--fail-count" "2" "--failure-mode" "mixed" "--max-retries" "3"`
  - Duplicate batch submission: `npm run simulate:scanning -- "--demo" "--duplicate-batches" "1"`
  - Unreadable/ambiguous & corrupt PNG sheets -> manual review: `npm run simulate:scanning -- "--demo" "--unreadable" "2" "--corrupt" "1"`
  - Combined mixed failure scenario: `npm run simulate:scanning:mixed`

The simulator prints a JSON summary (`totalBatches`, `successfulUploads`, `failedUploads`, `interruptedResumedCount`, `duplicateBatchesBlocked`, `networkFailuresInjected`, `totalRetriesPerformed`, and authoritative `backendCounts` for `ingestedSheets`, `manualReviewSheets`, and `failedSheets`). See [docs/demo.md](docs/demo.md) for how to inspect the resulting backend records (`ScanBatch`, `ScanUploadSheet`, `ScanSheetChunk`, `AnswerSheet`, `/scanning/sheets?ingestionStatus=MANUAL_REVIEW_REQUIRED`).
