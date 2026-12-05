-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('CREATED', 'PENDING', 'SUCCESS', 'FAILED', 'RECONCILIATION_REQUIRED', 'WAIVED');

-- CreateEnum
CREATE TYPE "PaymentAttemptStatus" AS ENUM ('INITIATED', 'PENDING', 'SUCCESS', 'FAILED', 'TIMEOUT');

-- CreateEnum
CREATE TYPE "CallbackProcessingStatus" AS ENUM ('RECEIVED', 'PROCESSED', 'DUPLICATE_IGNORED', 'CONFLICT_RECONCILIATION', 'REJECTED_DOWNGRADE', 'LATE_AFTER_SUCCESS', 'FAILED');

-- CreateTable
CREATE TABLE "Payment" (
    "id" UUID NOT NULL,
    "applicationId" UUID NOT NULL,
    "candidateId" UUID NOT NULL,
    "amount" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "status" "PaymentStatus" NOT NULL DEFAULT 'CREATED',
    "gatewayOrderId" TEXT NOT NULL,
    "gatewayPaymentId" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "reconciliationNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "paidAt" TIMESTAMP(3),

    CONSTRAINT "Payment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentAttempt" (
    "id" UUID NOT NULL,
    "paymentId" UUID NOT NULL,
    "gatewayReference" TEXT NOT NULL,
    "attemptNumber" INTEGER NOT NULL,
    "status" "PaymentAttemptStatus" NOT NULL,
    "failureReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PaymentAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentCallbackEvent" (
    "id" UUID NOT NULL,
    "gatewayEventId" TEXT NOT NULL,
    "gatewayPaymentId" TEXT,
    "paymentId" UUID NOT NULL,
    "receivedStatus" TEXT NOT NULL,
    "processedAt" TIMESTAMP(3),
    "processingStatus" "CallbackProcessingStatus" NOT NULL DEFAULT 'RECEIVED',
    "payloadHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentCallbackEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FeeWaiver" (
    "id" UUID NOT NULL,
    "applicationId" UUID NOT NULL,
    "candidateId" UUID NOT NULL,
    "eligibilityStatus" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "approvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FeeWaiver_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Payment_gatewayOrderId_key" ON "Payment"("gatewayOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "Payment_idempotencyKey_key" ON "Payment"("idempotencyKey");

-- CreateIndex
CREATE INDEX "Payment_applicationId_idx" ON "Payment"("applicationId");

-- CreateIndex
CREATE INDEX "Payment_candidateId_idx" ON "Payment"("candidateId");

-- CreateIndex
CREATE INDEX "Payment_status_idx" ON "Payment"("status");

-- CreateIndex
CREATE INDEX "PaymentAttempt_paymentId_idx" ON "PaymentAttempt"("paymentId");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentAttempt_paymentId_attemptNumber_key" ON "PaymentAttempt"("paymentId", "attemptNumber");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentCallbackEvent_gatewayEventId_key" ON "PaymentCallbackEvent"("gatewayEventId");

-- CreateIndex
CREATE INDEX "PaymentCallbackEvent_paymentId_idx" ON "PaymentCallbackEvent"("paymentId");

-- CreateIndex
CREATE UNIQUE INDEX "FeeWaiver_applicationId_key" ON "FeeWaiver"("applicationId");

-- CreateIndex
CREATE INDEX "FeeWaiver_candidateId_idx" ON "FeeWaiver"("candidateId");

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_candidateId_fkey" FOREIGN KEY ("candidateId") REFERENCES "CandidateProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentAttempt" ADD CONSTRAINT "PaymentAttempt_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentCallbackEvent" ADD CONSTRAINT "PaymentCallbackEvent_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FeeWaiver" ADD CONSTRAINT "FeeWaiver_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FeeWaiver" ADD CONSTRAINT "FeeWaiver_candidateId_fkey" FOREIGN KEY ("candidateId") REFERENCES "CandidateProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Database-level idempotency & duplicate-charge prevention constraints:
-- 1. At most one settled (SUCCESS or WAIVED) payment per application.
CREATE UNIQUE INDEX "Payment_one_settled_per_application_idx"
ON "Payment" ("applicationId")
WHERE "status" IN ('SUCCESS', 'WAIVED');

-- 2. At most one active in-flight payment per application.
CREATE UNIQUE INDEX "Payment_one_active_per_application_idx"
ON "Payment" ("applicationId")
WHERE "status" IN ('CREATED', 'PENDING', 'RECONCILIATION_REQUIRED');

-- 3. Non-negative payment amount and settled paidAt invariant.
ALTER TABLE "Payment"
ADD CONSTRAINT "Payment_amount_non_negative_check" CHECK ("amount" >= 0);

ALTER TABLE "Payment"
ADD CONSTRAINT "Payment_paidAt_check" CHECK (
  ("status" IN ('SUCCESS', 'WAIVED') AND "paidAt" IS NOT NULL)
  OR
  ("status" NOT IN ('SUCCESS', 'WAIVED') AND "paidAt" IS NULL)
);
