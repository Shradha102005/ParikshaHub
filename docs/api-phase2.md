# ParikshaHub Phase 2 API & Lifecycle Reference

All candidate and application endpoints are served by **Application Service** (`http://localhost:3001` in local development).

Error responses use a consistent JSON format:

```json
{
  "error": "BAD_REQUEST | UNAUTHORIZED | FORBIDDEN | NOT_FOUND | CONFLICT | PAYLOAD_TOO_LARGE | STORAGE_ERROR | INTERNAL_SERVER_ERROR",
  "message": "Human-readable description",
  "details": [],
  "service": "application-service"
}
```

---

## 1. Authentication API

- **`POST /auth/register`**
  - Body: `{ email, password, mobile?, fullName? }` (`password` min 8 chars).
  - Normalizes `email` to lowercase, hashes password with **Argon2id**, prevents duplicate `email` or `mobile` (`409 Conflict`), and atomically creates `User` (`role: CANDIDATE`, `isActive: true`) and `CandidateProfile`.
  - Returns `201 Created` with `{ user, profile }` (`passwordHash` is never returned).

- **`POST /auth/login`**
  - Body: `{ email, password }`.
  - Verifies Argon2id hash (`401 Unauthorized` on mismatch) and checks `user.isActive` (`403 Forbidden` if inactive).
  - Returns `200 OK` with `{ accessToken, tokenType: "Bearer", expiresIn, user }` signed with HS256 JWT (`sub: user.id`, `role: user.role`).

- **`GET /auth/me`** *(Protected: `Bearer` token, role `CANDIDATE`)*
  - Returns `200 OK` with `{ user, profile }`.

---

## 2. Candidate Profile API

All routes require `Authorization: Bearer <token>` with `CANDIDATE` role.

- **`GET /candidates/me`**
  - Returns `{ account, profile }` for the authenticated candidate only, including residential `state` and `district` details when set.

- **`PATCH /candidates/me`**
  - Body (strict allow-list): `{ fullName, dateOfBirth (YYYY-MM-DD), gender?, address?, category?, stateId?, districtId? }`.
  - Rejects unknown or privileged fields (`role`, `id`, `userId`, `passwordHash`, `isActive`) with `400 Bad Request`.
  - Validates calendar date and age bounds (`14` to `100` years), and validates that `stateId` / `districtId` exist and that `districtId` belongs to `stateId`.

---

## 2B. Geography Master Data API (Read-Only)

- **`GET /locations/states`**
  - Returns active states (`{ states: [{ id, country, name, code, isActive }] }`, seeded with **Telangana**, India).
- **`GET /locations/states/:stateId/districts`**
  - Validates `stateId` UUID (`400` if invalid, `404` if not found) and returns `{ state, districts }` for all active districts in the state (all 33 districts of Telangana).
- **`GET /locations/districts`**
  - Optional `?stateId=<uuid>` query filter. Returns active districts (`{ districts }`) with parent `state` summary.

---

## 3. Recruitments API

- **`GET /recruitments`**
  - Lists `OPEN` and `CLOSED` recruitments (optional `?status=OPEN|CLOSED`). Never exposes `DRAFT` recruitments.
- **`GET /recruitments/:id`**
  - Returns recruitment details by UUID (`404` if missing or `DRAFT`).

---

## 4. Application Lifecycle API

All routes require `Authorization: Bearer <token>` with `CANDIDATE` role and enforce ownership (`application.candidate.userId === req.auth.userId`, otherwise `403 Forbidden`).

1. **Create Draft — `POST /applications`**
   - Body: `{ recruitmentId, disabilityStatus?, requiresScribe?, districtPreferences?: [{ districtId, preferenceRank }] }`.
   - Verifies recruitment is `OPEN`, validates any provided `districtId`s against active `District` records, and prevents duplicates for `(candidateId, recruitmentId)` (`409 Conflict`).
   - Creates `Application` with `status: DRAFT`, `referenceNumber: null`, `submittedAt: null`. Does not publish `ApplicationSubmitted.v1`.

2. **Retrieve Applications — `GET /applications` & `GET /applications/:id`**
   - `GET /applications`: Lists only the authenticated candidate's applications.
   - `GET /applications/:id`: Returns one owned application with `recruitment`, `districtPreferences`, `documents`, and `candidate`.

