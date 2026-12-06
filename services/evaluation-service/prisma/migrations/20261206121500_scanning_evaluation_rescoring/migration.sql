-- Create enums safely
DO $$ BEGIN CREATE TYPE "OutboxStatus" AS ENUM ('PENDING', 'PUBLISHED', 'FAILED'); EXCEPTION WHEN duplicate_object THEN null; END $$;
DO $$ BEGIN CREATE TYPE "ScanBatchStatus" AS ENUM ('UPLOADING', 'COMPLETED', 'INGESTED', 'PARTIAL_REVIEW', 'FAILED'); EXCEPTION WHEN duplicate_object THEN null; END $$;
DO $$ BEGIN CREATE TYPE "ScanSheetUploadStatus" AS ENUM ('PENDING', 'UPLOADING_CHUNKS', 'UPLOADED', 'CHECKSUM_MISMATCH', 'CORRUPTED'); EXCEPTION WHEN duplicate_object THEN null; END $$;
DO $$ BEGIN CREATE TYPE "ScanSheetIngestionStatus" AS ENUM ('PENDING', 'VERIFIED', 'INGESTED', 'MANUAL_REVIEW_REQUIRED', 'FAILED'); EXCEPTION WHEN duplicate_object THEN null; END $$;
DO $$ BEGIN CREATE TYPE "AnswerSheetProcessingStatus" AS ENUM ('PENDING_SCORING', 'SCORING', 'SCORED', 'RESCORING', 'FAILED'); EXCEPTION WHEN duplicate_object THEN null; END $$;
DO $$ BEGIN CREATE TYPE "AnswerKeyType" AS ENUM ('PROVISIONAL', 'REVISED'); EXCEPTION WHEN duplicate_object THEN null; END $$;
DO $$ BEGIN CREATE TYPE "AnswerKeyRevisionStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'SUPERSEDED'); EXCEPTION WHEN duplicate_object THEN null; END $$;
DO $$ BEGIN CREATE TYPE "ScoringBatchType" AS ENUM ('INITIAL', 'RESCORING'); EXCEPTION WHEN duplicate_object THEN null; END $$;
DO $$ BEGIN CREATE TYPE "ScoringBatchStatus" AS ENUM ('QUEUED', 'PROCESSING', 'COMPLETED', 'COMPLETED_WITH_FAILURES', 'FAILED'); EXCEPTION WHEN duplicate_object THEN null; END $$;
DO $$ BEGIN CREATE TYPE "ScoringJobStatus" AS ENUM ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED'); EXCEPTION WHEN duplicate_object THEN null; END $$;
DO $$ BEGIN CREATE TYPE "ResultPublicationStatus" AS ENUM ('UNPUBLISHED', 'SCHEDULED', 'PUBLISHED'); EXCEPTION WHEN duplicate_object THEN null; END $$;

