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
   - Owns examination schedules, test centers, seating allocation, and admit card orchestration (future phases).
   - Phase 1: Exposes `GET /health` and subscribes to `ApplicationSubmitted.v1` events from RabbitMQ, logging the received `eventId` and `correlationId`.
   - Database: `examination_db`.

3. **Evaluation Service (`services/evaluation-service`)**
   - Owns answer keys, OMR/answer sheet ingestion, scoring coordination, and published results (future phases).
   - Phase 1: Exposes `GET /health` and verifies connectivity to PostgreSQL, Redis, and RabbitMQ.
   - Database: `evaluation_db`.

### Background Workers

1. **Admit Card Worker (`workers/admit-card-worker`)**
   - Independent Node.js process responsible for generating admit card PDFs and storing them in MinIO (future phases).
   - Phase 1: Connects to RabbitMQ, verifies Redis and MinIO connectivity, exposes `/health` and `/ready` on port `3011`, logs lifecycle events, and handles `SIGINT`/`SIGTERM` gracefully.

2. **Scoring Worker (`workers/scoring-worker`)**
   - Independent Node.js process responsible for asynchronous answer sheet scoring using MinIO-stored assets (future phases).
   - Phase 1: Connects to RabbitMQ, verifies Redis and MinIO connectivity, exposes `/health` and `/ready` on port `3012`, logs lifecycle events, and handles `SIGINT`/`SIGTERM` gracefully.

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
- **Examination Service Schema (`examination_db`):** Includes `ServiceMetadata`, `ProcessedEvent` (idempotent event deduplication), and `ExaminationCentre` (`stateId`, `districtId`, `centreName`, `centreCode`, `fullAddress`, `totalSeatCapacity`, `accessibilityFacilities`) prepared for the future centre allocation block.
- **No Cross-Service Queries:** Services never query another service's database directly; cross-domain state synchronization occurs exclusively via versioned RabbitMQ domain events backed by the transactional outbox in `application-service`.
- **Binary Storage Separation:** Uploaded documents and generated PDFs are stored in MinIO rather than PostgreSQL.

See [docs/api-phase2.md](api-phase2.md) and [docs/payments.md](payments.md) for full Phase 2 & Payment Management specifications.
