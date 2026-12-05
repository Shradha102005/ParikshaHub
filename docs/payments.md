# ParikshaHub Payment Management (Block 1)

All payment domain records, webhooks, fee waivers, and the development payment gateway simulator live inside **Application Service** (`services/application-service`, port `3001`), backed by `application_db`.

---

## 1. Payment Lifecycle & State Machine

Examination fee is fixed at **₹500 (`50000` paise, `INR`)** unless waived (`0` paise).

```text
  [CREATED] ---> [PENDING] ---> [SUCCESS]  (terminal for charges; never downgraded)
                     |
                     +--------> [FAILED]   (candidate may initiate a fresh retry)
                     |
                     +--------> [RECONCILIATION_REQUIRED] ---> [SUCCESS | FAILED]
                     
  [CREATED / PENDING / RECONCILIATION_REQUIRED] ---> [WAIVED]  (on approved FeeWaiver)
```

### Transition Rules
- **`CREATED -> PENDING`:** Recorded atomically inside `initiatePayment` with an initial `PaymentAttempt` (`PENDING`) and `PaymentInitiated.v1` outbox event.
- **`PENDING -> SUCCESS`:** Confirmed when a signed `SUCCESS` callback agrees with the simulator's authoritative status (or when `GET /applications/:applicationId/payment?refresh=true` reconciles `SUCCESS`). Sets `paidAt` and emits `PaymentSucceeded.v1`.
- **`PENDING -> FAILED`:** Confirmed when a `FAILED` callback agrees with authoritative status; emits `PaymentFailed.v1`. Candidate may retry with a new payment attempt.
- **`PENDING -> RECONCILIATION_REQUIRED`:** Triggered when callback status and authoritative gateway status disagree (e.g., callback says `FAILED` while status query says `SUCCESS`), or when a late `SUCCESS` arrives on a `FAILED` payment. Emits `PaymentReconciliationRequired.v1`.
- **No Downgrade Rule:** Once a `Payment` reaches `SUCCESS` or `WAIVED`, a subsequent `FAILED` callback is recorded in `PaymentCallbackEvent` with `processingStatus = REJECTED_DOWNGRADE` and never downgrades the payment.

---

## 2. Idempotency & Duplicate Payment Protection

Multi-layered protection guarantees at-most-one charge per application despite network retries, timeouts, delayed callbacks, or concurrent deliveries:

1. **PostgreSQL Partial Unique Indexes ([migration.sql](../services/application-service/prisma/migrations/20261205170000_payment_management/migration.sql)):**
   - `Payment_one_settled_per_application_idx`: unique `(applicationId)` where `status IN ('SUCCESS', 'WAIVED')`.
   - `Payment_one_active_per_application_idx`: unique `(applicationId)` where `status IN ('CREATED', 'PENDING', 'RECONCILIATION_REQUIRED')`.
   - `Payment_paidAt_check`: enforces `paidAt IS NOT NULL` iff `status IN ('SUCCESS', 'WAIVED')`.
2. **Unique Keys:** `Payment.idempotencyKey`, `Payment.gatewayOrderId`, `PaymentCallbackEvent.gatewayEventId`, and `FeeWaiver.applicationId` are all `@unique`.
3. **Row-Level Locking:** `initiatePayment`, `processGatewayCallback`, `reconcileWithAuthoritativeStatus`, and `approveFeeWaiver` lock the target `Application` or `Payment` row (`SELECT ... FOR UPDATE`) inside `prisma.$transaction`.
4. **Repeated Initiation:** Calling `POST /applications/:applicationId/payments` repeatedly with the same `idempotencyKey` (or while an active payment is in flight) safely returns the existing `Payment` (`200 OK`) without creating a second charge.
5. **Duplicate & Late Callbacks:**
   - Exact duplicate `gatewayEventId`s are detected before state transition and ignored (`DUPLICATE_IGNORED`), returning `200 OK` without emitting duplicate outbox events.
   - Late `SUCCESS` callbacks arriving after settlement with a new `gatewayEventId` (e.g., 1 hour late) are logged in `PaymentCallbackEvent` as `LATE_AFTER_SUCCESS` without creating a second payment or `PaymentSucceeded.v1` event.

---

## 3. Gateway Timeout & Status-Query Reconciliation

