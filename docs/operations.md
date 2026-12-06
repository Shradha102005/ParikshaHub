# ParikshaHub Operations Runbook

## Service Startup & Migrations

```powershell
docker compose up -d --build
```

Run Prisma migrations cleanly (non-destructive) and seed default recruitment + Telangana districts + Job Posts:

```powershell
$env:DATABASE_URL="postgresql://pariksha_admin:change_me_postgres_password@localhost:5432/application_db?schema=public"
npm run prisma:migrate
npm run prisma:seed
```

## Health Endpoints

| Service / Worker | Health URL | Checks |
| --- | --- | --- |
| `application-service` | `GET http://localhost:3001/health` | `application_db`, Redis, RabbitMQ |
| `examination-service` | `GET http://localhost:3002/health` | `examination_db`, Redis, RabbitMQ |
| `evaluation-service` | `GET http://localhost:3003/health` | `evaluation_db`, Redis, RabbitMQ |
| `admit-card-worker` | `GET http://localhost:3011/health` (`/ready`) | RabbitMQ, MinIO, Upstream connectivity |
| `scoring-worker` | `GET http://localhost:3012/health` (`/ready`) | RabbitMQ, Redis, MinIO, Evaluation API |

## Environment Flags & Safe Defaults

- `ALLOCATION_REQUIRE_PAYMENT`: Default `false` across `.env` and `compose.yaml`. Preserves Scenarios 2, 4, 7, and 10 compatibility where submitted candidates allocate immediately. Set to `true` in production or per-request (`{ requirePaymentSettlement: true }`) to require settled/waived fees before centre allocation.
- `ALLOCATION_SCHEDULER_INTERVAL_MS`: Interval for `AllocationDeadlineScheduler` in `examination-service` (default `15000` ms). Synchronizes non-test `applicationEndDate` deadlines and triggers at most one `examination.allocation.requested.v1` outbox event per due exam via PostgreSQL advisory lock.
- `OMR_BLANK_MAX_FILL`, `OMR_FILLED_MIN_FILL`, `OMR_AMBIGUOUS_MARGIN`, `OMR_MIN_CONFIDENCE`: Optional sensitivity thresholds for `omr-raster-homography-v2`.

## Verification, Scenario Runners & Load Suites

```powershell
npm run typecheck
npm run build
npm run test:all
npm run scenario:1
npm run scenario:2
npm run scenario:4
npm run scenario:7
npm run scenario:10
npm run load:scanning
npm run load:scoring
```

All scenario runners set `isTestData: true` so synthetic exam records remain excluded from candidate-facing `/recruitments`.
