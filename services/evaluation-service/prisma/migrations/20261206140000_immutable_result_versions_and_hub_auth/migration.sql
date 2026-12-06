-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "ResultVersionStatus" AS ENUM ('PENDING', 'SCHEDULED', 'ACTIVE', 'SUPERSEDED');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- AlterTable ScanningHub (non-destructive credential columns)
ALTER TABLE "ScanningHub"
  ADD COLUMN IF NOT EXISTS "apiKeyPrefix" TEXT,
  ADD COLUMN IF NOT EXISTS "apiKeyHash" TEXT,
  ADD COLUMN IF NOT EXISTS "lastRotatedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "revokedAt" TIMESTAMP(3);

CREATE UNIQUE INDEX IF NOT EXISTS "ScanningHub_apiKeyPrefix_key" ON "ScanningHub"("apiKeyPrefix");
CREATE INDEX IF NOT EXISTS "ScanningHub_isActive_revokedAt_idx" ON "ScanningHub"("isActive", "revokedAt");

-- AlterTable ExamResultPublication (active/pending separation; preserve existing data)
ALTER TABLE "ExamResultPublication"
  ADD COLUMN IF NOT EXISTS "activeResultVersion" INTEGER,
  ADD COLUMN IF NOT EXISTS "pendingResultVersion" INTEGER;

UPDATE "ExamResultPublication"
SET "activeResultVersion" = "resultVersion"
WHERE "status" = 'PUBLISHED' AND "resultVersion" > 0 AND "activeResultVersion" IS NULL;

-- CreateTable ExamResultVersion
CREATE TABLE IF NOT EXISTS "ExamResultVersion" (
  "id" UUID NOT NULL,
  "examId" UUID NOT NULL,
  "resultVersion" INTEGER NOT NULL,
  "answerKeyRevisionId" UUID NOT NULL,
  "answerKeyVersion" INTEGER NOT NULL,
  "normalisationRunId" UUID NOT NULL,
  "normalisationVersion" INTEGER NOT NULL,
  "totalCandidates" INTEGER NOT NULL,
  "overallMean" DOUBLE PRECISION NOT NULL,
  "overallStdDev" DOUBLE PRECISION NOT NULL,
  "status" "ResultVersionStatus" NOT NULL DEFAULT 'PENDING',
  "scheduledPublishAt" TIMESTAMP(3),
  "publishedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "ExamResultVersion_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ExamResultVersion_examId_resultVersion_key" ON "ExamResultVersion"("examId", "resultVersion");
CREATE INDEX IF NOT EXISTS "ExamResultVersion_examId_status_idx" ON "ExamResultVersion"("examId", "status");
CREATE INDEX IF NOT EXISTS "ExamResultVersion_examId_answerKeyVersion_normalisationVersi_idx" ON "ExamResultVersion"("examId", "answerKeyVersion", "normalisationVersion");

-- CreateTable CandidateResultSnapshot
CREATE TABLE IF NOT EXISTS "CandidateResultSnapshot" (
  "id" UUID NOT NULL,
  "resultVersionId" UUID NOT NULL,
  "examId" UUID NOT NULL,
  "resultVersion" INTEGER NOT NULL,
  "shiftCode" TEXT NOT NULL,
  "answerSheetId" UUID NOT NULL,
  "applicationId" UUID NOT NULL,
  "candidateId" UUID NOT NULL,
  "userId" UUID,
  "referenceNumber" TEXT NOT NULL,
  "answerKeyRevisionId" UUID NOT NULL,
  "answerKeyVersion" INTEGER NOT NULL,
  "normalisationRunId" UUID NOT NULL,
  "normalisationVersion" INTEGER NOT NULL,
  "evaluationId" UUID NOT NULL,
  "rawMarks" DOUBLE PRECISION NOT NULL,
  "maxMarks" DOUBLE PRECISION NOT NULL,
  "correctCount" INTEGER NOT NULL,
  "wrongCount" INTEGER NOT NULL,
  "blankCount" INTEGER NOT NULL,
  "droppedAwardedCount" INTEGER NOT NULL,
  "normalisedMarks" DOUBLE PRECISION NOT NULL,
  "previousRawMarks" DOUBLE PRECISION,
  "previousNormalisedMarks" DOUBLE PRECISION,
  "marksChanged" BOOLEAN NOT NULL DEFAULT false,
  "revisionDeltaReason" TEXT,
  "revisionHistory" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "CandidateResultSnapshot_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CandidateResultSnapshot_resultVersionId_fkey" FOREIGN KEY ("resultVersionId") REFERENCES "ExamResultVersion"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "CandidateResultSnapshot_examId_resultVersion_applicationId_key" ON "CandidateResultSnapshot"("examId", "resultVersion", "applicationId");
CREATE INDEX IF NOT EXISTS "CandidateResultSnapshot_examId_resultVersion_idx" ON "CandidateResultSnapshot"("examId", "resultVersion");
CREATE INDEX IF NOT EXISTS "CandidateResultSnapshot_userId_examId_resultVersion_idx" ON "CandidateResultSnapshot"("userId", "examId", "resultVersion");
CREATE INDEX IF NOT EXISTS "CandidateResultSnapshot_applicationId_resultVersion_idx" ON "CandidateResultSnapshot"("applicationId", "resultVersion");
