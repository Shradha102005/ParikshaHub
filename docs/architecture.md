# ParikshaHub Architecture (Phase 1)

## 1. Architecture Overview

ParikshaHub is structured as a modular monorepo implementing an event-driven microservices architecture. Each domain service owns its codebase, TypeScript configuration, Prisma schema, and PostgreSQL database, communicating asynchronously over RabbitMQ and offloading heavy asynchronous jobs to standalone Node.js workers.

```text
+-------------------+        HTTP /health         +-------------------------+
|  React Frontend   | --------------------------> |   Application Service   | (3001) -> application_db
|  (Vite + TS)      |                             +-------------------------+
+-------------------+                                          |
        |                                                      | Publish: ApplicationSubmitted.v1
        | HTTP /health                                         v
        |                                         +-------------------------+
        +---------------------------------------> |        RabbitMQ         | (5672 / 15672)
        |                                         |  parikshahub.events     |
        |                                         +-------------------------+
        |                                                      |
        |                                                      | Consume (Manual Ack + DLQ)
        |                                                      v
        |            HTTP /health                 +-------------------------+
        +---------------------------------------> |   Examination Service   | (3002) -> examination_db
        |                                         +-------------------------+
        |
        |            HTTP /health                 +-------------------------+
        +---------------------------------------> |   Evaluation Service    | (3003) -> evaluation_db
                                                  +-------------------------+

Background Workers:
  - admit-card-worker (3011) <---> RabbitMQ / Redis / MinIO
  - scoring-worker    (3012) <---> RabbitMQ / Redis / MinIO
```

## 2. Service & Worker Responsibilities

### Backend Services

1. **Application Service (`services/application-service`)**
   - Owns candidate authentication (`User`), candidate personal profiles (`CandidateProfile`), recruitments (`Recruitment`), candidate applications (`Application`), district preferences (`ApplicationDistrictPreference`), MinIO document metadata (`ApplicationDocument`), and transactional outbox events (`OutboxEvent`) in `application_db`.
   - Phase 2: Implements Argon2id registration/login, HS256 JWT auth & ownership guards, profile updates, draft & atomic application submission, MinIO S3 document upload/download, and `OutboxPublisher` using `FOR UPDATE SKIP LOCKED` to reliably emit `ApplicationSubmitted.v1`.
   - Phase 1 compatibility: Retains `GET /health` and the `POST /events/application-submitted` messaging verification endpoint.

2. **Examination Service (`services/examination-service`)**
   - Owns examination centres (`ExaminationCentre`), optional examination schedules (`ExaminationSchedule`), allocation lifecycle states (`ExaminationAllocationState`), batch history (`AllocationBatch`), centre cancellation records (`CancelledExamCentre`), allocation audit history (`AllocationHistory`), synced submitted application snapshots (`SubmittedApplication`), idempotent event deduplication (`ProcessedEvent`), and deterministic candidate allocations (`CandidateAllocation`) in `examination_db`.
   - Consumes `ApplicationSubmitted.v1` and payment settlement events (`PaymentInitiated.v1`, `PaymentSucceeded.v1`, `PaymentFailed.v1`, `PaymentWaived.v1`) from RabbitMQ, and validates Telangana master districts / syncs submitted applications via `application-service` HTTP APIs (never querying `application_db` directly).
   - Admin-controlled lifecycle: candidate submissions remain `PENDING` in `NOT_STARTED` until an administrator initiates `POST /allocations/run`; supports post-completion pending queues, centre cancellation (`POST /allocations/centres/:centreId/cancel`), and targeted reallocation (`POST /allocations/reallocate`) without disturbing unaffected centres.
   - Block 3: Orchestrates asynchronous admit card generation batches (`AdmitCardBatch`, `AdmitCardJob`, `AdmitCard`), transactional outbox publishing (`AdmitCardGenerationRequested.v1`, `AdmitCardGenerated.v1`, `AdmitCardGenerationFailed.v1`), crash recovery sweeps, and MinIO PDF download streaming (`/admit-cards/*`).
   - Database: `examination_db`.

3. **Evaluation Service (`services/evaluation-service`)**
   - Owns Scanning Hub credentials (`ScanningHub` with scrypt-peppered API keys & role isolation), resumable single/chunked answer sheet upload batches (`ScanBatch`, `ScanUploadSheet`, `UploadChunk`), genuine raster OMR image extraction (`omr-raster-homography-v2` via `pngjs` + `OMR` traceability fields), manual review queue & resolution, versioned provisional/revised answer keys (`AnswerKeyRevision`, `AnswerKeyPaper`, `AnswerKeyQuestion`), scoring batches/jobs, shift normalisation (`NormalisationRun`), immutable candidate result versions (`ExamResultVersion`, `CandidateResultSnapshot`), and the Department Merit Handoff Simulator (`DepartmentSimulatorState`, `DepartmentMeritSubmission`).
   - Database: `evaluation_db`.

### Background Workers

1. **Admit Card Worker (`workers/admit-card-worker`)**
   - Independent Node.js process consuming both `AdmitCardGenerationRequested.v1` (`admit-card-worker.jobs`) and high-priority `admit-card.replacement.requested.v1` (`admit-card-worker.jobs.priority`) without direct database access. Fetches candidate info/photographs via `application-service` APIs, claims/completes jobs via `examination-service` APIs, generates PDF+QR documents (`pdfkit` + `qrcode`), uploads PDFs to MinIO, and runs startup crash recovery (`/internal/admit-cards/recover`).
   - Exposes `/health` and `/ready` on port `3011` and handles `SIGINT`/`SIGTERM` cleanly.