3. **Update Draft — `PATCH /applications/:id`**
   - Body: `{ disabilityStatus?, requiresScribe?, districtPreferences?: [{ districtId, preferenceRank }] }`.
   - Rejects edits to `SUBMITTED` applications (`409 Conflict`).
   - Validates district preferences: max 3 items, ranks in `{1, 2, 3}`, no duplicate ranks, no duplicate `districtId`, and each `districtId` must exist and be active in `District`.

4. **Submit Application — `POST /applications/:id/submit`**
   - Inside a single `prisma.$transaction` with `SELECT ... FOR UPDATE` row lock:
     - Verifies ownership (`403`), `DRAFT` status (`409`), `OPEN` recruitment (`400`), and server time within `[applicationStartDate, applicationEndDate]` (`400`).
     - Verifies `candidate.fullName` and `candidate.dateOfBirth` are populated (`400`).
     - Verifies all 3 district preferences (ranks `1, 2, 3`) reference valid active `districtId`s (`400`).
     - Verifies required documents (`PHOTOGRAPH`, `IDENTITY_PROOF`) are uploaded (`400`).
     - Generates unique human-readable reference number (`PH-YYYY-000001` via PostgreSQL sequence `application_ref_seq`).
     - Updates `status` to `SUBMITTED`, records server `submittedAt`, and inserts an `OutboxEvent` (`ApplicationSubmitted.v1`, status `PENDING`) in the **same PostgreSQL transaction**.

---

## 5. Document Upload & Download Process (MinIO)

- **`POST /applications/:id/documents`** *(Protected, `multipart/form-data` with fields `documentType` and `file`)*
  - Allowed `documentType`: `PHOTOGRAPH`, `IDENTITY_PROOF`, `CATEGORY_CERTIFICATE`, `DISABILITY_CERTIFICATE`.
  - Rejects uploads to non-owned (`403`) or `SUBMITTED` (`409`) applications.
  - MIME & size rules:
    - `PHOTOGRAPH`: `image/jpeg`, `image/png` (max `2 MB`).
    - Other documents: `application/pdf`, `image/jpeg`, `image/png` (max `5 MB`).
    - Unsupported MIME returns `400`; oversized files return `413`.
  - Generates safe UUID-based object key: `applications/<applicationId>/<documentType>/<uuid>.<ext>`.
  - Uploads object to MinIO **before** persisting `ApplicationDocument` in PostgreSQL; cleans up on DB failure and prevents orphan metadata if MinIO upload fails.

- **`GET /applications/:id/documents`** *(Protected)*
  - Lists document metadata for an owned application.

- **`GET /documents/:id/download`** *(Protected)*
  - Verifies candidate ownership (`403` if another candidate's document) and streams the file directly from MinIO.

---

## 6. Transactional Outbox & `ApplicationSubmitted.v1`

- `OutboxPublisher` ([services/application-service/src/outbox/publisher.ts](../services/application-service/src/outbox/publisher.ts)) polls `OutboxEvent` rows with `status = 'PENDING'` inside a PostgreSQL transaction using:
  ```sql
  SELECT id, "aggregateId", "eventType", payload, "createdAt"
  FROM "OutboxEvent"
  WHERE status = 'PENDING'
  ORDER BY "createdAt" ASC
  LIMIT 1
  FOR UPDATE SKIP LOCKED
  ```
- Each locked event is validated as a standard `EventEnvelope` (`ApplicationSubmitted.v1` with `applicationId`, `candidateId`, `examId` = `recruitmentId`, `submittedAt`) and published via `RabbitMQClient.publish` (persistent message + publisher confirm).
- Only after broker confirmation is the row updated to `status = 'PUBLISHED'` and `publishedAt = NOW()`. If publishing fails, the transaction rolls back and the row stays `PENDING` for retry.
- `ApplicationService` graceful shutdown awaits the active outbox cycle before closing RabbitMQ and Prisma.
- The Phase 1 verification endpoint `POST /events/application-submitted` remains intact for messaging smoke checks and is separate from the transactional candidate submission workflow.
