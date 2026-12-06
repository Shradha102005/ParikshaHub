# ParikshaHub Solution Design

## End-to-End Architecture & Workflows

ParikshaHub implements a complete distributed public recruitment and examination lifecycle across three isolated microservices (`application-service`, `examination-service`, `evaluation-service`), two standalone RabbitMQ workers (`admit-card-worker`, `scoring-worker`), and a React + Vite TypeScript candidate & admin frontend.

### 1. Application, Geography & Job-Post Eligibility (`application-service`)
- **Single Recruitment & Eligible Job Posts:** Candidates browse open non-test recruitments (`Recruitment`, `isTestData: false`) containing multiple `JobPost` definitions (`postCode`, `postName`, `departmentName`, `minAge`, `maxAge`, `allowedCategories`, `allowedGenders`).
- `GET /recruitments/:id/eligible-posts` filters posts strictly against candidate profile age, category, and gender. Both draft saves (`POST /applications`, `PATCH /applications/:id`) and final submission (`POST /applications/:id/submit`) reject duplicate or ineligible posts and persist selections in `ApplicationJobPost`.
- **Documents & Photo Updates:** Candidate photographs and identity proofs are stored in MinIO. Post-submission `POST /applications/:id/photo-update` updates the stored photograph and publishes `CandidatePhotoUpdated.v1` so any existing admit card is invalidated and regenerated cleanly.

### 2. Payments & Fee Waivers (`application-service`)
- **Razorpay Test Mode & Simulator:** Backend-only HMAC-SHA256 verification for Checkout & `/payments/webhooks/razorpay` raw-body webhooks, idempotency keys, outbox publishing, and preserved development simulator endpoints.
- **Notification Hook:** Payment settlement (`SUCCESS` / `WAIVED`) triggers idempotent simulated SMS notifications recorded in `NotificationSimulationLog`.

### 3. Examination Centre Allocation & Auto-Scheduler (`examination-service`)
- **Deterministic Allocation:** Orders eligible applications strictly by `(submittedAt ASC, applicationId ASC)`, attempts districts by preference rank `1 -> 2 -> 3`, checks seat capacity, and validates PwBD (`wheelchairAccess || groundFloorAvailable`) and Scribe (`requiresScribe => scribeRoomSupport`).
- **Configurable Payment Gate:** Controlled via `ALLOCATION_REQUIRE_PAYMENT` (default `false` in `.env` and `compose.yaml` to preserve scenarios without payment; set `true` to enforce fee settlement).
- **Deadline Scheduler (`AllocationDeadlineScheduler`):** Polls due `applicationDeadline` exams, takes a PostgreSQL advisory lock (`pg_advisory_xact_lock`), records `autoAllocationScheduledAt`, and emits at most one `examination.allocation.requested.v1` outbox event consumed idempotently by `examination-service`.

### 4. Admit Card Lifecycle & Priority Replacement (`examination-service` & `admit-card-worker`)
- **QR Verification (`POST /admit-cards/verify`):** Public QR/card verifier returning `VALID` or `INVALIDATED` when a centre is cancelled, reallocated, replaced (`-R2`), or a photograph is updated.
- **Priority Queue Replacement:** Reallocation and photo updates queue `REPLACEMENT` batches with `priority: 9` published over `admit-card.replacement.requested.v1` to `admit-card-worker.jobs.priority`, preserving full `AllocationHistory` and generating crash-recoverable PDF+QR documents in MinIO.

### 5. Genuine Raster OMR Processing, Rescoring & Merit Handoff (`evaluation-service` & `scoring-worker`)
- **Raster OMR Pipeline (`omr-raster-homography-v2`):** Processes PNG scans directly from MinIO via `pngjs` (3×3 Gaussian smoothing, Otsu thresholding, 4-corner fiducial localization, 8×8 planar homography rectification, 32-bit header check, and annular bubble ROI confidence thresholding) while preserving `PARIKSHA_OMR_V1` compatibility. Ambiguous/multi-marked/smudged/missing-fiducial sheets route to `MANUAL_REVIEW_REQUIRED`.
- **Immutable Results & Department Handoff:** Answer key revisions trigger versioned rescoring; normalisation produces immutable `ExamResultVersion` + `CandidateResultSnapshot` revisions. Both `NotificationSimulatorService` and `DepartmentSimulatorService` support configurable 503 failure injection, delivery logging, idempotent deduplication, and retries carrying `selectedJobPosts`.