2. **Scoring Worker (`workers/scoring-worker`)**
   - Independent Node.js process consuming `ScoringRequested.v1` / `RescoringRequested.v1`, verifying MinIO object SHA-256 digests, computing per-question negative/dropped-question marks via `evaluateSheetResponses`, completing scoring jobs idempotently, and running startup recovery on port `3012`.

## 3. Event Communication Flow

All asynchronous domain events use the shared `@parikshahub/contracts` envelope and `@parikshahub/messaging` `RabbitMQClient`:

- **Standard Event Envelope:**
  - `eventId`: UUID v4 identifier for idempotency and tracing
  - `eventType`: Domain event name (e.g., `ApplicationSubmitted`)
  - `eventVersion`: Schema version (e.g., `v1`)
  - `timestamp`: ISO-8601 UTC timestamp
  - `correlationId`: Distributed trace ID propagated across services
  - `payload`: Typed event payload

- **Reliability & Error Handling:**
  - Durable topic exchange: `parikshahub.events`
  - Persistent messages (`persistent: true`) published over a RabbitMQ confirm channel
  - Durable consumer queues bound with `x-dead-letter-exchange` (`parikshahub.events.dlx`) and dedicated `.dlq` queues
  - Manual acknowledgements (`noAck: false`)
  - Invalid/malformed messages are immediately rejected (`nack(..., false, false)`) to the DLQ
  - Transient handler failures are retried up to `maxRetries` (default `3`) with `x-retry-count` header tracking before dead-lettering—failed messages are never silently discarded.

- **Phase 1 Demonstration:**
  1. Application Service publishes `ApplicationSubmitted.v1` to `parikshahub.events` with routing key `ApplicationSubmitted.v1`.
  2. RabbitMQ routes the persistent message to the durable queue `examination-service.application-submitted`.
  3. Examination Service consumes and validates the envelope, logs `eventId` and `correlationId`, and sends a manual `ack`.

## 4. Infrastructure Explanation

- **PostgreSQL 16:** Runs as a containerized database server initialized with three separate databases via `infrastructure/postgres/init-databases.sql`, backed by the `postgres_data` volume.
- **Redis 7:** Provides fast in-memory caching, rate-limiting, and coordination support with AOF persistence (`redis_data`).
- **RabbitMQ 3.13 (Management):** Handles asynchronous inter-service events and worker queues with the management dashboard exposed on port `15672` (`rabbitmq_data`).
- **MinIO:** S3-compatible object storage for binary files such as candidate photographs, identity proofs, admit card PDFs, and answer sheets, backed by `minio_data`. `application-service` provisions and uses the `candidate-documents` bucket via `@aws-sdk/client-s3`.

## 5. Database Ownership Decisions

- **Database-per-Service Isolation:** Even though all three services share a single PostgreSQL container in local development for simplicity, each service connects exclusively to its own logical database (`application_db`, `examination_db`, `evaluation_db`) using its own Prisma schema and generated client (`services/<service>/generated/prisma`).
- **Application Service Schema (`application_db`):** Managed via Prisma migrations (`services/application-service/prisma/migrations/`) with `State`, `District` (Telangana + 33 districts seeded idempotently), `User`, `CandidateProfile` (optional residential `stateId`/`districtId`), `Recruitment`, `Application`, `ApplicationDistrictPreference` (`districtId` FK + canonical `district`), `ApplicationDocument`, `OutboxEvent`, `Payment`, `PaymentAttempt`, `PaymentCallbackEvent`, `FeeWaiver`, and `ServiceMetadata`, plus PostgreSQL `CHECK` constraints, partial unique indexes preventing multiple settled/active payments per application, and sequence `application_ref_seq`.
- **Examination Service Schema (`examination_db`):** Managed via Prisma migrations (`services/examination-service/prisma/migrations/`) with `ServiceMetadata`, `ProcessedEvent` (idempotent event deduplication), `ExaminationCentre` (Telangana `stateId`/`districtId`, unique `centreCode`, seat capacity `CHECK > 0`, `accessibilityFacilities`), `SubmittedApplication` (with `paymentStatus`/`paymentSettled`), `ExaminationSchedule`, `ExaminationAllocationState`, `AllocationBatch`, `CancelledExamCentre`, `AllocationHistory`, and `CandidateAllocation` (unique `(applicationId)` and `(candidateId, examId)` preventing duplicate assignments).
- **No Cross-Service Queries:** Services never query another service's database directly; cross-domain state synchronization occurs via versioned RabbitMQ domain events backed by the transactional outbox in `application-service` and authenticated HTTP service APIs (`GET /locations/districts`, `GET /internal/applications/submitted`).
- **Binary Storage Separation:** Uploaded documents and generated PDFs are stored in MinIO rather than PostgreSQL.

See [docs/api-phase2.md](api-phase2.md), [docs/payments.md](payments.md), [docs/examination-allocation.md](examination-allocation.md), and [docs/admit-cards.md](admit-cards.md) for full specifications.
