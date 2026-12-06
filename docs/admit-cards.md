# ParikshaHub Admit Card Generation (Block 3 — Scenario 4)

The Admit Card Generation subsystem coordinates asynchronous PDF generation across **Examination Service** (`services/examination-service`, port `3002`, backed by `examination_db`), **Admit Card Worker** (`workers/admit-card-worker`, port `3011`), **RabbitMQ**, and **MinIO**.

---

## 1. Ownership Boundaries

- **`examination-service` (`examination_db`):** Owns `AdmitCardBatch`, `AdmitCardJob`, `AdmitCard`, and transactional `OutboxEvent` rows (`FOR UPDATE SKIP LOCKED` via `ExamOutboxPublisher`). Streams generated PDFs from MinIO for authorized downloads.
- **`application-service` (`application_db`):** Owns candidate personal data and `PHOTOGRAPH` files in MinIO, exposed to `admit-card-worker` via authenticated internal HTTP endpoints (`GET /internal/applications/:applicationId/admit-card-data` and `GET /internal/applications/:applicationId/photograph`).
- **`admit-card-worker`:** Stateless background worker with **no direct database access**. It claims jobs via `examination-service` APIs, fetches candidate profile/photo via `application-service` APIs, generates valid PDF+QR files using `pdfkit` + `qrcode`, uploads PDFs to MinIO (`admit-cards/<examId>/<applicationId>.pdf`), and commits completion metadata via `examination-service`.

---

## 2. Database Models & Outbox Events

- **`AdmitCardBatch`**: Tracks `examId`, `status` (`QUEUED`, `PROCESSING`, `COMPLETED`, `COMPLETED_WITH_FAILURES`, `FAILED`), `totalJobs`, `completedJobs`, `failedJobs`, timestamps.
- **`AdmitCardJob`**: Per-candidate job linked to `batchId` (`@@unique([batchId, applicationId])`), `status` (`PENDING`, `PROCESSING`, `COMPLETED`, `FAILED`), `attempts`, `maxAttempts`, `lockedByWorker`, `lastError`.
- **`AdmitCard`**: Logical generated admit card record with strict unique constraints:
  - `admitCardNumber` `@unique` (deterministic `AC-<referenceNumber>`)
  - `applicationId` `@unique`
  - `jobId` `@unique`
  - `objectKey` `@unique` (`admit-cards/<examId>/<applicationId>.pdf`)
  - `@@unique([candidateId, examId])`
- **Outbox Events (`parikshahub.events`):**
  - `AdmitCardGenerationRequested.v1` (enqueued atomically with `AdmitCardBatch` & `AdmitCardJob` creation)
  - `AdmitCardGenerated.v1` (enqueued atomically on job completion)
  - `AdmitCardGenerationFailed.v1` (enqueued atomically when retries are exhausted)

---

## 3. Idempotency & Worker Crash Recovery (Scenario 4)

1. **Prompt Batch Creation:** `POST /admit-cards/generate` creates one `AdmitCardBatch`, N `AdmitCardJob` rows, and N `OutboxEvent` rows inside one transaction and returns `202 Accepted` immediately. Repeat triggers while a batch is active return idempotently (`idempotentReplay: true`).
2. **Duplicate Delivery Protection:** When `admit-card-worker` calls `POST /internal/admit-cards/jobs/:jobId/claim`, `examination-service` locks the job `FOR UPDATE` and checks `AdmitCard` by `applicationId`. If already generated, `/claim` returns `alreadyCompleted: true` and the worker ACKs RabbitMQ without regenerating PDFs or writing duplicate MinIO files.
3. **Crash / `SIGKILL` Recovery:**
   - The worker consumes with `noAck: false` and `prefetch: 1`.
   - If killed mid-batch (`SIGKILL`), completed jobs remain committed in `AdmitCard` and ACKed in RabbitMQ; in-flight unacked messages are redelivered by RabbitMQ on channel drop, and the restarted worker also invokes `POST /internal/admit-cards/recover` on startup to re-enqueue any incomplete `PENDING`/`PROCESSING` jobs lacking an `AdmitCard`.
   - Deterministic `objectKey` (`admit-cards/<examId>/<applicationId>.pdf`) ensures partial pre-crash uploads are cleanly overwritten rather than creating orphan files.

---

## 4. API Endpoints

- `POST /admit-cards/generate` *(Admin `x-admin-secret`)* — Starts async generation batch for `ALLOCATED` candidates without an admit card.
- `GET /admit-cards/batches?examId=<uuid>` *(Admin `x-admin-secret`)* — Lists generation batches.
- `GET /admit-cards/batches/:batchId` *(Admin `x-admin-secret`)* — Batch progress and per-job status list.
- `POST /admit-cards/batches/:batchId/recover` *(Admin `x-admin-secret`)* — Triggers recovery sweep for incomplete jobs.
- `GET /admit-cards/failures?examId=<uuid>&batchId=<uuid>` *(Admin `x-admin-secret`)* — Lists failed/errored jobs.
- `GET /admit-cards/application/:applicationId` *(Candidate Bearer JWT or `x-admin-secret`)* — Candidate ownership guarded (`403` cross-candidate) generation status + metadata.
- `GET /admit-cards/application/:applicationId/download` *(Candidate Bearer JWT or `x-admin-secret`)* — Enforces ownership (`403` cross-candidate) and streams generated PDF from MinIO.

---

## 5. Verification & Scenario 4 Runner

```powershell
npm run test:all
npm run scenario:4
```
