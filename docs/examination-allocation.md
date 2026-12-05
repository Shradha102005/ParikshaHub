# ParikshaHub Examination Centre Management, Lifecycle & Deterministic Candidate Allocation (Block 2)

All examination centre records, optional exam day/shift schedules, lifecycle states, batch execution history, centre cancellation audit records, synced submitted application snapshots, and candidate allocations live inside **Examination Service** (`services/examination-service`, port `3002`), backed by `examination_db`.

---

## 1. Architecture & Database Boundaries

- **Strict Database Isolation:** `examination-service` never queries `application_db`. It receives candidate application and payment updates via:
  1. **Asynchronous RabbitMQ Events:**
     - `ApplicationSubmitted.v1` -> `examination-service.application-submitted` queue -> idempotent `ProcessedEvent` deduplication + `SubmittedApplication` upsert.
     - `PaymentInitiated.v1`, `PaymentSucceeded.v1`, `PaymentFailed.v1`, `PaymentWaived.v1` -> `examination-service.payment-events` queue -> idempotent `ProcessedEvent` deduplication + `SubmittedApplication` payment/waiver settlement tracking (with no-downgrade protection).
  2. **Service API Sync & Master Validation:** `examination-service` validates Telangana district IDs against `GET /locations/districts` on `application-service`, and `POST /allocations/run` synchronizes `SUBMITTED` applications + settlement state via `GET /internal/applications/submitted`.

---

## 2. Admin-Controlled Allocation Lifecycle

Candidate registration, application submission, payment settlement, dashboard loading, and candidate status refresh **never** trigger centre allocation automatically.

Examination lifecycle states (`ExaminationAllocationState.lifecycleStatus`):
- `NOT_STARTED` — Default state. Submitted applications remain `PENDING`.
- `RUNNING` — Active batch lock; concurrent batch requests for the same examination are rejected (`409 Conflict`).
- `COMPLETED` — Initial or supplemental batch completed cleanly. If new applications arrive after `COMPLETED`, existing assignments are preserved and newly submitted candidates remain `PENDING` (surfaced via `adminActionNeeded: true` and `GET /allocations/pending`).
- `REALLOCATION_REQUIRED` — Triggered when an allocated examination centre is cancelled; only affected candidates are flagged for targeted reallocation while unaffected centres stay untouched.

Every execution records an `AllocationBatch` (`INITIAL` | `SUPPLEMENTAL` | `REALLOCATION`, status `RUNNING` | `COMPLETED` | `FAILED`, timestamps, and counts). On failure, transactions roll back cleanly, previously committed allocations are preserved, a `FAILED` batch record is persisted with `errorMessage`, and the administrator can retry safely.

---

## 3. Payment Eligibility Policy

- `examination-service` tracks `paymentStatus` and `paymentSettled` (`true` for `PaymentSucceeded.v1` or `PaymentWaived.v1`) on each `SubmittedApplication`.
- Allocation supports an explicit per-exam / environment policy (`requirePaymentSettlement`, configured via `ALLOCATION_REQUIRE_PAYMENT` defaulting to `false`, or per exam on `PUT /examinations/:examId/schedule` and `POST /allocations/run`):
  - When `requirePaymentSettlement` is `false`, all `SUBMITTED` applications are eligible (`paymentSettled` is still tracked and reported in admin summaries).
  - When `requirePaymentSettlement` is `true`, only `SUBMITTED` applications with `paymentSettled === true` (`SUCCESS` or `WAIVED`) are eligible; unpaid candidates remain `PENDING` until payment or fee waiver settles.

---

## 4. Examination Centre Management & Schedule APIs