CREATE TABLE IF NOT EXISTS "ServiceMetadata" (
  "id" TEXT NOT NULL,
  "serviceName" TEXT NOT NULL,
  "phase" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ServiceMetadata_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "ServiceMetadata_serviceName_key" ON "ServiceMetadata"("serviceName");

CREATE TABLE IF NOT EXISTS "OutboxEvent" (
  "id" UUID NOT NULL,
  "aggregateId" TEXT NOT NULL,
  "eventType" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
  "retryCount" INTEGER NOT NULL DEFAULT 0,
  "nextAttemptAt" TIMESTAMP(3),
  "publishedAt" TIMESTAMP(3),
  "lastError" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "OutboxEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "OutboxEvent_status_createdAt_idx" ON "OutboxEvent"("status", "createdAt");
CREATE INDEX IF NOT EXISTS "OutboxEvent_status_nextAttemptAt_idx" ON "OutboxEvent"("status", "nextAttemptAt");

CREATE TABLE IF NOT EXISTS "ProcessedEvent" (
  "eventId" UUID NOT NULL,
  "eventType" TEXT NOT NULL,
  "processedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ProcessedEvent_pkey" PRIMARY KEY ("eventId")
);

CREATE TABLE IF NOT EXISTS "ScanningHub" (
  "id" UUID NOT NULL,
  "hubCode" TEXT NOT NULL,
  "hubName" TEXT NOT NULL,
  "districtId" UUID,
  "districtName" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ScanningHub_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "ScanningHub_hubCode_key" ON "ScanningHub"("hubCode");
CREATE INDEX IF NOT EXISTS "ScanningHub_isActive_districtId_idx" ON "ScanningHub"("isActive", "districtId");

CREATE TABLE IF NOT EXISTS "ScanBatch" (
  "id" UUID NOT NULL,
  "hubId" UUID NOT NULL,
  "examId" UUID NOT NULL,
  "shiftCode" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "clientBatchRef" TEXT,
  "expectedSheetCount" INTEGER NOT NULL,
  "uploadedSheetCount" INTEGER NOT NULL DEFAULT 0,
  "verifiedSheetCount" INTEGER NOT NULL DEFAULT 0,
  "ingestedSheetCount" INTEGER NOT NULL DEFAULT 0,
  "manualReviewCount" INTEGER NOT NULL DEFAULT 0,
  "failedSheetCount" INTEGER NOT NULL DEFAULT 0,
  "status" "ScanBatchStatus" NOT NULL DEFAULT 'UPLOADING',
  "batchChecksumSha256" TEXT,
  "metadata" JSONB,
  "isTestData" BOOLEAN NOT NULL DEFAULT false,
  "duplicateSubmissionCount" INTEGER NOT NULL DEFAULT 0,
  "lastDuplicateAt" TIMESTAMP(3),
  "completedAt" TIMESTAMP(3),
  "ingestedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ScanBatch_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ScanBatch_hubId_fkey" FOREIGN KEY ("hubId") REFERENCES "ScanningHub"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "ScanBatch_hubId_idempotencyKey_key" ON "ScanBatch"("hubId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "ScanBatch_examId_shiftCode_idx" ON "ScanBatch"("examId", "shiftCode");
CREATE INDEX IF NOT EXISTS "ScanBatch_status_idx" ON "ScanBatch"("status");
CREATE INDEX IF NOT EXISTS "ScanBatch_isTestData_idx" ON "ScanBatch"("isTestData");

CREATE TABLE IF NOT EXISTS "ScanUploadSheet" (
  "id" UUID NOT NULL,
  "batchId" UUID NOT NULL,
  "hubId" UUID NOT NULL,
  "examId" UUID NOT NULL,
  "shiftCode" TEXT NOT NULL,
  "clientSheetId" TEXT NOT NULL,
  "sheetSequence" INTEGER NOT NULL,
  "applicationId" UUID,
  "candidateId" UUID,
  "userId" UUID,
  "referenceNumber" TEXT,
  "centreId" UUID,
  "omrBookletCode" TEXT,
  "fileName" TEXT NOT NULL,
  "mimeType" TEXT NOT NULL DEFAULT 'image/png',
  "fileSize" INTEGER NOT NULL DEFAULT 0,
  "expectedSha256" TEXT NOT NULL,
  "actualSha256" TEXT,
  "bucket" TEXT,
  "objectKey" TEXT,
  "totalChunks" INTEGER NOT NULL DEFAULT 1,
  "uploadedChunks" INTEGER NOT NULL DEFAULT 0,
  "uploadStatus" "ScanSheetUploadStatus" NOT NULL DEFAULT 'PENDING',
  "ingestionStatus" "ScanSheetIngestionStatus" NOT NULL DEFAULT 'PENDING',
  "validationError" TEXT,
  "manualReviewReason" TEXT,
  "manualReviewResolvedBy" TEXT,
  "manualReviewNotes" TEXT,
  "rawResponses" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ScanUploadSheet_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ScanUploadSheet_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "ScanBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "ScanUploadSheet_batchId_clientSheetId_key" ON "ScanUploadSheet"("batchId", "clientSheetId");
CREATE INDEX IF NOT EXISTS "ScanUploadSheet_batchId_sheetSequence_idx" ON "ScanUploadSheet"("batchId", "sheetSequence");
CREATE INDEX IF NOT EXISTS "ScanUploadSheet_examId_shiftCode_ingestionStatus_idx" ON "ScanUploadSheet"("examId", "shiftCode", "ingestionStatus");
CREATE INDEX IF NOT EXISTS "ScanUploadSheet_applicationId_idx" ON "ScanUploadSheet"("applicationId");

CREATE TABLE IF NOT EXISTS "ScanSheetChunk" (
  "id" UUID NOT NULL,
  "sheetId" UUID NOT NULL,
  "chunkIndex" INTEGER NOT NULL,
  "chunkSize" INTEGER NOT NULL,
  "chunkSha256" TEXT NOT NULL,
  "objectKey" TEXT NOT NULL,
  "uploadedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ScanSheetChunk_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ScanSheetChunk_sheetId_fkey" FOREIGN KEY ("sheetId") REFERENCES "ScanUploadSheet"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "ScanSheetChunk_sheetId_chunkIndex_key" ON "ScanSheetChunk"("sheetId", "chunkIndex");
CREATE INDEX IF NOT EXISTS "ScanSheetChunk_sheetId_idx" ON "ScanSheetChunk"("sheetId");

CREATE TABLE IF NOT EXISTS "AnswerSheet" (
  "id" UUID NOT NULL,
  "examId" UUID NOT NULL,
  "shiftCode" TEXT NOT NULL,
  "applicationId" UUID NOT NULL,
  "candidateId" UUID NOT NULL,
  "userId" UUID,
  "referenceNumber" TEXT NOT NULL,
  "centreId" UUID,
  "hubId" UUID NOT NULL,
  "batchId" UUID NOT NULL,
  "uploadSheetId" UUID NOT NULL,
  "bucket" TEXT NOT NULL,
  "objectKey" TEXT NOT NULL,
  "fileSha256" TEXT NOT NULL,
  "responses" JSONB NOT NULL,
  "processingStatus" "AnswerSheetProcessingStatus" NOT NULL DEFAULT 'PENDING_SCORING',
  "ingestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AnswerSheet_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AnswerSheet_uploadSheetId_fkey" FOREIGN KEY ("uploadSheetId") REFERENCES "ScanUploadSheet"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "AnswerSheet_uploadSheetId_key" ON "AnswerSheet"("uploadSheetId");
CREATE UNIQUE INDEX IF NOT EXISTS "AnswerSheet_examId_applicationId_key" ON "AnswerSheet"("examId", "applicationId");
CREATE INDEX IF NOT EXISTS "AnswerSheet_examId_shiftCode_processingStatus_idx" ON "AnswerSheet"("examId", "shiftCode", "processingStatus");
CREATE INDEX IF NOT EXISTS "AnswerSheet_userId_idx" ON "AnswerSheet"("userId");

CREATE TABLE IF NOT EXISTS "AnswerKeyRevision" (
  "id" UUID NOT NULL,
  "examId" UUID NOT NULL,
  "versionNumber" INTEGER NOT NULL,
  "keyType" "AnswerKeyType" NOT NULL DEFAULT 'PROVISIONAL',
  "status" "AnswerKeyRevisionStatus" NOT NULL DEFAULT 'PUBLISHED',
  "changeSummary" TEXT,
  "publishedBy" TEXT,
  "publishedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AnswerKeyRevision_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "AnswerKeyRevision_examId_versionNumber_key" ON "AnswerKeyRevision"("examId", "versionNumber");
CREATE INDEX IF NOT EXISTS "AnswerKeyRevision_examId_status_idx" ON "AnswerKeyRevision"("examId", "status");

CREATE TABLE IF NOT EXISTS "ShiftAnswerKeyPaper" (
  "id" UUID NOT NULL,
  "revisionId" UUID NOT NULL,
  "examId" UUID NOT NULL,
  "shiftCode" TEXT NOT NULL,
  "totalQuestions" INTEGER NOT NULL DEFAULT 150,
  "previousPaperId" UUID,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ShiftAnswerKeyPaper_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ShiftAnswerKeyPaper_revisionId_fkey" FOREIGN KEY ("revisionId") REFERENCES "AnswerKeyRevision"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "ShiftAnswerKeyPaper_revisionId_shiftCode_key" ON "ShiftAnswerKeyPaper"("revisionId", "shiftCode");
CREATE INDEX IF NOT EXISTS "ShiftAnswerKeyPaper_examId_shiftCode_idx" ON "ShiftAnswerKeyPaper"("examId", "shiftCode");

CREATE TABLE IF NOT EXISTS "AnswerKeyQuestion" (
  "id" UUID NOT NULL,
  "paperId" UUID NOT NULL,
  "questionNumber" INTEGER NOT NULL,
  "correctOptions" JSONB NOT NULL,
  "isDropped" BOOLEAN NOT NULL DEFAULT false,
  "marksCorrect" DOUBLE PRECISION NOT NULL DEFAULT 1.0,
  "marksWrong" DOUBLE PRECISION NOT NULL DEFAULT -0.25,
  "changeReason" TEXT,
  CONSTRAINT "AnswerKeyQuestion_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AnswerKeyQuestion_paperId_fkey" FOREIGN KEY ("paperId") REFERENCES "ShiftAnswerKeyPaper"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "AnswerKeyQuestion_paperId_questionNumber_key" ON "AnswerKeyQuestion"("paperId", "questionNumber");
CREATE INDEX IF NOT EXISTS "AnswerKeyQuestion_paperId_idx" ON "AnswerKeyQuestion"("paperId");

CREATE TABLE IF NOT EXISTS "ScoringBatch" (
  "id" UUID NOT NULL,
  "examId" UUID NOT NULL,
  "batchType" "ScoringBatchType" NOT NULL,
  "answerKeyRevisionId" UUID NOT NULL,
  "answerKeyVersion" INTEGER NOT NULL,
  "status" "ScoringBatchStatus" NOT NULL DEFAULT 'QUEUED',
  "totalJobs" INTEGER NOT NULL DEFAULT 0,
  "completedJobs" INTEGER NOT NULL DEFAULT 0,
  "failedJobs" INTEGER NOT NULL DEFAULT 0,
  "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "startedAt" TIMESTAMP(3),
  "completedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ScoringBatch_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "ScoringBatch_examId_requestedAt_idx" ON "ScoringBatch"("examId", "requestedAt");
CREATE INDEX IF NOT EXISTS "ScoringBatch_examId_status_idx" ON "ScoringBatch"("examId", "status");

CREATE TABLE IF NOT EXISTS "ScoringJob" (
  "id" UUID NOT NULL,
  "batchId" UUID NOT NULL,
  "examId" UUID NOT NULL,
  "shiftCode" TEXT NOT NULL,
  "jobKind" "ScoringBatchType" NOT NULL,
  "answerSheetId" UUID NOT NULL,
  "applicationId" UUID NOT NULL,
  "candidateId" UUID NOT NULL,
  "answerKeyRevisionId" UUID NOT NULL,
  "answerKeyVersion" INTEGER NOT NULL,
  "status" "ScoringJobStatus" NOT NULL DEFAULT 'PENDING',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "maxAttempts" INTEGER NOT NULL DEFAULT 5,
  "lockedByWorker" TEXT,
  "lastError" TEXT,
  "startedAt" TIMESTAMP(3),
  "completedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ScoringJob_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ScoringJob_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "ScoringBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ScoringJob_answerSheetId_fkey" FOREIGN KEY ("answerSheetId") REFERENCES "AnswerSheet"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "ScoringJob_batchId_answerSheetId_key" ON "ScoringJob"("batchId", "answerSheetId");
CREATE INDEX IF NOT EXISTS "ScoringJob_examId_status_idx" ON "ScoringJob"("examId", "status");
CREATE INDEX IF NOT EXISTS "ScoringJob_batchId_status_idx" ON "ScoringJob"("batchId", "status");
CREATE INDEX IF NOT EXISTS "ScoringJob_answerSheetId_idx" ON "ScoringJob"("answerSheetId");

CREATE TABLE IF NOT EXISTS "CandidateEvaluation" (
  "id" UUID NOT NULL,
  "examId" UUID NOT NULL,
  "shiftCode" TEXT NOT NULL,
  "answerSheetId" UUID NOT NULL,
  "applicationId" UUID NOT NULL,
  "candidateId" UUID NOT NULL,
  "userId" UUID,
  "referenceNumber" TEXT NOT NULL,
  "answerKeyRevisionId" UUID NOT NULL,
  "answerKeyVersion" INTEGER NOT NULL,
  "jobId" UUID,
  "batchId" UUID,
  "rawMarks" DOUBLE PRECISION NOT NULL,
  "maxMarks" DOUBLE PRECISION NOT NULL,
  "correctCount" INTEGER NOT NULL,
  "wrongCount" INTEGER NOT NULL,
  "blankCount" INTEGER NOT NULL,
  "droppedAwardedCount" INTEGER NOT NULL,
  "questionBreakdown" JSONB NOT NULL,
  "evaluatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CandidateEvaluation_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CandidateEvaluation_answerSheetId_fkey" FOREIGN KEY ("answerSheetId") REFERENCES "AnswerSheet"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "CandidateEvaluation_answerSheetId_answerKeyVersion_key" ON "CandidateEvaluation"("answerSheetId", "answerKeyVersion");
CREATE INDEX IF NOT EXISTS "CandidateEvaluation_examId_answerKeyVersion_idx" ON "CandidateEvaluation"("examId", "answerKeyVersion");
CREATE INDEX IF NOT EXISTS "CandidateEvaluation_examId_shiftCode_answerKeyVersion_idx" ON "CandidateEvaluation"("examId", "shiftCode", "answerKeyVersion");
CREATE INDEX IF NOT EXISTS "CandidateEvaluation_applicationId_idx" ON "CandidateEvaluation"("applicationId");

CREATE TABLE IF NOT EXISTS "NormalisationRun" (
  "id" UUID NOT NULL,
  "examId" UUID NOT NULL,
  "normalisationVersion" INTEGER NOT NULL,
  "answerKeyVersion" INTEGER NOT NULL,
  "totalCandidates" INTEGER NOT NULL,
  "overallMean" DOUBLE PRECISION NOT NULL,
  "overallStdDev" DOUBLE PRECISION NOT NULL,
  "formulaVersion" TEXT NOT NULL DEFAULT 'zscore-shift-to-overall-v1',
  "shiftStatsJson" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "NormalisationRun_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "NormalisationRun_examId_normalisationVersion_key" ON "NormalisationRun"("examId", "normalisationVersion");
CREATE INDEX IF NOT EXISTS "NormalisationRun_examId_answerKeyVersion_idx" ON "NormalisationRun"("examId", "answerKeyVersion");

CREATE TABLE IF NOT EXISTS "CandidateResult" (
  "id" UUID NOT NULL,
  "examId" UUID NOT NULL,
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
  "normalisedMarks" DOUBLE PRECISION NOT NULL,
  "previousRawMarks" DOUBLE PRECISION,
  "previousNormalisedMarks" DOUBLE PRECISION,
  "marksChanged" BOOLEAN NOT NULL DEFAULT false,
  "revisionDeltaReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CandidateResult_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "CandidateResult_examId_applicationId_key" ON "CandidateResult"("examId", "applicationId");
CREATE INDEX IF NOT EXISTS "CandidateResult_examId_shiftCode_idx" ON "CandidateResult"("examId", "shiftCode");
CREATE INDEX IF NOT EXISTS "CandidateResult_userId_idx" ON "CandidateResult"("userId");
CREATE INDEX IF NOT EXISTS "CandidateResult_applicationId_idx" ON "CandidateResult"("applicationId");

CREATE TABLE IF NOT EXISTS "EvaluationAuditHistory" (
  "id" UUID NOT NULL,
  "examId" UUID NOT NULL,
  "shiftCode" TEXT,
  "answerSheetId" UUID,
  "applicationId" UUID,
  "candidateId" UUID,
  "action" TEXT NOT NULL,
  "answerKeyVersion" INTEGER,
  "normalisationVersion" INTEGER,
  "previousRawMarks" DOUBLE PRECISION,
  "newRawMarks" DOUBLE PRECISION,
  "previousNormalisedMarks" DOUBLE PRECISION,
  "newNormalisedMarks" DOUBLE PRECISION,
  "reason" TEXT,
  "details" JSONB,
  "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "EvaluationAuditHistory_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "EvaluationAuditHistory_examId_applicationId_occurredAt_idx" ON "EvaluationAuditHistory"("examId", "applicationId", "occurredAt");
CREATE INDEX IF NOT EXISTS "EvaluationAuditHistory_examId_occurredAt_idx" ON "EvaluationAuditHistory"("examId", "occurredAt");

CREATE TABLE IF NOT EXISTS "ExamResultPublication" (
  "id" UUID NOT NULL,
  "examId" UUID NOT NULL,
  "resultVersion" INTEGER NOT NULL DEFAULT 0,
  "status" "ResultPublicationStatus" NOT NULL DEFAULT 'UNPUBLISHED',
  "answerKeyVersion" INTEGER,
  "normalisationVersion" INTEGER,
  "scheduledPublishAt" TIMESTAMP(3),
  "publishedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ExamResultPublication_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "ExamResultPublication_examId_key" ON "ExamResultPublication"("examId");
CREATE INDEX IF NOT EXISTS "ExamResultPublication_status_scheduledPublishAt_idx" ON "ExamResultPublication"("status", "scheduledPublishAt");
