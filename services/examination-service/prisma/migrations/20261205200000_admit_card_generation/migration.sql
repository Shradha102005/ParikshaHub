-- Block 3: Admit Card Generation Batches, Jobs, Metadata & Transactional Outbox

CREATE TYPE "OutboxStatus" AS ENUM ('PENDING', 'PUBLISHED');

CREATE TYPE "AdmitCardBatchStatus" AS ENUM (
    'QUEUED',
    'PROCESSING',
    'COMPLETED',
    'COMPLETED_WITH_FAILURES',
    'FAILED'
);

CREATE TYPE "AdmitCardJobStatus" AS ENUM (
    'PENDING',
    'PROCESSING',
    'COMPLETED',
    'FAILED'
);

CREATE TABLE "OutboxEvent" (
    "id" UUID NOT NULL,
    "aggregateId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMP(3),
    CONSTRAINT "OutboxEvent_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "OutboxEvent_status_createdAt_idx" ON "OutboxEvent"("status", "createdAt");
CREATE INDEX "OutboxEvent_aggregateId_idx" ON "OutboxEvent"("aggregateId");

CREATE TABLE "AdmitCardBatch" (
    "id" UUID NOT NULL,
    "examId" TEXT NOT NULL,
    "status" "AdmitCardBatchStatus" NOT NULL DEFAULT 'QUEUED',
    "totalJobs" INTEGER NOT NULL DEFAULT 0,
    "completedJobs" INTEGER NOT NULL DEFAULT 0,
    "failedJobs" INTEGER NOT NULL DEFAULT 0,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AdmitCardBatch_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "AdmitCardBatch_examId_requestedAt_idx" ON "AdmitCardBatch"("examId", "requestedAt");
CREATE INDEX "AdmitCardBatch_examId_status_idx" ON "AdmitCardBatch"("examId", "status");

CREATE TABLE "AdmitCardJob" (
    "id" UUID NOT NULL,
    "batchId" UUID NOT NULL,
    "examId" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,
    "userId" TEXT,
    "status" "AdmitCardJobStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 5,
    "lockedByWorker" TEXT,
    "lastError" TEXT,
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AdmitCardJob_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AdmitCardJob_batchId_applicationId_key" ON "AdmitCardJob"("batchId", "applicationId");
CREATE INDEX "AdmitCardJob_examId_status_idx" ON "AdmitCardJob"("examId", "status");
CREATE INDEX "AdmitCardJob_batchId_status_idx" ON "AdmitCardJob"("batchId", "status");
CREATE INDEX "AdmitCardJob_applicationId_idx" ON "AdmitCardJob"("applicationId");

ALTER TABLE "AdmitCardJob"
    ADD CONSTRAINT "AdmitCardJob_batchId_fkey"
    FOREIGN KEY ("batchId") REFERENCES "AdmitCardBatch"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "AdmitCard" (
    "id" UUID NOT NULL,
    "admitCardNumber" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,
    "userId" TEXT,
    "examId" TEXT NOT NULL,
    "jobId" UUID NOT NULL,
    "batchId" UUID NOT NULL,
    "bucket" TEXT NOT NULL,
    "objectKey" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL DEFAULT 'application/pdf',
    "fileSize" INTEGER NOT NULL,
    "checksumSha256" TEXT NOT NULL,
    "qrCodePayload" TEXT NOT NULL,
    "centreId" UUID NOT NULL,
    "centreCode" TEXT NOT NULL,
    "centreName" TEXT NOT NULL,
    "districtName" TEXT,
    "fullAddress" TEXT NOT NULL,
    "examDate" TEXT,
    "shift" TEXT,
    "generatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AdmitCard_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AdmitCard_admitCardNumber_key" ON "AdmitCard"("admitCardNumber");
CREATE UNIQUE INDEX "AdmitCard_applicationId_key" ON "AdmitCard"("applicationId");
CREATE UNIQUE INDEX "AdmitCard_jobId_key" ON "AdmitCard"("jobId");
CREATE UNIQUE INDEX "AdmitCard_objectKey_key" ON "AdmitCard"("objectKey");
CREATE UNIQUE INDEX "AdmitCard_candidateId_examId_key" ON "AdmitCard"("candidateId", "examId");
CREATE INDEX "AdmitCard_examId_idx" ON "AdmitCard"("examId");
CREATE INDEX "AdmitCard_userId_idx" ON "AdmitCard"("userId");
CREATE INDEX "AdmitCard_batchId_idx" ON "AdmitCard"("batchId");

ALTER TABLE "AdmitCard"
    ADD CONSTRAINT "AdmitCard_jobId_fkey"
    FOREIGN KEY ("jobId") REFERENCES "AdmitCardJob"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "AdmitCard"
    ADD CONSTRAINT "AdmitCard_batchId_fkey"
    FOREIGN KEY ("batchId") REFERENCES "AdmitCardBatch"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