- **`POST /centres`** *(Protected: `x-admin-secret`)* — Creates centre after validating `districtId` against active Telangana master districts (`TG`) and enforcing unique uppercase `centreCode`.
- **`PATCH /centres/:id`** *(Protected: `x-admin-secret`)* — Locks the centre row with `SELECT ... FOR UPDATE`, re-validates Telangana district if updated, and prevents shrinking `totalSeatCapacity` below already allocated seats (`409 Conflict`).
- **`POST /centres/:id/cancel`** & **`POST /allocations/centres/:centreId/cancel`** *(Protected: `x-admin-secret`)* — Cancels centre (`isActive = false`) for `{ examId, reason? }`, marks **only** `ALLOCATED` candidates at that centre as `REALLOCATION_REQUIRED` (saving `previousCentreId`), records `CancelledExamCentre` + `AllocationHistory` (`CANCELLED_FOR_REALLOCATION`), transitions exam lifecycle to `REALLOCATION_REQUIRED`, and leaves candidates in other centres untouched.
- **`GET /centres` & `GET /centres/:id`** — Lists/filters by `?districtId=`, `?isActive=`, `?examId=` with live `allocatedSeats` and `availableCapacity`.
- **`PUT /examinations/:examId/schedule`** *(Protected: `x-admin-secret`)* & **`GET /examinations/:examId/schedule`** — Configures optional `{ examDate, shift, requirePaymentSettlement }`.

---

## 5. Deterministic Allocation & Targeted Reallocation APIs

Executed inside a serialized PostgreSQL transaction (`pg_advisory_xact_lock` + deterministic `ORDER BY ... FOR UPDATE` locks on `ExaminationCentre`, `SubmittedApplication`, and `CandidateAllocation`):

1. **Deterministic Priority Queue:** `submittedAt ASC`, tie-broken by `applicationId ASC`.
2. **Preference & Centre Selection Order:** Iterates `districtPreferences` ranks `1 -> 2 -> 3`; checks `isActive = true` centres ordered by `(centreCode ASC, id ASC)`.
3. **Accessibility Enforcement:** `disabilityStatus` requires `wheelchairAccess || groundFloorAvailable`; `requiresScribe` requires `scribeRoomSupport`.
4. **Day/Shift Capacity Isolation:** Tracks occupied seats per `(centreId, sessionKey)` when configured or `(centreId, examId)` when `DEFAULT`.

### Admin & Candidate Allocation Endpoints (`/allocations`)

- `POST /allocations/run` *(Admin `x-admin-secret`)* — Initiates initial (`INITIAL`) or supplemental (`SUPPLEMENTAL`) allocation batch for eligible `PENDING` candidates.
- `POST /allocations/reallocate` *(Admin `x-admin-secret`)* — Runs a targeted `REALLOCATION` batch for `REALLOCATION_REQUIRED` candidates only, respecting replacement centre capacities, original preferences, accessibility rules, and idempotency without disturbing unaffected allocations; appends `REALLOCATED` / `UNALLOCATED` rows to `AllocationHistory`.
- `GET /allocations/lifecycle?examId=<uuid>` *(Admin `x-admin-secret`)* — Returns lifecycle state, pending/reallocation flags, and `AllocationBatch` execution history.
- `GET /allocations/summary?examId=<uuid>` *(Admin `x-admin-secret`)* — Returns counts (`totalSubmitted`, `totalEligible`, `allocatedCount`, `unallocatedCount`, `pendingCount`, `pendingAwaitingPaymentCount`, `reallocationRequiredCount`), cancelled centres, and batch history.
- `GET /allocations/pending?examId=<uuid>` *(Admin `x-admin-secret`)* — Lists submitted candidates awaiting allocation.
- `GET /allocations/history?examId=<uuid>&applicationId=<uuid>` *(Admin `x-admin-secret`)* — Returns `AllocationHistory` trail (`previousCentreId`, `newCentreId`, `action`, `reason`, timestamps).
- `GET /allocations` *(Admin `x-admin-secret`)* — Filters allocations (`?examId=&status=ALLOCATED|UNALLOCATED|REALLOCATION_REQUIRED`).
- `GET /allocations/me` *(Candidate Bearer JWT)* — Read-only list of authenticated candidate's own allocations.
- `GET /allocations/application/:applicationId` *(Candidate Bearer JWT or `x-admin-secret`)* — Enforces ownership (`403` cross-candidate) and returns read-only status (`PENDING` | `ALLOCATED` | `UNALLOCATED`).

---

## 6. Verification & Scenario 2 Runner

```powershell
npm run test:all
npm run scenario:2
```

---

## 7. Known Limitations

- Administrative centre, schedule, lifecycle, and reallocation actions authenticate using `EXAMINATION_ADMIN_SECRET` / `PAYMENT_ADMIN_SECRET` (`x-admin-secret`) rather than an admin UI portal or multi-role RBAC system.
- Admit-card regeneration and candidate notification dispatch after reallocation are reserved for the downstream worker workflow (`admit-card-worker`).