- When the gateway times out (`POST /simulator/payments/:paymentId/timeout`), a `TIMEOUT` `PaymentAttempt` is recorded and the `Payment` remains `PENDING`. The frontend advises the candidate that confirmation is pending and provides a **Refresh Payment Status** action (`GET /applications/:applicationId/payment?refresh=true`).
- On callback arrival (`POST /payments/webhooks/gateway`), the service validates the HMAC-SHA256 `x-webhook-signature` (`PAYMENT_WEBHOOK_SECRET`), verifies `amount`, `currency`, and `gatewayOrderId` against the stored `Payment` record, and cross-checks the simulator's authoritative status (`queryGatewayStatus`). If they conflict, the payment enters `RECONCILIATION_REQUIRED` rather than blindly overwriting state.

---

## 4. Fee Waiver

- `POST /applications/:applicationId/fee-waiver` (protected by `x-admin-secret` matching `PAYMENT_ADMIN_SECRET`) records a `FeeWaiver` (`ELIGIBLE` + `reason`), creates or updates the application's `Payment` to `WAIVED` (`amount: 0`, `paidAt`), emits `PaymentWaived.v1`, and blocks subsequent gateway payment initiation (`409 Conflict`).
- **Limitation:** Production fee waiver eligibility would require an authorized admin portal/RBAC workflow and document verification rather than a shared development admin secret header.

---

## 5. Payment Events (Transactional Outbox + RabbitMQ)

All payment events are written to `OutboxEvent` inside the same database transaction as the `Payment` state update and published asynchronously by `OutboxPublisher`:
- `PaymentInitiated.v1`
- `PaymentSucceeded.v1`
- `PaymentFailed.v1`
- `PaymentWaived.v1`
- `PaymentReconciliationRequired.v1`

`examination-service` records consumed `eventId`s in `ProcessedEvent` (`examination_db`) to handle duplicate deliveries idempotently.

---

## 5B. Razorpay Test Mode Integration

When `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` are configured in `.env`, `application-service` automatically integrates with Razorpay Test Mode:

1. **Order Creation (`POST /applications/:applicationId/payments`):**
   - Calls `POST https://api.razorpay.com/v1/orders` for `50000` paise (`INR`) and stores `provider = 'RAZORPAY'`, `razorpayOrderId` (and `gatewayOrderId`) separately from internal `Payment.id`.
   - Returns public checkout options (`keyId`, `orderId`, `amount`, `currency`) to the frontend; **`RAZORPAY_KEY_SECRET` is never exposed to the frontend**.
2. **Checkout Signature Verification (`POST /applications/:applicationId/payments/verify`):**
   - After Razorpay Checkout returns `{ razorpay_order_id, razorpay_payment_id, razorpay_signature }`, the backend verifies `HMAC-SHA256(orderId + "|" + paymentId, RAZORPAY_KEY_SECRET)` using `crypto.timingSafeEqual` and fetches authoritative payment status via `GET /v1/payments/:id` before marking `SUCCESS`.
3. **Razorpay Webhooks (`POST /payments/webhooks/razorpay`):**
   - Verifies raw-body `x-razorpay-signature` (`RAZORPAY_WEBHOOK_SECRET` fallback `PAYMENT_WEBHOOK_SECRET`), records `PaymentCallbackEvent` by `gatewayEventId` to ignore duplicates, validates stored amount/currency, never downgrades `SUCCESS`, and marks `Payment` idempotently.
4. **Reconciliation (`GET /applications/:applicationId/payment?refresh=true`):**
   - Queries Razorpay's `GET /v1/orders/:id` and `GET /v1/orders/:id/payments` APIs when `PENDING` or `RECONCILIATION_REQUIRED` (unless an explicit dev/test simulator override is active for that `paymentId`).

---

## 6. Payment Gateway Simulator & Scenario 1 Runner

The simulator is enabled **only** when `NODE_ENV` is `development` or `test` (returns `404` when `NODE_ENV=production`).

Simulator routes:
- `POST /simulator/payments/:paymentId/success`
- `POST /simulator/payments/:paymentId/failure`
- `POST /simulator/payments/:paymentId/timeout`
- `POST /simulator/payments/:paymentId/duplicate-callback`
- `GET /simulator/payments/:paymentId/status`

Run Mandatory Scenario 1 against the live stack (`http://localhost:3001`):

```powershell
npm run scenario:1
```

---

## 7. Known Limitations

- Simulator state is held in-process in `PaymentGatewaySimulator` (rebuilding/restarting `application-service` resets injected simulator overrides, while PostgreSQL `Payment`, `PaymentAttempt`, `PaymentCallbackEvent`, and `FeeWaiver` records persist).
- `PAYMENT_ADMIN_SECRET` is a development/test guard for fee waiver approval until a full staff administration role system is introduced.
- Refunds, chargebacks, and multi-currency support are outside Block 1 scope.
