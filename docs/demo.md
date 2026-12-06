# ParikshaHub Evaluator Demo & Verification Guide

## 1. Fresh-Clone, One-Command Startup

From a clean clone of the repository:

```powershell
docker compose up -d --build
```

- Every configuration value has safe local development defaults in [compose.yaml](file:///d:/ParikshaHub/compose.yaml), so `docker compose up -d --build` works immediately (and you may optionally copy [.env.example](file:///d:/ParikshaHub/.env.example) to `.env` to add Razorpay Test Mode keys or override ports/secrets).
- All 10 containers start and become healthy automatically:
  - Infrastructure: `postgres` (with `application_db`, `examination_db`, `evaluation_db`), `redis`, `rabbitmq`, `minio`
  - Backend Services: `application-service` (`3001`, auto-runs `prisma migrate deploy` + idempotent `prisma:seed`), `examination-service` (`3002`, auto-runs `prisma migrate deploy`), `evaluation-service` (`3003`, auto-runs `prisma migrate deploy`)
  - Background Workers: `admit-card-worker` (`3011`), `scoring-worker` (`3012`)
  - Frontend Portal: `frontend` (`http://localhost:5173`)

Default seeded credentials / admin header:
- Admin Secret (`x-admin-secret`): `change_me_payment_admin_secret`
- Seeded Open Recruitment: **Combined State Civil & Technical Services Examination 2026** (`11111111-1111-4111-8111-111111111101`) with 3 Job Posts (`POST-ASO-2026`, `POST-JTO-2026`, `POST-RI-RES-2026`) and 33 Telangana districts.

## 2. Candidate End-to-End Walkthrough (`http://localhost:5173`)

1. Open `http://localhost:5173/register` and create a candidate account, then update profile DOB/Category/Gender/District at `/profile`.
2. Open `/recruitments` -> select **Combined State Civil & Technical Services Examination 2026** -> view active Job Posts and click **Start Draft Application**.
3. On `/applications/:id/edit`, select **3 Telangana examination districts**, accessibility flags, and **Eligible Job Posts** filtered to your profile.
4. Upload Photograph (`JPEG/PNG`) & Identity Proof (`PDF`) on `/applications/:id/documents`, review & click **Submit Final Application** on `/applications/:id/review`.
5. Complete fee payment on `/applications/:id` using the Payment Simulator (**Simulate Success**) or Razorpay Checkout.
6. Visit `/admin/admit-cards` (`Admin Ops`), enter `x-admin-secret`, add Telangana Examination Centres, save Exam Schedule, click **Trigger Centre Allocation** (or **Run Auto-Allocation Tick**), and **Trigger Admit Card Generation**.
7. Back on `/applications/:id` or `/dashboard`, download your generated Admit Card PDF (`QR` code + candidate photo + centre address).
8. Visit `/admin/evaluation`, register a Scanning Hub, upload an OMR PNG sheet & Key, trigger scoring + normalisation + publish results, and view your published scorecard back on `/applications/:id`.

## 3. Repeatable Scenarios & Benchmarks

```powershell
# Mandatory Scenarios (isolated synthetic test data, repeatable back-to-back)
npm run scenario:1
npm run scenario:2
npm run scenario:4
npm run scenario:7
npm run scenario:10

# Complete Unit + Integration Test Suite
npm run test:all

# Scaled Benchmarks (Scanning Ingestion, Scoring+Rescoring, Result Lookup)
npm run load:scanning
npm run load:scoring
npm run load:results
```

## 4. Scanning Hub Simulator Walkthrough & Failure Scenarios

The standalone simulator ([scripts/scanning-hub-simulator.ts](file:///d:/ParikshaHub/scripts/scanning-hub-simulator.ts)) behaves as an external district scanning hub communicating strictly over `evaluation-service` HTTP endpoints using a provisioned `Hub <apiKey>` (never accessing databases directly and never logging/emitting plaintext keys).

### Hub Provisioning & External Authentication

1. Register a hub with `x-admin-secret`:
   ```powershell
   $hub = Invoke-RestMethod -Method Post -Uri "http://localhost:3003/scanning/hubs" `
     -Headers @{ "x-admin-secret" = "change_me_payment_admin_secret"; "Content-Type" = "application/json" } `
     -Body '{"hubCode":"HUB-DEMO-01","hubName":"Hyderabad Demo Hub","districtName":"Hyderabad"}'
   $HUB_KEY = $hub.apiKey
   ```
2. Run against that provisioned hub & exam (`Authorization: Hub $HUB_KEY`):
   ```powershell
   npm run simulate:scanning -- "--hub-code" "HUB-DEMO-01" "--hub-api-key" "$HUB_KEY" "--exam-id" "<EXAM_UUID>" "--references" "PH-2026-0001,PH-2026-0002,PH-2026-0003"
   ```

*(Or omit `--hub-api-key` / pass `--demo` to auto-provision an isolated `isTestData: true` exam, allocated candidates, and temporary hub key automatically.)*

### Failure-Injection Modes & Defaults

Default options: `--shift-code SHIFT-1`, `--batches 1`, `--sheets 3`, `--chunk-size 32768`, `--max-retries 3`, `--base-backoff-ms 40`, `--failure-mode 503`, `--seed 20261206`.

- **Normal OMR Upload:**
  ```powershell
  npm run simulate:scanning
  ```
- **Interrupted Chunked Upload & Resume** (stops after 1 chunk, verifies `/chunked/init` missing chunks only, resumes without duplicate chunks):
  ```powershell
  npm run simulate:scanning -- "--demo" "--interrupt-after-chunk" "1"
  ```
- **Poor Network & Exponential-Backoff Retries** (`503 | timeout | connection | mixed`, retries up to `--max-retries`):
  ```powershell
  npm run simulate:scanning -- "--demo" "--latency-ms" "25" "--fail-count" "2" "--failure-mode" "mixed" "--max-retries" "3"
  ```
- **Duplicate Batch Protection** (resubmits batch creation & completion with identical `idempotencyKey`):
  ```powershell
  npm run simulate:scanning -- "--demo" "--duplicate-batches" "1"
  ```
- **Unreadable / Ambiguous & Corrupted PNG Sheets** (routes multi-marked/smudged/missing-fiducial raster PNGs to `MANUAL_REVIEW_REQUIRED` and malformed PNG bytes to `FAILED`, while readable sheets continue ingesting):
  ```powershell
  npm run simulate:scanning -- "--demo" "--unreadable" "2" "--corrupt" "1"
  ```
- **Combined Mixed-Failure Scenario:**
  ```powershell
  npm run simulate:scanning:mixed
  ```

### Expected Output & Inspecting Backend Records

The simulator outputs a structured JSON report showing `successfulUploads`, `failedUploads`, `interruptedResumedCount`, `duplicateBatchesBlocked`, `networkFailuresInjected`, `totalRetriesPerformed`, per-sheet `outcome` & `backendIngestionStatus`, and `backendCounts` (`ingestedSheets`, `manualReviewSheets`, `failedSheets`).

Inspect resulting backend state via API:
- **Batch & per-sheet status:** `GET http://localhost:3003/scanning/batches/<BATCH_ID>?includeSheets=true` (`Authorization: Hub <apiKey>` or `x-admin-secret`)
- **Manual review queue:** `GET http://localhost:3003/scanning/sheets?examId=<EXAM_ID>&ingestionStatus=MANUAL_REVIEW_REQUIRED` (`x-admin-secret`)
- **Operator resolution:** `POST http://localhost:3003/scanning/sheets/<SHEET_ID>/manual-review` (`x-admin-secret`) or via `/admin/evaluation` UI
- **PostgreSQL inspection (`evaluation_db`):** tables `"ScanBatch"`, `"ScanUploadSheet"`, `"ScanSheetChunk"`, `"AnswerSheet"`

## 5. Independent Worker Restart & Crash Recovery Check

```powershell
docker compose restart admit-card-worker scoring-worker
docker compose ps
```

`Scenario 4` additionally validates abrupt mid-batch `SIGKILL` of `parikshahub-admit-card-worker` and automatic recovery of remaining jobs without duplicates; `load:scoring` validates mid-run `scoring-worker` restart recovery during active rescoring with `0` inconsistent reads.
