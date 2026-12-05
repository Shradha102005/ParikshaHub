-- Step 2: Admin-controlled allocation lifecycle, batch history, centre cancellation, and payment eligibility

CREATE TYPE "ExaminationLifecycleStatus" AS ENUM (
    'NOT_STARTED',
    'RUNNING',
    'COMPLETED',
    'REALLOCATION_REQUIRED'
);

CREATE TYPE "AllocationBatchType" AS ENUM (
    'INITIAL',
    'SUPPLEMENTAL',
    'REALLOCATION'
);

CREATE TYPE "AllocationBatchStatus" AS ENUM (
    'RUNNING',
    'COMPLETED',
    'FAILED'
);

CREATE TYPE "AllocationHistoryAction" AS ENUM (
    'ALLOCATED',
    'CANCELLED_FOR_REALLOCATION',
    'REALLOCATED',
    'UNALLOCATED'
);

ALTER TABLE "SubmittedApplication"
    ADD COLUMN "paymentStatus" TEXT NOT NULL DEFAULT 'UNPAID',
    ADD COLUMN "paymentSettled" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "CandidateAllocation"
    ADD COLUMN "previousCentreId" UUID,
    ADD COLUMN "lastBatchId" UUID,
    ADD COLUMN "reallocationRequired" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "reallocatedAt" TIMESTAMP(3);

ALTER TABLE "CandidateAllocation"
    DROP CONSTRAINT IF EXISTS "CandidateAllocation_status_centre_check";

ALTER TABLE "CandidateAllocation"
    ADD CONSTRAINT "CandidateAllocation_status_centre_check"
    CHECK (
        ("status" = 'ALLOCATED' AND "centreId" IS NOT NULL AND "allocatedAt" IS NOT NULL)
        OR ("status" IN ('UNALLOCATED', 'REALLOCATION_REQUIRED') AND "centreId" IS NULL)
    );

ALTER TABLE "CandidateAllocation"
    ADD CONSTRAINT "CandidateAllocation_previousCentreId_fkey"
    FOREIGN KEY ("previousCentreId") REFERENCES "ExaminationCentre"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "ExaminationAllocationState" (
    "id" UUID NOT NULL,
    "examId" TEXT NOT NULL,
    "lifecycleStatus" "ExaminationLifecycleStatus" NOT NULL DEFAULT 'NOT_STARTED',
    "requirePaymentSettlement" BOOLEAN NOT NULL DEFAULT false,
    "activeBatchId" UUID,
    "lastCompletedBatchId" UUID,
    "lastStartedAt" TIMESTAMP(3),
    "lastCompletedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ExaminationAllocationState_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ExaminationAllocationState_examId_key"
    ON "ExaminationAllocationState"("examId");

CREATE TABLE "AllocationBatch" (
    "id" UUID NOT NULL,
    "examId" TEXT NOT NULL,
    "batchType" "AllocationBatchType" NOT NULL,
    "status" "AllocationBatchStatus" NOT NULL,
    "sessionKey" TEXT NOT NULL DEFAULT 'DEFAULT',
    "cancelledCentreId" UUID,
    "totalEligible" INTEGER NOT NULL DEFAULT 0,
    "allocatedCount" INTEGER NOT NULL DEFAULT 0,
    "newlyAllocatedCount" INTEGER NOT NULL DEFAULT 0,
    "alreadyAllocatedCount" INTEGER NOT NULL DEFAULT 0,
    "unallocatedCount" INTEGER NOT NULL DEFAULT 0,
    "reallocatedCount" INTEGER NOT NULL DEFAULT 0,
    "pendingCountAtStart" INTEGER NOT NULL DEFAULT 0,
    "errorMessage" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    CONSTRAINT "AllocationBatch_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "AllocationBatch_examId_startedAt_idx" ON "AllocationBatch"("examId", "startedAt");
CREATE INDEX "AllocationBatch_examId_status_idx" ON "AllocationBatch"("examId", "status");

CREATE TABLE "CancelledExamCentre" (
    "id" UUID NOT NULL,
    "examId" TEXT NOT NULL,
    "centreId" UUID NOT NULL,
    "reason" TEXT,
    "affectedCount" INTEGER NOT NULL DEFAULT 0,
    "cancelledAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CancelledExamCentre_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CancelledExamCentre_examId_centreId_key"
    ON "CancelledExamCentre"("examId", "centreId");
CREATE INDEX "CancelledExamCentre_examId_idx" ON "CancelledExamCentre"("examId");

ALTER TABLE "CancelledExamCentre"
    ADD CONSTRAINT "CancelledExamCentre_centreId_fkey"
    FOREIGN KEY ("centreId") REFERENCES "ExaminationCentre"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "AllocationHistory" (
    "id" UUID NOT NULL,
    "batchId" UUID,
    "examId" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,
    "action" "AllocationHistoryAction" NOT NULL,
    "previousCentreId" UUID,
    "newCentreId" UUID,
    "preferredDistrictId" UUID,
    "preferenceRankUsed" INTEGER,
    "reason" TEXT,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AllocationHistory_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "AllocationHistory_examId_occurredAt_idx"
    ON "AllocationHistory"("examId", "occurredAt");
CREATE INDEX "AllocationHistory_applicationId_occurredAt_idx"
    ON "AllocationHistory"("applicationId", "occurredAt");

ALTER TABLE "AllocationHistory"
    ADD CONSTRAINT "AllocationHistory_batchId_fkey"
    FOREIGN KEY ("batchId") REFERENCES "AllocationBatch"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
